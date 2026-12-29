// BF-2: provider transaction synchronization.
//
// Sync pulls Plaid transactions/sync pages into the SAME review queue the
// statement import feeds: rows are created with status 'toreview', rules
// applied exactly like imports (auto-categorized but never posted), and the
// shared dedupeHash keeps feed rows and imported rows from both surviving.
// The provider transaction id acts as the OFX FITID in the dedupe key.
//
// Safety rules:
// - One sync per connection at a time (Batch 2B lease: a running BankSyncRun
//   claimed under a short advisory-lock transaction; Plaid HTTP runs OUTSIDE
//   any Postgres transaction).
// - Per-page atomicity: each page's rows + cursor commit together; a later
//   page failure keeps earlier pages and resumes from the last cursor.
// - Modified rows update only rows still in review (never reconciled, never
//   voided); anything else is recorded on the sync run, never silently
//   changed (formal correction alerts arrive in BF-3).
// - Removed rows mark the provider link; the LedgerPro row is NEVER deleted.
// - Nothing here creates journal entries — posting stays a human action.

import { db } from '@/lib/db';
import { decryptToken } from '@/lib/bank-feed/crypto';
import { syncTransactionsPage } from '@/lib/bank-feed/plaid-client';
import { makeDedupeKey } from '@/lib/banking/dedupe';
import { applyRules, type BankRuleLike } from '@/lib/banking/rules';
import { classifyOverlap } from '@/lib/bank-feed/overlap';
import { bankFeedPilotAllowed } from '@/lib/bank-feed/pilot';

const PAGE_SIZE = 500;
const MAX_PAGES_PER_RUN = 8; // exceeding this rolls back; pilot excludes larger histories
const SYNC_CUTOFF_SECONDS = 20; // serverless budget guard
const DAY_MS = 86_400_000;

function directionFor(amount: number): 'in' | 'out' {
  return amount > 0 ? 'in' : 'out';
}

async function loadRules(companyId: string): Promise<BankRuleLike[]> {
  const rules = await db.bankRule.findMany({ where: { companyId, enabled: true }, orderBy: { order: 'asc' } });
  return rules.map((r) => ({
    id: r.id,
    name: r.name,
    order: r.order,
    op: r.op,
    value: r.value,
    anyOf: r.anyOf,
    scope: r.scope as BankRuleLike['scope'],
    setCategoryCode: r.setCategoryCode,
    setTaxCode: r.setTaxCode,
    setTaxRate: r.setTaxRate ? Number(r.setTaxRate) : null,
    setTaxInclusive: r.setTaxInclusive,
    setContactId: r.setContactId,
    autoPost: r.autoPost,
    enabled: r.enabled,
  }));
}

export interface SyncOutcome {
  syncRunId: string;
  skipped: boolean;
  added: number;
  deduped: number;
  settled: number;
  held: number;
  updated: number;
  removedMarked: number;
  blockedUpdates: number;
  pages: number;
}

const ZERO_OUTCOME: SyncOutcome = {
  syncRunId: '', skipped: false, added: 0, deduped: 0, settled: 0, held: 0,
  updated: 0, removedMarked: 0, blockedUpdates: 0, pages: 0,
};

/** Provider adapters supply LedgerPro's inflow-positive convention.
 *  Round to cents here; do not apply a second sign conversion. */
export function normalizeFeedAmount(amount: number): number {
  if (!Number.isFinite(amount)) throw new Error('Invalid feed amount');
  return Math.round(amount * 100) / 100;
}

async function notifyCompany(companyId: string, title: string, body: string, actor?: string): Promise<void> {
  try {
    const members = await db.membership.findMany({
      where: { companyId, role: { in: ['owner', 'admin'] } },
      select: { userId: true },
    });
    for (const m of members) {
      await db.notification.create({
        data: { userId: m.userId, companyId, type: 'system', title, body },
      });
    }
  } catch (e) {
    console.error('[bf-sync] notification failed:', e);
  }
}

/**
 * Runs one sync for a connection. Safe to call from the webhook, the cron,
 * or the manual "Sync now" button — the lock makes overlapping calls no-ops.
 */
