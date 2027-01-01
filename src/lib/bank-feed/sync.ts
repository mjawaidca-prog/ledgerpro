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
import { classifySyncError, SyncBudgetError } from '@/lib/bank-feed/errors';

export const SYNC_PAGE_SIZE = 100; // smaller pages commit quickly and avoid Plaid/DB timeouts
export const SYNC_MAX_PAGES_PER_RUN = 10; // up to 1,000 written rows per invocation; pure-dedupe replay pages do not count (see below)
export const SYNC_MAX_PLAID_CALLS_PER_RUN = 40; // hard cap on Plaid page fetches per run, dedupe replays included
export const SYNC_CUTOFF_SECONDS = 35; // leaves headroom inside the 60s route maxDuration
export const CRON_SYNC_CUTOFF_SECONDS = 20; // per-connection budget inside multi-connection cron
export const SYNC_MAX_CURSOR_RESTARTS = 2; // bounded INVALID_CURSOR pagination restarts per run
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

export interface SyncOptions {
  pageSize?: number;
  maxPages?: number;
  cutoffSeconds?: number;
}

export interface SyncOutcome {
  syncRunId: string;
  skipped: boolean;
  partial?: boolean;
  hasMore?: boolean;
  message?: string;
  added: number;
  deduped: number;
  settled: number;
  held: number;
  updated: number;
  removedMarked: number;
  blockedUpdates: number;
  pages: number;
  cursorRestarts?: number;
}

const ZERO_OUTCOME: SyncOutcome = {
  syncRunId: '', skipped: false, partial: false, hasMore: false, added: 0, deduped: 0, settled: 0, held: 0,
  updated: 0, removedMarked: 0, blockedUpdates: 0, pages: 0,
};