export async function syncConnection(connectionId: string, trigger: 'webhook' | 'manual' | 'cron'): Promise<SyncOutcome> {
  const started = Date.now();
  const lockTag = `bfsync:${connectionId}`;
  let syncRunId: string | null = null;
  let failureCompany: { companyId: string; institutionName: string; notifyOnFailure: boolean } | null = null;
  const notifications: Array<{ companyId: string; title: string; body: string }> = [];
  const queueNotification = async (companyId: string, title: string, body: string) => {
    notifications.push({ companyId, title, body });
  };

  try {
    // Batch 2B lease claim: short transaction only. The running BankSyncRun
    // is the lease; provider HTTP below runs with no open transaction.
    const lease: any = await db.$transaction(async (tx) => {
    // pg_advisory_xact_lock returns void — cast so the Prisma driver can
    // deserialize it. The lock releases when this transaction ends.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockTag}, 0))::text`;

    const connection = await tx.bankConnection.findUniqueOrThrow({ where: { id: connectionId } });
    if (!bankFeedPilotAllowed(connection.companyId)) return { skippedOutcome: { ...ZERO_OUTCOME, skipped: true } };
    if (connection.status === 'revoked') {
      throw new Error(`Connection is ${connection.status}.`);
    }

    failureCompany = connection;
    const running = await tx.bankSyncRun.findFirst({
      where: { connectionId, status: 'running', startedAt: { gt: new Date(Date.now() - 15 * 60_000) } },
    });
    if (running) {
      return { skippedOutcome: { ...ZERO_OUTCOME, syncRunId: running.id, skipped: true } };
    }

    const syncRun = await tx.bankSyncRun.create({
      data: { connectionId, trigger, status: 'running' },
    });
    syncRunId = syncRun.id;

    const accounts = await tx.bankFeedAccount.findMany({
      where: { connectionId, isFeeding: true, financialAccountId: { not: null } },
      include: { financialAccount: { select: { lockedThrough: true } } },
    });
    if (accounts.length === 0) {
      // Webhooks can arrive before the owner saves the initial mapping.
      // Keep the initial cursor so those rows are fetched after mapping.
      await tx.bankSyncRun.update({ where: { id: syncRun.id }, data: { status: 'success', finishedAt: new Date(), addedCount: 0, dedupedCount: 0 } });
      return { skippedOutcome: { ...ZERO_OUTCOME, syncRunId: syncRun.id, skipped: true } };
    }
    return { connection, syncRun, accounts };
    }, { maxWait: 15000, timeout: 30000 });
    if ('skippedOutcome' in lease) return lease.skippedOutcome;
    const { connection, syncRun, accounts } = lease;
    const byProviderId = new Map<string, any>(accounts.map((a: any) => [a.providerAccountId, a]));
    const rules = await loadRules(connection.companyId);
    const coaRows = await db.chartOfAccount.findMany({ where: { companyId: connection.companyId, active: true }, select: { id: true, code: true } });
    const coaByCode = new Map(coaRows.map((c) => [c.code, c.id]));
    const accessToken = decryptToken(connection.accessTokenEncrypted);

    const counts = { ...ZERO_OUTCOME };
    let pages = 0;
    let cursor = connection.transactionsCursor;

    try {
      for (;;) {
        if (Date.now() - started > SYNC_CUTOFF_SECONDS * 1000) throw new Error('Sync exceeded pilot time budget; committed pages kept.');

        const page = await syncTransactionsPage({ accessToken, cursor }); // HTTP outside any tx
        pages += 1;
        await db.$transaction(async (tx) => {
        // Batched prefetch of feed links for this page (was findUnique per item).
        const pageProviderIds = [...page.modified, ...page.added].flatMap((i: any) => [i.providerTransactionId, i.pendingTransactionId].filter(Boolean));
        const prefetchedLinks = pageProviderIds.length ? await tx.bankFeedTransaction.findMany({
          where: { connectionId, providerTransactionId: { in: pageProviderIds } },
          include: { transaction: { select: { id: true, status: true, reconciledInId: true, voidedAt: true, categoryId: true, appliedRuleId: true, date: true } } },
        }) : [];
        const linkByKey = new Map(prefetchedLinks.map((l: any) => [`${l.providerAccountId}|${l.providerTransactionId}`, l]));

        for (const item of page.removed) {
          if (!item.transactionId) continue;
          const marked = await tx.bankFeedTransaction.updateMany({
            where: { connectionId, providerTransactionId: item.transactionId, removedByProviderAt: null },
            data: { removedByProviderAt: new Date() },
          });
          counts.removedMarked += marked.count;
          // Review-stage rows are kept (deletion is a human decision in
          // BF-4's UI); owners get a notification so nothing is lost.
          if (marked.count > 0) {
            await queueNotification(
              connection.companyId,
              'Bank feed: provider removed a transaction',
              `${connection.institutionName} removed a transaction that is still waiting in Review & match. It has been kept for your decision.`
            );
          }
        }

        for (const item of page.modified) {
          const feedAccount = byProviderId.get(item.providerAccountId);
          if (!feedAccount?.financialAccountId) continue;
          const link = linkByKey.get(`${item.providerAccountId}|${item.providerTransactionId}`);
          if (!link?.transaction) continue;
          const row = link.transaction;
          const accountLockedThrough = feedAccount?.financialAccount?.lockedThrough ?? null;
          // Only review-queue rows update in place; posted, reconciled, or
          // locked-account facts are never silently rewritten.
          if (
            row.reconciledInId ||
            row.voidedAt ||
            !['toreview', 'categorized'].includes(row.status) ||
            (accountLockedThrough && (row.date <= accountLockedThrough || new Date(item.date) <= accountLockedThrough))
          ) {
            counts.blockedUpdates += 1;
            await queueNotification(
              connection.companyId,
              'Bank feed: correction blocked',
              `${connection.institutionName} changed a transaction that has already been posted or reconciled. Review it manually in the banking screen.`
            );
            continue;
          }
          await tx.transaction.update({
            where: { id: row.id },
            data: { date: new Date(item.date), description: item.description, amount: normalizeFeedAmount(item.amount) },
          });
          counts.updated += 1;
        }

        for (const item of page.added) {
          const feedAccount = byProviderId.get(item.providerAccountId);
          if (!feedAccount || !feedAccount.financialAccountId) continue; // unmapped accounts never feed

          const amount = normalizeFeedAmount(item.amount);
          const providerIdKey = {
            providerAccountId: item.providerAccountId,
            providerTransactionId: item.providerTransactionId,
          };

          // ── 1. Pending → settled: update the pending row in place, keeping
          // the user's categorization — never create a duplicate.
          if (item.pendingTransactionId) {
            const pendingLink = linkByKey.get(`${item.providerAccountId}|${item.pendingTransactionId}`);
            if (pendingLink?.transaction) {
              const row = pendingLink.transaction;
              const lockedThrough = feedAccount.financialAccount?.lockedThrough;
              if (row.reconciledInId || row.voidedAt || !['toreview', 'categorized'].includes(row.status) ||
                (lockedThrough && (row.date <= lockedThrough || new Date(item.date) <= lockedThrough))) {
                counts.blockedUpdates += 1;
                await queueNotification(
                  connection.companyId,
                  'Bank feed: settlement blocked',
                  `${connection.institutionName} settled a transaction that has already been posted or reconciled. Review it manually.`
                );
                // Do not create a second row for a blocked settlement.
                continue;
              } else {
                try {
                  // Keep the user's categorization; update amounts/date only.
                  await tx.transaction.update({
                    where: { id: row.id },
                    data: { date: new Date(item.date), description: item.description, amount },
                  });
                  await tx.bankFeedTransaction.update({
                    where: {
                      providerAccountId_providerTransactionId: {
                        providerAccountId: item.providerAccountId,
                        providerTransactionId: item.pendingTransactionId,
                      },
                    },
                    data: { providerTransactionId: item.providerTransactionId, settledAt: new Date() },
                  });
                  counts.settled += 1;
                } catch (e: any) {
                  if (e?.code === 'P2002') counts.deduped += 1; // settled id already seen
                  else throw e;
                }
                continue;
              }
            }
          }

          const dedupeHash = makeDedupeKey({
            date: item.date,
            amount,
            description: item.description,
            fitid: item.providerTransactionId,
          });

          // ── 2. Exact dedupe against the shared hash (feeds AND imports).
          const existing = await tx.transaction.findFirst({
            where: { companyId: connection.companyId, financialAccountId: feedAccount.financialAccountId, dedupeHash },
            select: { id: true },
          });
          if (existing) {
            counts.deduped += 1;
            await tx.bankFeedTransaction.upsert({
              where: { providerAccountId_providerTransactionId: providerIdKey },
              create: { connectionId, ...providerIdKey, pendingTransactionId: item.pendingTransactionId, transactionId: existing.id },
              update: { transactionId: existing.id },
            });
            continue;
          }

          // ── 3. Statement-overlap comparison (same account, amount and a
          // small date window). High-confidence matches dedupe; ambiguous
          // matches are created but flagged for human review.
          const overlapCandidates = await tx.transaction.findMany({
            where: {
              companyId: connection.companyId,
              financialAccountId: feedAccount.financialAccountId,
              // Different provider IDs are different transactions, even
              // when two purchases have identical dates/amounts/descriptions.
              source: { not: 'feed' },
              bankFeedTransaction: { is: null },
              date: { gte: new Date(new Date(item.date).getTime() - 2 * DAY_MS), lte: new Date(new Date(item.date).getTime() + 2 * DAY_MS) },
            },
            select: { id: true, date: true, amount: true, description: true },
          });
          const overlap = classifyOverlap(
            { date: new Date(item.date), amount, description: item.description },
            overlapCandidates.map((c) => ({ ...c, amount: Number(c.amount) }))
          );
          if (overlap.verdict === 'duplicate' && overlap.matchId) {
            counts.deduped += 1;
            await tx.bankFeedTransaction.upsert({
              where: { providerAccountId_providerTransactionId: providerIdKey },
              create: { connectionId, ...providerIdKey, pendingTransactionId: item.pendingTransactionId, transactionId: overlap.matchId, overlapCandidate: true },
              update: { transactionId: overlap.matchId },
            });
            continue;
          }

          // ── 4. Create the row through the same rule path as imports
          // (skipped entirely when the connection's autoCategorize is off).
          const hit = connection.autoCategorize
            ? applyRules(rules, {
                description: item.description,
                amount,
                accountId: feedAccount.financialAccountId!,
              })
            : null;
          let categoryId: string | null = null;
          let appliedRuleId: string | null = null;
          if (hit) {
            appliedRuleId = hit.rule.id;
            if (hit.categoryCode) categoryId = coaByCode.get(hit.categoryCode) ?? null;
          }

          const row = await tx.transaction.create({
            data: {
              companyId: connection.companyId,
              financialAccountId: feedAccount.financialAccountId!,
              date: new Date(item.date),
              description: item.description,
              rawStatementText: item.description,
              amount,
              currency: item.currency,
              dedupeHash,
              categoryId,
              appliedRuleId,
              status: 'toreview', // rules applied, still requires human review
              source: 'feed',
            },
          });
          await tx.bankFeedTransaction.create({
            data: {
              connectionId,
              ...providerIdKey,
              pendingTransactionId: item.pendingTransactionId,
              transactionId: row.id,
              overlapCandidate: overlap.verdict === 'ambiguous',
            },
          });
          counts.added += 1;
          if (overlap.verdict === 'ambiguous') counts.held += 1;
        }

        // This update is provisional until the entire batch commits.
        cursor = page.nextCursor;
        await tx.bankConnection.update({ where: { id: connectionId }, data: { transactionsCursor: cursor, lastSyncAt: new Date() } });
        }, { maxWait: 15000, timeout: 30000 }); // page rows + cursor commit atomically

        if (!page.hasMore) break;
        if (pages >= MAX_PAGES_PER_RUN) throw new Error('Sync exceeded pilot page budget; committed pages kept, resume from last cursor.');
      }
    } catch (error) {
      // Let the complete batch roll back, including its cursor, before recording failure.
      throw error;
    }

    await db.bankSyncRun.update({
      where: { id: syncRun.id },
      data: { status: 'success', finishedAt: new Date(), addedCount: counts.added, dedupedCount: counts.deduped },
    });
    // A successful authenticated provider read confirms reconnect succeeded.
    if (connection.status === 'login_required' || connection.status === 'error') {
      await db.bankConnection.update({ where: { id: connectionId }, data: { status: 'active' } });
    }

    const outcome = { ...counts, syncRunId: syncRun.id, pages };
    // A rolled-back batch must not leave misleading correction notifications.
    for (const notice of notifications) await notifyCompany(notice.companyId, notice.title, notice.body);
    return outcome;
  } catch (error) {
    // Lease run persists; mark it failed. Earlier pages already committed.
    if (syncRunId && failureCompany) {
      const company = failureCompany as { companyId: string; institutionName: string; notifyOnFailure: boolean };
      try {
        await db.bankSyncRun.update({ where: { id: syncRunId }, data: {
          status: 'failed', finishedAt: new Date(),
          error: 'Sync failed; committed pages and cursor kept, resume on retry.',
        } });
      } catch { console.error('[bf-sync] could not persist failure record'); }
      if (company.notifyOnFailure) await notifyCompany(company.companyId, 'Bank feed: sync failed',
        'The bank feed could not synchronize. Committed pages were kept; retry resumes from the last cursor.');
    }
    throw error;
  }
}

/** Cron safety net: sync every active connection (webhooks are the primary trigger). */
export async function runDueSyncs(limit = 20): Promise<{ synced: number; skipped: number; errors: number }> {
  const connections = await db.bankConnection.findMany({
    where: { status: { in: ['active', 'pending_expiration'] } },
    orderBy: { lastSyncAt: { sort: 'asc', nulls: 'first' } },
    take: limit,
    select: { id: true },
  });
  let synced = 0;
  let skipped = 0;
  let errors = 0;
  for (const c of connections) {
    try {
      const outcome = await syncConnection(c.id, 'cron');
      if (outcome.skipped) skipped += 1;
      else synced += 1;
    } catch {
      errors += 1;
    }
  }
  return { synced, skipped, errors };
}