function buildPartialMessage(counts: { added: number; deduped: number }, providerPending: boolean): string {
  if (providerPending) {
    return 'Bank is still preparing initial transaction history; sync again in a few minutes.';
  }
  if (counts.added > 0) {
    return `Imported ${counts.added} so far; sync again to continue.`;
  }
  if (counts.deduped > 0) {
    return `Checked ${counts.deduped} existing transactions so far; sync again to continue.`;
  }
  return 'Sync in progress; sync again to continue.';
}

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
export async function syncConnection(
  connectionId: string,
  trigger: 'webhook' | 'manual' | 'cron',
  options?: SyncOptions,
): Promise<SyncOutcome> {
  const started = Date.now();
  const pageSize = options?.pageSize ?? SYNC_PAGE_SIZE;
  const maxPages = options?.maxPages ?? SYNC_MAX_PAGES_PER_RUN;
  const cutoffSeconds = options?.cutoffSeconds ?? (trigger === 'cron' ? CRON_SYNC_CUTOFF_SECONDS : SYNC_CUTOFF_SECONDS);
  const cutoffMs = cutoffSeconds * 1000;
  const lockTag = `bfsync:${connectionId}`;
  let syncRunId: string | null = null;
  let failureCompany: { companyId: string; institutionName: string; notifyOnFailure: boolean } | null = null;
  const notifications: Array<{ companyId: string; title: string; body: string }> = [];
  const counts = { ...ZERO_OUTCOME };
  let pages = 0;
  // Pages that actually wrote changes. Pure-dedupe replay pages (cursor
  // restart re-fetching already-committed history) must not burn the page
  // budget, or a >1,000-row connection restarting from null livelocks:
  // every run spends all 10 pages deduping and never reaches new rows.
  // The hard Plaid-call cap + time cutoff bound total work instead.
  let writePages = 0;
  let plaidCalls = 0;
  let stage: 'lease' | 'setup' | 'plaid_fetch' | 'db_commit' | 'finalize' = 'lease';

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

    stage = 'setup';
    const byProviderId = new Map<string, any>(accounts.map((a: any) => [a.providerAccountId, a]));
    const rules = await loadRules(connection.companyId);
    const coaRows = await db.chartOfAccount.findMany({ where: { companyId: connection.companyId, active: true }, select: { id: true, code: true } });
    const coaByCode = new Map(coaRows.map((c) => [c.code, c.id]));
    const accessToken = decryptToken(connection.accessTokenEncrypted);

    // Plaid pagination cursors are only valid for the pagination sequence
    // that issued them: if bank data mutates mid-pagination, Plaid returns
    // TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION / INVALID_CURSOR and the
    // stored mid-pagination cursor fails deterministically on every retry.
    // Recovery is to restart pagination — first from this run's start
    // cursor (the cursor that began the current sequence, per Plaid
    // guidance), and if that stored cursor is itself the invalid
    // mid-pagination one (partial run committed page 1, later run wedges),
    // from null (full replay). Provider-link dedupe makes replaying
    // committed pages safe. The stored cursor is deliberately NOT cleared
    // in a failure-path DB write: it is only overwritten atomically with
    // the first successfully committed restart page, so a crash mid-restart
    // simply re-enters this same recovery on the next run.
    const runStartCursor: string | null = connection.transactionsCursor;
    let cursor: string | null = runStartCursor;
    let cursorRestarts = 0;
    const triedRestartCursors = new Set<string | null>();
    let partial = false;
    let hasMore = false;
    let providerPending = false;

    for (;;) {
      if (Date.now() - started >= cutoffMs) {
        if (pages > 0) {
          partial = true;
          hasMore = true;
          break;
        }
        throw new SyncBudgetError();
      }

      if (plaidCalls >= SYNC_MAX_PLAID_CALLS_PER_RUN) {
        if (pages > 0) {
          partial = true;
          hasMore = true;
          break;
        }
        throw new SyncBudgetError();
      }

      stage = 'plaid_fetch';
      let page;
      try {
        plaidCalls += 1;
        page = await syncTransactionsPage({ accessToken, cursor, count: pageSize }); // HTTP outside any tx
      } catch (fetchError) {
        if (classifySyncError(fetchError).code !== 'PLAID_INVALID_CURSOR') throw fetchError;
        // Restart targets in order: run-start cursor (only useful once this
        // run has paginated past it), then null (full replay). Never retry
        // the cursor that just failed, never restart unboundedly.
        const restartTargets: Array<string | null> = [];
        if (pages > 0 && runStartCursor !== cursor) restartTargets.push(runStartCursor);
        if (cursor !== null) restartTargets.push(null);
        const target = restartTargets.find((t) => !triedRestartCursors.has(t));
        if (target === undefined || cursorRestarts >= SYNC_MAX_CURSOR_RESTARTS) throw fetchError;
        triedRestartCursors.add(target);
        cursorRestarts += 1;
        console.error('[bf-sync] invalid cursor; restarting pagination', {
          connectionId, syncRunId, trigger, restart: cursorRestarts,
          fromRunStart: target !== null && target === runStartCursor,
          pagesCommitted: pages,
        });
        cursor = target;
        continue;
      }

      // Plaid returns an empty next_cursor with has_more=true and zero rows
      // while initial historical data is still being assembled by the bank.
      // Do not overwrite the cursor with "" or burn the page budget spinning.
      if (
        page.hasMore &&
        !page.nextCursor &&
        page.added.length === 0 &&
        page.modified.length === 0 &&
        page.removed.length === 0
      ) {
        partial = true;
        hasMore = true;
        providerPending = true;
        break;
      }

      stage = 'db_commit';
      const pageCounts = {
        added: 0,
        deduped: 0,
        settled: 0,
        held: 0,
        updated: 0,
        removedMarked: 0,
        blockedUpdates: 0,
      };
      const pageNotifications: Array<{ companyId: string; title: string; body: string }> = [];
      const nextCursor = page.nextCursor || cursor;

      await db.$transaction(async (tx) => {
        const mappedModified = page.modified.filter((i: any) => Boolean(byProviderId.get(i.providerAccountId)?.financialAccountId));
        const mappedAddedRaw = page.added.filter((i: any) => Boolean(byProviderId.get(i.providerAccountId)?.financialAccountId));

        // Batched prefetch of feed links for mapped rows in this page.
        const pageProviderIds = [...mappedModified, ...mappedAddedRaw].flatMap((i: any) =>
          [i.providerTransactionId, i.pendingTransactionId].filter(Boolean)
        );
        // NOTE: the link unique is (providerAccountId, providerTransactionId)
        // with no connection scope, so prefetch across connections too —
        // a link created by an earlier connection for the same provider
        // account must dedupe here, not throw P2002 on create.
        // Also match links whose PENDING id is in this page: after a
        // settlement the link's providerTransactionId is the settled id,
        // so a later replay of the pending row (e.g. null-cursor restart)
        // only finds the link via pendingTransactionId — that is what
        // populates supersededPendingIds across runs.
        const prefetchedLinks = pageProviderIds.length ? await tx.bankFeedTransaction.findMany({
          where: {
            OR: [
              { providerTransactionId: { in: pageProviderIds } },
              { pendingTransactionId: { in: pageProviderIds } },
            ],
          },
          include: { transaction: { select: { id: true, status: true, reconciledInId: true, voidedAt: true, categoryId: true, appliedRuleId: true, date: true } } },
        }) : [];
        const linkByKey = new Map(prefetchedLinks.map((l: any) => [`${l.providerAccountId}|${l.providerTransactionId}`, l]));
        // transactionId is also unique on the link: never link a second
        // provider id to a transaction that already has a link.
        const claimedTransactionIds = new Set<string>(
          prefetchedLinks.map((l: any) => l.transactionId).filter(Boolean),
        );
        // Provider ids already superseded by a settled id (pending id of an
        // existing link): a late replay of the pending row must not create
        // a duplicate review row.
        const supersededPendingIds = new Set<string>(
          prefetchedLinks.map((l: any) => l.pendingTransactionId).filter(Boolean),
        );
        // Provider transaction ids are globally unique at Plaid: a link
        // under a DIFFERENT provider account for the same id is still the
        // same transaction and must dedupe, not create a second row.
        const existingProviderIds = new Set<string>(
          prefetchedLinks.map((l: any) => l.providerTransactionId).filter(Boolean),
        );

        for (const item of page.removed) {
          if (!item.transactionId) continue;
          const marked = await tx.bankFeedTransaction.updateMany({
            where: { connectionId, providerTransactionId: item.transactionId, removedByProviderAt: null },
            data: { removedByProviderAt: new Date() },
          });
          pageCounts.removedMarked += marked.count;
          // Review-stage rows are kept (deletion is a human decision in
          // BF-4's UI); owners get a notification so nothing is lost.
          if (marked.count > 0) {
            pageNotifications.push({
              companyId: connection.companyId,
              title: 'Bank feed: provider removed a transaction',
              body: `${connection.institutionName} removed a transaction that is still waiting in Review & match. It has been kept for your decision.`,
            });
          }
        }

        for (const item of mappedModified) {
          const feedAccount = byProviderId.get(item.providerAccountId);
          if (!feedAccount?.financialAccountId) continue;
          const link = linkByKey.get(`${item.providerAccountId}|${item.providerTransactionId}`);
          if (!link?.transaction || (link.connectionId && link.connectionId !== connectionId)) continue;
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
            pageCounts.blockedUpdates += 1;
            pageNotifications.push({
              companyId: connection.companyId,
              title: 'Bank feed: correction blocked',
              body: `${connection.institutionName} changed a transaction that has already been posted or reconciled. Review it manually in the banking screen.`,
            });
            continue;
          }
          await tx.transaction.update({
            where: { id: row.id },
            data: { date: new Date(item.date), description: item.description, amount: normalizeFeedAmount(item.amount) },
          });
          pageCounts.updated += 1;
        }

        // Pre-normalize mapped additions and batch-prefetch exact dedupe hits
        // and per-account statement-overlap candidates instead of querying
        // inside the per-row loop (previously 2N SELECTs per page).
        const preparedAdded = mappedAddedRaw.map((item) => {
          const feedAccount = byProviderId.get(item.providerAccountId)!;
          const amount = normalizeFeedAmount(item.amount);
          const dedupeHash = makeDedupeKey({
            date: item.date,
            amount,
            description: item.description,
            fitid: item.providerTransactionId,
          });
          const hasPendingMatch = Boolean(
            item.pendingTransactionId &&
              linkByKey.get(`${item.providerAccountId}|${item.pendingTransactionId}`)?.transaction
          );
          const hasOwnLink = linkByKey.has(`${item.providerAccountId}|${item.providerTransactionId}`);
          return { item, feedAccount, amount, dedupeHash, hasPendingMatch, hasOwnLink };
        });

        const nonSettled = preparedAdded.filter((e) => !e.hasPendingMatch && !e.hasOwnLink);
        const existingByAccountHash = new Map<string, string>();
        if (nonSettled.length > 0) {
          const accountIds = Array.from(new Set(nonSettled.map((e) => e.feedAccount.financialAccountId as string)));
          const dedupeHashes = Array.from(new Set(nonSettled.map((e) => e.dedupeHash)));
          const existingRows = await tx.transaction.findMany({
            where: {
              companyId: connection.companyId,
              financialAccountId: { in: accountIds },
              dedupeHash: { in: dedupeHashes },
            },
            select: { id: true, financialAccountId: true, dedupeHash: true },
          });
          for (const r of existingRows) {
            if (r.dedupeHash && r.financialAccountId) {
              existingByAccountHash.set(`${r.financialAccountId}|${r.dedupeHash}`, r.id);
            }
          }
        }

        const overlapByAccount = new Map<string, Array<{ id: string; date: Date; amount: number; description: string }>>();
        const dateBoundsByAccount = new Map<string, { min: number; max: number }>();
        for (const entry of nonSettled) {
          const faId = entry.feedAccount.financialAccountId as string;
          if (existingByAccountHash.has(`${faId}|${entry.dedupeHash}`)) continue;
          const t = new Date(entry.item.date).getTime();
          const cur = dateBoundsByAccount.get(faId);
          if (!cur) dateBoundsByAccount.set(faId, { min: t, max: t });
          else {
            if (t < cur.min) cur.min = t;
            if (t > cur.max) cur.max = t;
          }
        }
        for (const [faId, bounds] of dateBoundsByAccount.entries()) {
          const overlapRows = await tx.transaction.findMany({
            where: {
              companyId: connection.companyId,
              financialAccountId: faId,
              // Different provider IDs are different transactions, even
              // when two purchases have identical dates/amounts/descriptions.
              source: { not: 'feed' },
              bankFeedTransaction: { is: null },
              date: { gte: new Date(bounds.min - 2 * DAY_MS), lte: new Date(bounds.max + 2 * DAY_MS) },
            },
            select: { id: true, date: true, amount: true, description: true },
          });
          overlapByAccount.set(
            faId,
            overlapRows.map((c) => ({ ...c, amount: Number(c.amount) })),
          );
        }
        const claimedOverlapIds = new Set<string>();

        // Exact/overlap candidates may already carry a feed link under a
        // provider id that is NOT in this page (e.g. statement row linked
        // by overlap to provider Y, now arriving as provider X). Those
        // links were not prefetched above, so claimedTransactionIds would
        // miss them and the upsert below would violate the transactionId
        // unique (P2002) and wedge the cursor. Prefetch candidate links.
        const candidateTxnIds = Array.from(new Set<string>([
          ...existingByAccountHash.values(),
          ...Array.from(overlapByAccount.values()).flatMap((rows) => rows.map((r) => r.id)),
        ]));
        if (candidateTxnIds.length > 0) {
          const candidateLinks = await tx.bankFeedTransaction.findMany({
            where: { transactionId: { in: candidateTxnIds } },
            select: { transactionId: true },
          });
          for (const l of candidateLinks) {
            if (l.transactionId) claimedTransactionIds.add(l.transactionId);
          }
        }

        for (const entry of preparedAdded) {
          const { item, feedAccount, amount, dedupeHash } = entry;
          const providerIdKey = {
            providerAccountId: item.providerAccountId,
            providerTransactionId: item.providerTransactionId,
          };

          // ── 0. Provider-link dedupe: this provider transaction already
          // has a link (earlier page, earlier run, overlap-linked import
          // row, or settled row whose dedupeHash still keys the pending
          // id). Exact-hash dedupe below misses those cases and
          // link.create then throws P2002, wedging the cursor. The link
          // is the dedupe authority — skip creation.
          const ownLink = linkByKey.get(`${item.providerAccountId}|${item.providerTransactionId}`);
          const pendingLinkForOwn = item.pendingTransactionId
            ? linkByKey.get(`${item.providerAccountId}|${item.pendingTransactionId}`)
            : undefined;
          const ownIsPendingRow = Boolean(
            ownLink && pendingLinkForOwn?.transaction &&
              (ownLink.transactionId ?? ownLink.transaction?.id) === pendingLinkForOwn.transaction.id,
          );
          if (ownLink && !ownIsPendingRow) {
            pageCounts.deduped += 1;
            continue;
          }
          if (!ownLink && existingProviderIds.has(item.providerTransactionId)) {
            // Same provider transaction already linked under another
            // provider account — dedupe instead of a duplicate row.
            pageCounts.deduped += 1;
            continue;
          }
          if (supersededPendingIds.has(item.providerTransactionId)) {
            pageCounts.deduped += 1;
            continue;
          }

          // ── 1. Pending → settled: update the pending row in place, keeping
          // the user's categorization — never create a duplicate.
          if (item.pendingTransactionId) {
            const pendingLink = linkByKey.get(`${item.providerAccountId}|${item.pendingTransactionId}`);
            if (pendingLink?.transaction && (!pendingLink.connectionId || pendingLink.connectionId === connectionId)) {
              const row = pendingLink.transaction;
              const lockedThrough = feedAccount.financialAccount?.lockedThrough;
              if (row.reconciledInId || row.voidedAt || !['toreview', 'categorized'].includes(row.status) ||
                (lockedThrough && (row.date <= lockedThrough || new Date(item.date) <= lockedThrough))) {
                pageCounts.blockedUpdates += 1;
                pageNotifications.push({
                  companyId: connection.companyId,
                  title: 'Bank feed: settlement blocked',
                  body: `${connection.institutionName} settled a transaction that has already been posted or reconciled. Review it manually.`,
                });
                // Do not create a second row for a blocked settlement.
                continue;
              } else {
                // Keep the user's categorization; update amounts/date only.
                // Re-key dedupeHash to the settled provider id so later
                // exact-hash dedupe hits this row. No P2002 catch here:
                // step 0 already proved the settled id has no link, and
                // catching a constraint error inside a Postgres
                // transaction poisons the rest of the page anyway.
                await tx.transaction.update({
                  where: { id: row.id },
                  data: { date: new Date(item.date), description: item.description, amount, dedupeHash },
                });
                await tx.bankFeedTransaction.update({
                  where: {
                    providerAccountId_providerTransactionId: {
                      providerAccountId: item.providerAccountId,
                      providerTransactionId: item.pendingTransactionId,
                    },
                  },
                  // Persist pendingTransactionId too: without it, a later
                  // replay of the pending row in another run cannot find
                  // this link and creates a duplicate review row.
                  data: {
                    providerTransactionId: item.providerTransactionId,
                    pendingTransactionId: item.pendingTransactionId,
                    settledAt: new Date(),
                  },
                });
                linkByKey.delete(`${item.providerAccountId}|${item.pendingTransactionId}`);
                linkByKey.set(`${item.providerAccountId}|${item.providerTransactionId}`, {
                  ...pendingLink,
                  providerTransactionId: item.providerTransactionId,
                  pendingTransactionId: item.pendingTransactionId,
                });
                supersededPendingIds.add(item.pendingTransactionId);
                existingProviderIds.add(item.providerTransactionId);
                existingByAccountHash.set(`${feedAccount.financialAccountId}|${dedupeHash}`, row.id);
                pageCounts.settled += 1;
                continue;
              }
            }
          }

          // ── 2. Exact dedupe against the shared hash (feeds AND imports).
          const accountHashKey = `${feedAccount.financialAccountId}|${dedupeHash}`;
          const existingId = existingByAccountHash.get(accountHashKey);
          if (existingId) {
            pageCounts.deduped += 1;
            // transactionId is unique on the link: if that row already
            // has a link under another provider id, linking again would
            // throw P2002. The row exists; dedupe is enough.
            if (!claimedTransactionIds.has(existingId)) {
              await tx.bankFeedTransaction.upsert({
                where: { providerAccountId_providerTransactionId: providerIdKey },
                create: { connectionId, ...providerIdKey, pendingTransactionId: item.pendingTransactionId, transactionId: existingId },
                update: { transactionId: existingId },
              });
              claimedTransactionIds.add(existingId);
              linkByKey.set(`${item.providerAccountId}|${item.providerTransactionId}`, {
                connectionId, ...providerIdKey, pendingTransactionId: item.pendingTransactionId, transactionId: existingId,
              });
              if (item.pendingTransactionId) supersededPendingIds.add(item.pendingTransactionId);
              existingProviderIds.add(item.providerTransactionId);
            }
            continue;
          }

          // ── 3. Statement-overlap comparison (same account, amount and a
          // small date window). High-confidence matches dedupe; ambiguous
          // matches are created but flagged for human review.
          const overlapCandidates = (overlapByAccount.get(feedAccount.financialAccountId!) ?? []).filter(
            (c) => !claimedOverlapIds.has(c.id),
          );
          const overlap = classifyOverlap(
            { date: new Date(item.date), amount, description: item.description },
            overlapCandidates,
          );
          if (overlap.verdict === 'duplicate' && overlap.matchId) {
            claimedOverlapIds.add(overlap.matchId);
            pageCounts.deduped += 1;
            if (!claimedTransactionIds.has(overlap.matchId)) {
              await tx.bankFeedTransaction.upsert({
                where: { providerAccountId_providerTransactionId: providerIdKey },
                create: { connectionId, ...providerIdKey, pendingTransactionId: item.pendingTransactionId, transactionId: overlap.matchId, overlapCandidate: true },
                update: { transactionId: overlap.matchId },
              });
              claimedTransactionIds.add(overlap.matchId);
              linkByKey.set(`${item.providerAccountId}|${item.providerTransactionId}`, {
                connectionId, ...providerIdKey, pendingTransactionId: item.pendingTransactionId, transactionId: overlap.matchId,
              });
              if (item.pendingTransactionId) supersededPendingIds.add(item.pendingTransactionId);
              existingProviderIds.add(item.providerTransactionId);
            }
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
          let taxCode: string | null = null;
          let taxRate: number | null = null;
          if (hit) {
            appliedRuleId = hit.rule.id;
            if (hit.categoryCode) categoryId = coaByCode.get(hit.categoryCode) ?? null;
            if (hit.taxCode) taxCode = hit.taxCode;
            if (hit.taxRate != null) taxRate = Number(hit.taxRate);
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
              taxCode,
              taxRate,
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
          existingByAccountHash.set(accountHashKey, row.id);
          claimedTransactionIds.add(row.id);
          linkByKey.set(`${item.providerAccountId}|${item.providerTransactionId}`, {
            connectionId,
            ...providerIdKey,
            pendingTransactionId: item.pendingTransactionId,
            transactionId: row.id,
            transaction: {
              id: row.id, status: 'toreview', reconciledInId: null, voidedAt: null,
              categoryId, appliedRuleId, date: new Date(item.date),
            },
          });
          if (item.pendingTransactionId) supersededPendingIds.add(item.pendingTransactionId);
          existingProviderIds.add(item.providerTransactionId);
          pageCounts.added += 1;
          if (overlap.verdict === 'ambiguous') pageCounts.held += 1;
        }

        // Advance cursor atomically with this page's rows. Never overwrite a
        // valid cursor with an empty string.
        await tx.bankConnection.update({
          where: { id: connectionId },
          data: {
            ...(nextCursor ? { transactionsCursor: nextCursor } : {}),
            lastSyncAt: new Date(),
          },
        });
      }, { maxWait: 15000, timeout: 30000 }); // page rows + cursor commit atomically

      // Page committed — fold its counts, cursor, and notifications into run state.
      cursor = nextCursor;
      pages += 1;
      if (pageCounts.added + pageCounts.updated + pageCounts.settled + pageCounts.removedMarked > 0) {
        writePages += 1;
      }
      counts.added += pageCounts.added;
      counts.deduped += pageCounts.deduped;
      counts.settled += pageCounts.settled;
      counts.held += pageCounts.held;
      counts.updated += pageCounts.updated;
      counts.removedMarked += pageCounts.removedMarked;
      counts.blockedUpdates += pageCounts.blockedUpdates;
      notifications.push(...pageNotifications);

      if (!page.hasMore) break;
      if (writePages >= maxPages || plaidCalls >= SYNC_MAX_PLAID_CALLS_PER_RUN || Date.now() - started >= cutoffMs) {
        partial = true;
        hasMore = true;
        break;
      }
    }

    stage = 'finalize';
    const partialMessage = partial ? buildPartialMessage(counts, providerPending) : undefined;
    await db.bankSyncRun.update({
      where: { id: syncRun.id },
      data: {
        status: 'success',
        finishedAt: new Date(),
        addedCount: counts.added,
        dedupedCount: counts.deduped,
        error: partialMessage ?? null,
      },
    });
    // A successful authenticated provider read confirms reconnect succeeded.
    if (connection.status === 'login_required' || connection.status === 'error') {
      await db.bankConnection.update({ where: { id: connectionId }, data: { status: 'active' } });
    }

    const outcome: SyncOutcome = {
      ...counts,
      syncRunId: syncRun.id,
      pages,
      cursorRestarts,
      partial,
      hasMore,
      ...(partialMessage ? { message: partialMessage } : {}),
    };
    // Only notifications from committed pages are emitted.
    for (const notice of notifications) await notifyCompany(notice.companyId, notice.title, notice.body);
    return outcome;
  } catch (error) {
    const classified = classifySyncError(error);
    console.error('[bf-sync] sync failed', {
      connectionId,
      syncRunId,
      trigger,
      stage,
      code: classified.code,
      ...(classified.providerCode ? { providerCode: classified.providerCode } : {}),
      ...(classified.prismaCode ? { prismaCode: classified.prismaCode } : {}),
      ...(classified.constraintTarget ? { constraintTarget: classified.constraintTarget } : {}),
      ...(classified.httpStatus ? { httpStatus: classified.httpStatus } : {}),
      pagesCommitted: pages,
      added: counts.added,
      deduped: counts.deduped,
      elapsedMs: Date.now() - started,
    });
    // Lease run persists; mark it failed with committed counts and safe error code.
    if (syncRunId && failureCompany) {
      const company = failureCompany as { companyId: string; institutionName: string; notifyOnFailure: boolean };
      try {
        await db.bankSyncRun.update({
          where: { id: syncRunId },
          data: {
            status: 'failed',
            finishedAt: new Date(),
            addedCount: counts.added,
            dedupedCount: counts.deduped,
            error: classified.userMessage,
          },
        });
      } catch { console.error('[bf-sync] could not persist failure record'); }
      if (company.notifyOnFailure) {
        await notifyCompany(company.companyId, 'Bank feed: sync failed', classified.userMessage);
      }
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
