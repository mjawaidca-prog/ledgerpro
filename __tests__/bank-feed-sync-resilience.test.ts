import { NextRequest } from 'next/server';

process.env.BANK_FEED_KEK = Buffer.alloc(32, 7).toString('base64');

// Stateful in-memory store simulating atomic per-page commits and rollbacks
// so we can verify cursor advancement, resume without duplicates, and
// rolled-back page isolation.
interface StoredTx {
  id: string;
  companyId: string;
  financialAccountId: string;
  date: Date;
  description: string;
  amount: number;
  dedupeHash: string;
  status: string;
  source: string;
}

interface StoredLink {
  connectionId: string;
  providerAccountId: string;
  providerTransactionId: string;
  pendingTransactionId: string | null;
  transactionId: string | null;
  overlapCandidate: boolean;
}

let storedCursor: string | null = null;
let storedTxs: StoredTx[] = [];
let storedLinks: StoredLink[] = [];
let storedSyncRuns: Array<{ id: string; status: string; addedCount: number; dedupedCount: number; error: string | null }> = [];
let nextId = 1;
let txFindManyCalls: any[] = [];
let failOnTxCreateNumber: number | null = null;
let failErrorToThrow: unknown = null;
let txCreateCountInRun = 0;

const mockSyncPage = jest.fn();
const mockAuditLog = jest.fn();
const mockRequireCompany = jest.fn();
const mockJournalCreate = jest.fn();

const feedAccounts = [
  { providerAccountId: 'rbc-9734', financialAccountId: 'gl-9734', isFeeding: true, financialAccount: { lockedThrough: null } },
  { providerAccountId: 'rbc-1243', financialAccountId: 'gl-1243', isFeeding: true, financialAccount: { lockedThrough: null } },
  { providerAccountId: 'rbc-4526', financialAccountId: 'gl-4526', isFeeding: true, financialAccount: { lockedThrough: null } },
];

jest.mock('@/lib/db', () => ({
  db: {
    chartOfAccount: { findMany: async () => [] },
    bankRule: { findMany: async () => [] },
    membership: { findMany: async () => [] },
    notification: { create: async () => ({}) },
    bankConnection: {
      findFirst: async ({ where }: any) => (where.id === 'conn-agha' ? { id: 'conn-agha' } : null),
      update: async ({ data }: any) => {
        if (data.transactionsCursor !== undefined) storedCursor = data.transactionsCursor;
        return {};
      },
    },
    bankSyncRun: {
      update: async ({ where, data }: any) => {
        const run = storedSyncRuns.find((r) => r.id === where.id);
        if (run) {
          if (data.status !== undefined) run.status = data.status;
          if (data.addedCount !== undefined) run.addedCount = data.addedCount;
          if (data.dedupedCount !== undefined) run.dedupedCount = data.dedupedCount;
          if (data.error !== undefined) run.error = data.error;
        }
        return run ?? {};
      },
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      // Snapshot state so an error inside the page transaction rolls back atomically.
      const snapCursor = storedCursor;
      const snapTxs = storedTxs.map((t) => ({ ...t }));
      const snapLinks = storedLinks.map((l) => ({ ...l }));

      const txClient = {
        $queryRaw: async () => [],
        bankConnection: {
          findUniqueOrThrow: async () => ({
            id: 'conn-agha',
            companyId: 'co-agha',
            institutionName: 'RBC Royal Bank',
            status: 'active',
            transactionsCursor: storedCursor,
            cadence: 'daily',
            autoCategorize: true,
            notifyOnFailure: false,
            accessTokenEncrypted: 'v1.enc',
          }),
          update: async ({ data }: any) => {
            if (data.transactionsCursor !== undefined) storedCursor = data.transactionsCursor;
            return {};
          },
        },
        bankSyncRun: {
          findFirst: async () => null,
          create: async () => {
            const run = { id: `run-${storedSyncRuns.length + 1}`, status: 'running', addedCount: 0, dedupedCount: 0, error: null };
            storedSyncRuns.push(run);
            return run;
          },
          update: async ({ where, data }: any) => {
            const run = storedSyncRuns.find((r) => r.id === where.id);
            if (run) Object.assign(run, data);
            return run ?? {};
          },
        },
        bankFeedAccount: {
          findMany: async () => feedAccounts,
        },
        transaction: {
          findMany: async (args: any) => {
            txFindManyCalls.push(args);
            const where = args?.where ?? {};
            if (where.dedupeHash?.in) {
              const hashes = new Set(where.dedupeHash.in as string[]);
              const accounts = new Set(where.financialAccountId?.in ?? []);
              return storedTxs
                .filter((t) => t.companyId === where.companyId && accounts.has(t.financialAccountId) && hashes.has(t.dedupeHash))
                .map((t) => ({ id: t.id, financialAccountId: t.financialAccountId, dedupeHash: t.dedupeHash }));
            }
            if (where.source?.not === 'feed') {
              return storedTxs
                .filter((t) => {
                  if (t.companyId !== where.companyId || t.financialAccountId !== where.financialAccountId) return false;
                  if (t.source === 'feed') return false;
                  if (storedLinks.some((l) => l.transactionId === t.id)) return false;
                  if (where.date?.gte && t.date < where.date.gte) return false;
                  if (where.date?.lte && t.date > where.date.lte) return false;
                  return true;
                })
                .map((t) => ({ id: t.id, date: t.date, amount: t.amount, description: t.description }));
            }
            return [];
          },
          create: async ({ data }: any) => {
            txCreateCountInRun += 1;
            if (failOnTxCreateNumber !== null && txCreateCountInRun === failOnTxCreateNumber) {
              throw failErrorToThrow ?? Object.assign(new Error('Transaction already closed'), { code: 'P2028' });
            }
            const row: StoredTx = {
              id: `tx-${nextId++}`,
              companyId: data.companyId,
              financialAccountId: data.financialAccountId,
              date: data.date,
              description: data.description,
              amount: data.amount,
              dedupeHash: data.dedupeHash,
              status: data.status,
              source: data.source,
            };
            storedTxs.push(row);
            return row;
          },
          update: async ({ where, data }: any) => {
            const row = storedTxs.find((t) => t.id === where.id);
            if (row) Object.assign(row, data);
            return row ?? {};
          },
        },
        bankFeedTransaction: {
          findMany: async (args: any) => {
            if (args?.where?.transactionId?.in) {
              const txnIds = new Set(args.where.transactionId.in as string[]);
              return storedLinks
                .filter((l) => l.transactionId && txnIds.has(l.transactionId))
                .map((l) => ({ transactionId: l.transactionId }));
            }
            const orClauses: any[] = args?.where?.OR ?? [];
            const ids = new Set<string>([
              ...(args?.where?.providerTransactionId?.in ?? []),
              ...orClauses.flatMap((c) => c.providerTransactionId?.in ?? []),
            ]);
            const pendingIds = new Set<string>(
              orClauses.flatMap((c) => c.pendingTransactionId?.in ?? []),
            );
            return storedLinks
              .filter((l) => ids.has(l.providerTransactionId) || (l.pendingTransactionId && pendingIds.has(l.pendingTransactionId)))
              .map((l) => ({
                ...l,
                transaction: storedTxs.find((t) => t.id === l.transactionId)
                  ? { ...storedTxs.find((t) => t.id === l.transactionId), reconciledInId: null, voidedAt: null, categoryId: null, appliedRuleId: null }
                  : null,
              }));
          },
          create: async ({ data }: any) => {
            // Enforce the real Prisma uniques: (providerAccountId,
            // providerTransactionId) and transactionId.
            if (
              storedLinks.some(
                (l) => l.providerAccountId === data.providerAccountId && l.providerTransactionId === data.providerTransactionId,
              ) ||
              (data.transactionId && storedLinks.some((l) => l.transactionId === data.transactionId))
            ) {
              throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
            }
            const link: StoredLink = {
              connectionId: data.connectionId,
              providerAccountId: data.providerAccountId,
              providerTransactionId: data.providerTransactionId,
              pendingTransactionId: data.pendingTransactionId ?? null,
              transactionId: data.transactionId ?? null,
              overlapCandidate: Boolean(data.overlapCandidate),
            };
            storedLinks.push(link);
            return link;
          },
          upsert: async ({ where, create, update }: any) => {
            const key = where.providerAccountId_providerTransactionId;
            const existing = storedLinks.find(
              (l) => l.providerAccountId === key.providerAccountId && l.providerTransactionId === key.providerTransactionId,
            );
            if (existing) {
              if (update.transactionId && storedLinks.some((l) => l !== existing && l.transactionId === update.transactionId)) {
                throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
              }
              existing.transactionId = update.transactionId;
              return existing;
            }
            if (create.transactionId && storedLinks.some((l) => l.transactionId === create.transactionId)) {
              throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
            }
            const link: StoredLink = {
              connectionId: create.connectionId,
              providerAccountId: create.providerAccountId,
              providerTransactionId: create.providerTransactionId,
              pendingTransactionId: create.pendingTransactionId ?? null,
              transactionId: create.transactionId ?? null,
              overlapCandidate: Boolean(create.overlapCandidate),
            };
            storedLinks.push(link);
            return link;
          },
          update: async ({ where, data }: any) => {
            const key = where.providerAccountId_providerTransactionId;
            const link = storedLinks.find(
              (l) => l.providerAccountId === key.providerAccountId && l.providerTransactionId === key.providerTransactionId,
            );
            if (!link) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
            if (
              data.providerTransactionId &&
              storedLinks.some(
                (l) => l !== link && l.providerAccountId === link.providerAccountId && l.providerTransactionId === data.providerTransactionId,
              )
            ) {
              throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
            }
            Object.assign(link, data);
            return link;
          },
          updateMany: async () => ({ count: 0 }),
        },
        journalEntry: { create: (...a: unknown[]) => mockJournalCreate(...a) },
      };

      try {
        return await fn(txClient);
      } catch (err) {
        storedCursor = snapCursor;
        storedTxs = snapTxs;
        storedLinks = snapLinks;
        throw err;
      }
    },
  },
}));

jest.mock('@/lib/bank-feed/plaid-client', () => ({
  syncTransactionsPage: (...a: unknown[]) => mockSyncPage(...a),
}));
jest.mock('@/lib/bank-feed/crypto', () => ({
  decryptToken: jest.fn().mockReturnValue('access-production-secret-token-never-log'),
}));
jest.mock('@/lib/api-helpers', () => ({
  requireCompany: (...a: unknown[]) => mockRequireCompany(...a),
  auditLog: (...a: unknown[]) => mockAuditLog(...a),
}));

import { syncConnection, SYNC_PAGE_SIZE } from '@/lib/bank-feed/sync';
import { classifySyncError } from '@/lib/bank-feed/errors';
import { makeDedupeKey } from '@/lib/banking/dedupe';
import { POST as manualSyncRoute, maxDuration as manualSyncMaxDuration } from '@/app/api/plaid/connections/[id]/sync/route';
import { maxDuration as webhookMaxDuration } from '@/app/api/plaid/webhook/route';

function makeItem(index: number, accountId = 'rbc-9734') {
  const day = String((index % 28) + 1).padStart(2, '0');
  return {
    providerTransactionId: `ptx-${index}`,
    providerAccountId: accountId,
    pendingTransactionId: null,
    date: `2026-11-${day}`,
    description: `VENDOR ${index}`,
    amount: -(10 + index),
    currency: 'CAD',
  };
}

describe('Bank-feed initial sync resilience, resume, and safe error codes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storedCursor = null;
    storedTxs = [];
    storedLinks = [];
    storedSyncRuns = [];
    nextId = 1;
    txFindManyCalls = [];
    failOnTxCreateNumber = null;
    failErrorToThrow = null;
    txCreateCountInRun = 0;
    mockRequireCompany.mockResolvedValue({ companyId: 'co-agha', userId: 'user-1', error: null });
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('large initial sync exceeding page budget commits progress, advances cursor, and resumes cleanly without duplicates', async () => {
    // Simulate a 4-page historical sync with maxPages=2 per run, including
    // unmapped Jackson Loan (rbc-7001) rows that must never feed.
    mockSyncPage
      .mockResolvedValueOnce({
        added: [makeItem(1, 'rbc-9734'), makeItem(2, 'rbc-1243'), makeItem(99, 'rbc-7001')],
        modified: [],
        removed: [],
        nextCursor: 'cursor-p1',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        added: [makeItem(3, 'rbc-4526'), makeItem(4, 'rbc-9734')],
        modified: [],
        removed: [],
        nextCursor: 'cursor-p2',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        // Replay item 4 to verify dedupe on resume + add new item 5
        added: [makeItem(4, 'rbc-9734'), makeItem(5, 'rbc-1243')],
        modified: [],
        removed: [],
        nextCursor: 'cursor-p3',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        added: [makeItem(6, 'rbc-4526')],
        modified: [],
        removed: [],
        nextCursor: 'cursor-final',
        hasMore: false,
      });

    // Run 1: hits page budget after 2 pages -> partial success, NOT failed
    const run1 = await syncConnection('conn-agha', 'manual', { maxPages: 2 });
    expect(run1.partial).toBe(true);
    expect(run1.hasMore).toBe(true);
    expect(run1.pages).toBe(2);
    expect(run1.added).toBe(4); // loan-7001 excluded
    expect(run1.deduped).toBe(0);
    expect(run1.message).toBe('Imported 4 so far; sync again to continue.');
    expect(storedCursor).toBe('cursor-p2');
    expect(storedTxs).toHaveLength(4);
    expect(storedTxs.every((t) => t.status === 'toreview' && t.source === 'feed')).toBe(true);
    expect(storedTxs.some((t) => t.financialAccountId === 'rbc-7001')).toBe(false);
    expect(mockJournalCreate).not.toHaveBeenCalled();
    expect(storedSyncRuns[0]).toMatchObject({
      status: 'success',
      addedCount: 4,
      dedupedCount: 0,
      error: 'Imported 4 so far; sync again to continue.',
    });
    expect(mockSyncPage).toHaveBeenNthCalledWith(1, expect.objectContaining({ cursor: null, count: SYNC_PAGE_SIZE }));
    expect(mockSyncPage).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: 'cursor-p1', count: SYNC_PAGE_SIZE }));

    // Run 2: resumes from cursor-p2, dedupes replayed item 4, finishes cleanly
    const run2 = await syncConnection('conn-agha', 'manual', { maxPages: 2 });
    expect(run2.partial).toBe(false);
    expect(run2.hasMore).toBe(false);
    expect(run2.pages).toBe(2);
    expect(run2.added).toBe(2);
    expect(run2.deduped).toBe(1);
    expect(run2.message).toBeUndefined();
    expect(storedCursor).toBe('cursor-final');
    expect(storedTxs).toHaveLength(6); // no duplicates created
    expect(storedSyncRuns[1]).toMatchObject({
      status: 'success',
      addedCount: 2,
      dedupedCount: 1,
      error: null,
    });
    expect(mockSyncPage).toHaveBeenNthCalledWith(3, expect.objectContaining({ cursor: 'cursor-p2' }));
    expect(mockSyncPage).toHaveBeenNthCalledWith(4, expect.objectContaining({ cursor: 'cursor-p3' }));
  });

  test('large initial sync exceeding time budget after committing page 1 returns partial progress and keeps cursor', async () => {
    const nowSpy = jest.spyOn(Date, 'now');
    let clock = 1_000_000;
    nowSpy.mockImplementation(() => clock);

    mockSyncPage.mockImplementationOnce(async () => {
      clock += 36_000; // simulate slow initial page exceeding 35s cutoff
      return {
        added: [makeItem(1, 'rbc-9734'), makeItem(2, 'rbc-1243')],
        modified: [],
        removed: [],
        nextCursor: 'cursor-after-slow-p1',
        hasMore: true,
      };
    });

    const outcome = await syncConnection('conn-agha', 'manual', { cutoffSeconds: 35 });
    expect(outcome.partial).toBe(true);
    expect(outcome.hasMore).toBe(true);
    expect(outcome.pages).toBe(1);
    expect(outcome.added).toBe(2);
    expect(outcome.message).toBe('Imported 2 so far; sync again to continue.');
    expect(storedCursor).toBe('cursor-after-slow-p1');
    expect(storedSyncRuns[0]).toMatchObject({ status: 'success', addedCount: 2 });
    expect(mockSyncPage).toHaveBeenCalledTimes(1);
  });

  test('batched per-page queries avoid N+1 SELECTs across 50 transactions on 2 accounts', async () => {
    const fiftyItems = Array.from({ length: 50 }, (_, i) => makeItem(i + 1, i % 2 === 0 ? 'rbc-9734' : 'rbc-1243'));
    mockSyncPage.mockResolvedValueOnce({
      added: fiftyItems,
      modified: [],
      removed: [],
      nextCursor: 'cursor-50',
      hasMore: false,
    });

    const outcome = await syncConnection('conn-agha', 'manual');
    expect(outcome.added).toBe(50);
    // 1 batched dedupeHash findMany + 2 per-account overlap findMany = 3 SELECTs (not 100!)
    expect(txFindManyCalls).toHaveLength(3);
  });

  test('Plaid empty next_cursor with hasMore=true pauses cleanly without overwriting cursor or spinning', async () => {
    mockSyncPage.mockResolvedValueOnce({
      added: [],
      modified: [],
      removed: [],
      nextCursor: '',
      hasMore: true,
      transactionsUpdateStatus: 'NOT_READY',
    });

    const outcome = await syncConnection('conn-agha', 'manual');
    expect(outcome.partial).toBe(true);
    expect(outcome.hasMore).toBe(true);
    expect(outcome.pages).toBe(0);
    expect(outcome.message).toMatch(/preparing initial transaction history/i);
    expect(storedCursor).toBeNull();
    expect(mockSyncPage).toHaveBeenCalledTimes(1);
    expect(storedSyncRuns[0]).toMatchObject({ status: 'success', addedCount: 0 });
  });

  test('page-2 DB timeout keeps page-1 rows and cursor, records accurate committed count and DB_TX_TIMEOUT', async () => {
    mockSyncPage
      .mockResolvedValueOnce({
        added: [makeItem(1, 'rbc-9734'), makeItem(2, 'rbc-1243')],
        modified: [],
        removed: [],
        nextCursor: 'cursor-p1',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        added: [makeItem(3, 'rbc-9734'), makeItem(4, 'rbc-1243')],
        modified: [],
        removed: [],
        nextCursor: 'cursor-p2',
        hasMore: false,
      });

    // Fail partway through page 2 (on the 4th tx create overall)
    failOnTxCreateNumber = 4;
    failErrorToThrow = Object.assign(new Error('Transaction already closed: timeout'), { code: 'P2028' });

    await expect(syncConnection('conn-agha', 'manual')).rejects.toThrow();
    expect(storedTxs).toHaveLength(2); // page 1 kept, page 2 rolled back
    expect(storedCursor).toBe('cursor-p1');
    expect(storedSyncRuns[0]).toMatchObject({
      status: 'failed',
      addedCount: 2, // only committed page-1 rows counted, NOT rolled-back page-2 item 3
      error: expect.stringContaining('DB_TX_TIMEOUT'),
    });
  });

  test('classifySyncError maps real failure categories safely without leaking secrets or transaction details', () => {
    const secretPayload = 'access-production-secret-12345 ACCT 9734 AGHA BROTHERS $4200';

    const plaidLogin = classifySyncError({
      message: secretPayload,
      response: { status: 400, data: { error_code: 'ITEM_LOGIN_REQUIRED', error_message: secretPayload } },
    });
    expect(plaidLogin.code).toBe('PLAID_ITEM_LOGIN_REQUIRED');
    expect(plaidLogin.userMessage).toContain('PLAID_ITEM_LOGIN_REQUIRED');
    expect(plaidLogin.userMessage).not.toContain('secret');
    expect(plaidLogin.userMessage).not.toContain('AGHA');

    const plaidNotReady = classifySyncError({
      response: { status: 400, data: { error_code: 'PRODUCT_NOT_READY', error_message: secretPayload } },
    });
    expect(plaidNotReady.code).toBe('PLAID_PRODUCT_NOT_READY');

    const plaidMutation = classifySyncError({
      response: { status: 400, data: { error_code: 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' } },
    });
    expect(plaidMutation.code).toBe('PLAID_INVALID_CURSOR');

    const plaidRateLimit = classifySyncError({
      response: { status: 429, data: { error_code: 'RATE_LIMIT_EXCEEDED' } },
    });
    expect(plaidRateLimit.code).toBe('PLAID_RATE_LIMIT');

    const plaidGeneric = classifySyncError({
      response: { status: 400, data: { error_code: 'NO_ACCOUNTS', error_message: secretPayload } },
    });
    expect(plaidGeneric.code).toBe('PLAID_API_ERROR');
    expect(plaidGeneric.userMessage).toContain('PLAID_API_ERROR:NO_ACCOUNTS');
    expect(plaidGeneric.userMessage).not.toContain('AGHA');

    const timeout = classifySyncError(Object.assign(new Error(`timeout of 20000ms exceeded ${secretPayload}`), { code: 'ECONNABORTED' }));
    expect(timeout.code).toBe('PLAID_TIMEOUT');
    expect(timeout.userMessage).not.toContain('AGHA');

    const dbTimeout = classifySyncError(Object.assign(new Error(secretPayload), { code: 'P2028' }));
    expect(dbTimeout.code).toBe('DB_TX_TIMEOUT');

    const dbConstraint = classifySyncError(Object.assign(new Error(secretPayload), { code: 'P2002' }));
    expect(dbConstraint.code).toBe('DB_CONSTRAINT_ERROR');
    expect(dbConstraint.userMessage).toContain('DB_CONSTRAINT_ERROR:P2002');
    expect(dbConstraint.userMessage).not.toContain('AGHA');

    const decrypt = classifySyncError(new Error(`Unsupported state or unable to authenticate data ${secretPayload}`));
    expect(decrypt.code).toBe('TOKEN_DECRYPT_ERROR');
    expect(decrypt.userMessage).not.toContain('secret');

    const unknown = classifySyncError(new Error(secretPayload));
    expect(unknown.code).toBe('SYNC_UNKNOWN_ERROR');
    expect(unknown.userMessage).toContain('SYNC_UNKNOWN_ERROR');
    expect(unknown.userMessage).not.toContain('secret');
    expect(unknown.userMessage).not.toContain('AGHA');
  });

  test('manual sync and webhook routes declare maxDuration=60 and return safe error codes on failure', async () => {
    expect(manualSyncMaxDuration).toBe(60);
    expect(webhookMaxDuration).toBe(60);

    mockSyncPage.mockRejectedValueOnce(
      Object.assign(new Error('timeout of 20000ms exceeded for token access-secret'), { code: 'ECONNABORTED' }),
    );
    const req = new NextRequest('http://localhost/api/plaid/connections/conn-agha/sync', { method: 'POST' });
    const res = await manualSyncRoute(req, { params: { id: 'conn-agha' } });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.code).toBe('PLAID_TIMEOUT');
    expect(body.error).toContain('PLAID_TIMEOUT');
    expect(JSON.stringify(body)).not.toContain('access-secret');
    expect(mockAuditLog).toHaveBeenCalledWith(
      'co-agha',
      'user-1',
      'bank_feed.sync.manual_failed',
      'bank_connection',
      'conn-agha',
      undefined,
      expect.objectContaining({ code: 'PLAID_TIMEOUT' }),
    );
  });

  test('manual sync route returns HTTP 200 with partial progress message when page budget is reached', async () => {
    let pageNum = 0;
    mockSyncPage.mockImplementation(async () => {
      pageNum += 1;
      return {
        added: [makeItem(pageNum, 'rbc-9734')],
        modified: [],
        removed: [],
        nextCursor: `cursor-route-${pageNum}`,
        hasMore: true,
      };
    });

    const req = new NextRequest('http://localhost/api/plaid/connections/conn-agha/sync', { method: 'POST' });
    const res = await manualSyncRoute(req, { params: { id: 'conn-agha' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.partial).toBe(true);
    expect(body.data.hasMore).toBe(true);
    expect(body.data.added).toBe(10);
    expect(body.data.message).toBe('Imported 10 so far; sync again to continue.');
    expect(storedCursor).toBe('cursor-route-10');
  });

  test('statement-overlap candidate is claimed at most once per page when two identical feed purchases arrive', async () => {
    storedTxs.push({
      id: 'stmt-1',
      companyId: 'co-agha',
      financialAccountId: 'gl-9734',
      date: new Date('2026-11-10'),
      description: 'COFFEE SHOP TORONTO',
      amount: -8.5,
      dedupeHash: 'stmt-hash-1',
      status: 'toreview',
      source: 'csv',
    });

    mockSyncPage.mockResolvedValueOnce({
      added: [
        {
          providerTransactionId: 'ptx-dup-a',
          providerAccountId: 'rbc-9734',
          pendingTransactionId: null,
          date: '2026-11-10',
          description: 'COFFEE SHOP TORONTO',
          amount: -8.5,
          currency: 'CAD',
        },
        {
          providerTransactionId: 'ptx-dup-b',
          providerAccountId: 'rbc-9734',
          pendingTransactionId: null,
          date: '2026-11-10',
          description: 'COFFEE SHOP TORONTO',
          amount: -8.5,
          currency: 'CAD',
        },
      ],
      modified: [],
      removed: [],
      nextCursor: 'cursor-overlap',
      hasMore: false,
    });

    const outcome = await syncConnection('conn-agha', 'manual');
    expect(outcome.deduped).toBe(1);
    expect(outcome.added).toBe(1);
    expect(storedTxs).toHaveLength(2); // original statement row + 1 second legitimate purchase
  });

  test('time budget exceeded before any page commits records SYNC_TIME_BUDGET failure', async () => {
    const nowSpy = jest.spyOn(Date, 'now');
    let calls = 0;
    nowSpy.mockImplementation(() => {
      calls += 1;
      // First call sets `started`; subsequent calls jump past the budget before page 1 runs.
      return calls === 1 ? 1_000_000 : 1_050_000;
    });

    await expect(syncConnection('conn-agha', 'manual', { cutoffSeconds: 10 })).rejects.toThrow();
    expect(mockSyncPage).not.toHaveBeenCalled();
    expect(storedCursor).toBeNull();
    expect(storedSyncRuns[0]).toMatchObject({
      status: 'failed',
      addedCount: 0,
      error: expect.stringContaining('SYNC_TIME_BUDGET'),
    });
  });

  test('P2002 regression: settled replay on next page dedupes by provider link, cursor advances', async () => {
    // Page 1 imported the pending row; its dedupeHash is keyed to the
    // PENDING provider id. Page 2 settles it, page 3 replays the settled
    // id (Plaid initial-sync overlap). Exact-hash dedupe misses because the
    // settled row kept the pending hash, so link.create used to throw
    // P2002 and wedge the cursor forever.
    storedTxs.push({
      id: 'tx-pending', companyId: 'co-agha', financialAccountId: 'gl-9734',
      date: new Date('2026-12-27'), description: 'PENDING PURCHASE', amount: -42,
      dedupeHash: makeDedupeKey({ date: '2026-12-27', amount: -42, description: 'PENDING PURCHASE', fitid: 'ptx-pending-1' }),
      status: 'toreview', source: 'feed',
    });
    storedLinks.push({
      connectionId: 'conn-agha', providerAccountId: 'rbc-9734',
      providerTransactionId: 'ptx-pending-1', pendingTransactionId: null,
      transactionId: 'tx-pending', overlapCandidate: false,
    });
    const settled = {
      providerTransactionId: 'ptx-settled-1', providerAccountId: 'rbc-9734',
      pendingTransactionId: 'ptx-pending-1', date: '2026-12-28',
      description: 'PENDING PURCHASE', amount: -42, currency: 'CAD',
    };
    mockSyncPage
      .mockResolvedValueOnce({ added: [settled], modified: [], removed: [], nextCursor: 'cursor-settle', hasMore: true })
      .mockResolvedValueOnce({ added: [{ ...settled, pendingTransactionId: null }, makeItem(7, 'rbc-1243')], modified: [], removed: [], nextCursor: 'cursor-final', hasMore: false });

    const run = await syncConnection('conn-agha', 'manual');
    expect(run.settled).toBe(1);
    expect(run.deduped).toBe(1);
    expect(run.added).toBe(1);
    expect(storedCursor).toBe('cursor-final');
    expect(storedTxs).toHaveLength(2);
    expect(storedLinks.filter((l) => l.providerTransactionId === 'ptx-settled-1')).toHaveLength(1);
  });

  test('P2002 regression: replay of overlap-linked row and in-page duplicate settle dedupe, no constraint error', async () => {
    // Existing link points at a statement-import row whose dedupeHash is a
    // content hash, not the provider fitid hash: replay must dedupe by
    // provider link instead of recreating the link (P2002).
    storedTxs.push({
      id: 'stmt-linked', companyId: 'co-agha', financialAccountId: 'gl-9734',
      date: new Date('2026-11-10'), description: 'COFFEE SHOP', amount: -8.5,
      dedupeHash: 'stmt-content-hash', status: 'toreview', source: 'csv',
    });
    storedLinks.push({
      connectionId: 'conn-agha', providerAccountId: 'rbc-9734',
      providerTransactionId: 'ptx-linked-1', pendingTransactionId: null,
      transactionId: 'stmt-linked', overlapCandidate: true,
    });
    const replay = {
      providerTransactionId: 'ptx-linked-1', providerAccountId: 'rbc-9734',
      pendingTransactionId: null, date: '2026-11-10',
      description: 'COFFEE SHOP', amount: -8.5, currency: 'CAD',
    };
    mockSyncPage.mockResolvedValueOnce({
      added: [replay, replay, makeItem(8, 'rbc-4526')],
      modified: [], removed: [], nextCursor: 'cursor-done', hasMore: false,
    });

    const run = await syncConnection('conn-agha', 'manual');
    expect(run.deduped).toBe(2);
    expect(run.added).toBe(1);
    expect(storedCursor).toBe('cursor-done');
    expect(storedTxs).toHaveLength(2);
  });

  test('P2002 regression: exact-hash row already linked under a provider id not in page dedupes, no upsert violation', async () => {
    // Statement row carries FITID hash for provider X but was overlap-linked
    // to provider Y earlier. Y is not in this page, so the link was not
    // prefetched; exact dedupe upsert used to create link X -> same
    // transactionId and throw P2002 (transactionId unique).
    storedTxs.push({
      id: 'stmt-fitid', companyId: 'co-agha', financialAccountId: 'gl-9734',
      date: new Date('2026-11-12'), description: 'MOTEL SUPPLIES', amount: -120,
      dedupeHash: makeDedupeKey({ date: '2026-11-12', amount: -120, description: 'MOTEL SUPPLIES', fitid: 'ptx-x' }),
      status: 'toreview', source: 'csv',
    });
    storedLinks.push({
      connectionId: 'conn-agha', providerAccountId: 'rbc-9734',
      providerTransactionId: 'ptx-y-not-in-page', pendingTransactionId: null,
      transactionId: 'stmt-fitid', overlapCandidate: true,
    });
    mockSyncPage.mockResolvedValueOnce({
      added: [{
        providerTransactionId: 'ptx-x', providerAccountId: 'rbc-9734',
        pendingTransactionId: null, date: '2026-11-12',
        description: 'MOTEL SUPPLIES', amount: -120, currency: 'CAD',
      }, makeItem(9, 'rbc-1243')],
      modified: [], removed: [], nextCursor: 'cursor-exact', hasMore: false,
    });

    const run = await syncConnection('conn-agha', 'manual');
    expect(run.deduped).toBe(1);
    expect(run.added).toBe(1);
    expect(storedCursor).toBe('cursor-exact');
    expect(storedLinks.filter((l) => l.transactionId === 'stmt-fitid')).toHaveLength(1);
  });

  test('P2002 regression: provider id already linked under another account dedupes; constraint target is safe', async () => {
    storedTxs.push({
      id: 'tx-other-acct', companyId: 'co-agha', financialAccountId: 'gl-1243',
      date: new Date('2026-11-15'), description: 'TRANSFER', amount: 500,
      dedupeHash: 'other-hash', status: 'toreview', source: 'feed',
    });
    storedLinks.push({
      connectionId: 'conn-agha', providerAccountId: 'rbc-1243',
      providerTransactionId: 'ptx-shared', pendingTransactionId: null,
      transactionId: 'tx-other-acct', overlapCandidate: false,
    });
    mockSyncPage.mockResolvedValueOnce({
      added: [{
        providerTransactionId: 'ptx-shared', providerAccountId: 'rbc-9734',
        pendingTransactionId: null, date: '2026-11-15',
        description: 'TRANSFER', amount: 500, currency: 'CAD',
      }],
      modified: [], removed: [], nextCursor: 'cursor-shared', hasMore: false,
    });

    const run = await syncConnection('conn-agha', 'manual');
    expect(run.deduped).toBe(1);
    expect(run.added).toBe(0);
    expect(storedTxs).toHaveLength(1);

    const classified = classifySyncError(Object.assign(new Error('Unique constraint failed on the fields: (`transactionId`)'), {
      code: 'P2002', meta: { target: ['transactionId'] },
    }));
    expect(classified.constraintTarget).toBe('transactionId');
    expect(classified.userMessage).toContain('DB_CONSTRAINT_ERROR:P2002:transactionId');
  });

  const invalidCursorError = () =>
    Object.assign(new Error('mutation during pagination'), {
      response: { status: 400, data: { error_code: 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' } },
    });

  test('INVALID_CURSOR on page 2 restarts pagination from run-start cursor, dedupes page 1, imports page 2', async () => {
    mockSyncPage.mockReset();
    mockSyncPage
      .mockResolvedValueOnce({
        added: [makeItem(1, 'rbc-9734'), makeItem(2, 'rbc-1243')],
        modified: [], removed: [], nextCursor: 'cursor-p1', hasMore: true,
      })
      .mockRejectedValueOnce(invalidCursorError())
      // Restart from run-start cursor (null): page 1 replays, must dedupe.
      .mockResolvedValueOnce({
        added: [makeItem(1, 'rbc-9734'), makeItem(2, 'rbc-1243')],
        modified: [], removed: [], nextCursor: 'cursor-p1b', hasMore: true,
      })
      .mockResolvedValueOnce({
        added: [makeItem(3, 'rbc-4526')],
        modified: [], removed: [], nextCursor: 'cursor-final', hasMore: false,
      });

    const run = await syncConnection('conn-agha', 'manual');
    expect(run.added).toBe(3);
    expect(run.deduped).toBe(2);
    expect(run.partial).toBe(false);
    expect(storedCursor).toBe('cursor-final');
    expect(storedTxs).toHaveLength(3);
    expect(storedSyncRuns[0]).toMatchObject({ status: 'success', addedCount: 3, dedupedCount: 2, error: null });
    expect(mockSyncPage).toHaveBeenNthCalledWith(3, expect.objectContaining({ cursor: null }));
    expect(mockSyncPage).toHaveBeenNthCalledWith(4, expect.objectContaining({ cursor: 'cursor-p1b' }));
  });

  test('INVALID_CURSOR on first fetch (stored mid-pagination cursor) restarts from null and dedupes committed rows', async () => {
    mockSyncPage.mockReset();
    // Agha live state: page 1 committed in an earlier run, stored cursor is
    // mid-pagination and now deterministically invalid.
    storedCursor = 'cursor-mid-pagination-invalid';
    storedTxs.push({
      id: 'tx-committed', companyId: 'co-agha', financialAccountId: 'gl-9734',
      date: new Date('2026-12-01'), description: 'VENDOR 1', amount: -11,
      dedupeHash: makeDedupeKey({ date: '2026-11-02', amount: -11, description: 'VENDOR 1', fitid: 'ptx-1' }),
      status: 'toreview', source: 'feed',
    });
    storedLinks.push({
      connectionId: 'conn-agha', providerAccountId: 'rbc-9734',
      providerTransactionId: 'ptx-1', pendingTransactionId: null,
      transactionId: 'tx-committed', overlapCandidate: false,
    });
    mockSyncPage
      .mockRejectedValueOnce(invalidCursorError())
      .mockResolvedValueOnce({
        added: [makeItem(1, 'rbc-9734'), makeItem(2, 'rbc-1243')],
        modified: [], removed: [], nextCursor: 'cursor-replay-p1', hasMore: true,
      })
      .mockResolvedValueOnce({
        added: [makeItem(3, 'rbc-4526')],
        modified: [], removed: [], nextCursor: 'cursor-final', hasMore: false,
      });

    const run = await syncConnection('conn-agha', 'manual');
    expect(run.added).toBe(2);
    expect(run.deduped).toBe(1);
    expect(storedCursor).toBe('cursor-final');
    expect(storedTxs).toHaveLength(3);
    expect(mockSyncPage).toHaveBeenNthCalledWith(1, expect.objectContaining({ cursor: 'cursor-mid-pagination-invalid' }));
    expect(mockSyncPage).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: null }));
  });

  test('repeated INVALID_CURSOR restarts are bounded and failure keeps committed pages/cursor', async () => {
    mockSyncPage.mockReset();
    mockSyncPage.mockRejectedValue(invalidCursorError());
    await expect(syncConnection('conn-agha', 'manual')).rejects.toThrow();
    // Initial fetch (null) + at most 2 restarts, never an infinite loop.
    // Cursor is already null, so no restart target exists: exactly 1 call.
    expect(mockSyncPage.mock.calls.length).toBeLessThanOrEqual(3);
    expect(storedSyncRuns[0]).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('PLAID_INVALID_CURSOR'),
    });
  });

  test('repeated INVALID_CURSOR mid-pagination stops after bounded restarts', async () => {
    mockSyncPage.mockReset();
    storedCursor = 'cursor-start';
    mockSyncPage
      .mockResolvedValueOnce({
        added: [makeItem(1, 'rbc-9734')],
        modified: [], removed: [], nextCursor: 'cursor-p1', hasMore: true,
      })
      .mockRejectedValue(invalidCursorError());
    await expect(syncConnection('conn-agha', 'manual')).rejects.toThrow();
    // page1 + invalid + restart(run-start) invalid + restart(null) invalid = 4
    expect(mockSyncPage).toHaveBeenCalledTimes(4);
    expect(mockSyncPage).toHaveBeenNthCalledWith(3, expect.objectContaining({ cursor: 'cursor-start' }));
    expect(mockSyncPage).toHaveBeenNthCalledWith(4, expect.objectContaining({ cursor: null }));
    // Committed page 1 kept; stored cursor is page-1 cursor (not cleared).
    expect(storedTxs).toHaveLength(1);
    expect(storedCursor).toBe('cursor-p1');
    expect(storedSyncRuns[0]).toMatchObject({ status: 'failed', addedCount: 1 });
  });

  test('restart livelock: >1,000 committed rows replay as pure-dedupe pages and still reach new history in one run', async () => {
    mockSyncPage.mockReset();
    storedCursor = 'cursor-mid-pagination-invalid';
    // 1,100 already-committed rows = 11 replay pages of 100. If dedupe
    // pages counted toward the 10-page budget, the run would stop before
    // ever reaching the new page (livelock on every retry).
    for (let i = 1; i <= 1100; i += 1) {
      storedTxs.push({
        id: `tx-seed-${i}`, companyId: 'co-agha', financialAccountId: 'gl-9734',
        date: new Date('2026-11-02'), description: `VENDOR ${i}`, amount: -(10 + i),
        dedupeHash: `seed-hash-${i}`, status: 'toreview', source: 'feed',
      });
      storedLinks.push({
        connectionId: 'conn-agha', providerAccountId: 'rbc-9734',
        providerTransactionId: `ptx-${i}`, pendingTransactionId: null,
        transactionId: `tx-seed-${i}`, overlapCandidate: false,
      });
    }
    mockSyncPage.mockRejectedValueOnce(invalidCursorError());
    for (let p = 0; p < 11; p += 1) {
      const added = Array.from({ length: 100 }, (_, k) => makeItem(p * 100 + k + 1, 'rbc-9734'));
      mockSyncPage.mockResolvedValueOnce({
        added, modified: [], removed: [], nextCursor: `cursor-replay-${p + 1}`, hasMore: true,
      });
    }
    mockSyncPage.mockResolvedValueOnce({
      added: [makeItem(5001, 'rbc-1243')], modified: [], removed: [],
      nextCursor: 'cursor-final', hasMore: false,
    });

    const run = await syncConnection('conn-agha', 'manual');
    expect(run.deduped).toBe(1100);
    expect(run.added).toBe(1);
    expect(run.partial).toBe(false);
    expect(storedCursor).toBe('cursor-final');
    expect(storedTxs).toHaveLength(1101);
    expect(mockSyncPage).toHaveBeenCalledTimes(13); // 1 invalid + 11 dedupe + 1 new, under 40-call cap
  });

  test('cross-run settled pending replay dedupes via persisted pendingTransactionId', async () => {
    mockSyncPage.mockReset();
    storedTxs.push({
      id: 'tx-pending2', companyId: 'co-agha', financialAccountId: 'gl-9734',
      date: new Date('2026-12-27'), description: 'PENDING PURCHASE', amount: -42,
      dedupeHash: makeDedupeKey({ date: '2026-12-27', amount: -42, description: 'PENDING PURCHASE', fitid: 'ptx-pending-2' }),
      status: 'toreview', source: 'feed',
    });
    storedLinks.push({
      connectionId: 'conn-agha', providerAccountId: 'rbc-9734',
      providerTransactionId: 'ptx-pending-2', pendingTransactionId: null,
      transactionId: 'tx-pending2', overlapCandidate: false,
    });
    // Run 1: settlement. Link must persist pendingTransactionId.
    mockSyncPage.mockResolvedValueOnce({
      added: [{
        providerTransactionId: 'ptx-settled-2', providerAccountId: 'rbc-9734',
        pendingTransactionId: 'ptx-pending-2', date: '2026-12-28',
        description: 'PENDING PURCHASE', amount: -42, currency: 'CAD',
      }],
      modified: [], removed: [], nextCursor: 'cursor-settled2', hasMore: false,
    });
    const run1 = await syncConnection('conn-agha', 'manual');
    expect(run1.settled).toBe(1);
    expect(storedLinks[0]).toMatchObject({
      providerTransactionId: 'ptx-settled-2',
      pendingTransactionId: 'ptx-pending-2',
    });

    // Run 2 (e.g. null-cursor restart): the PENDING row replays alone.
    // Its provider id no longer matches the link's providerTransactionId,
    // so only the persisted pendingTransactionId can dedupe it.
    mockSyncPage.mockResolvedValueOnce({
      added: [{
        providerTransactionId: 'ptx-pending-2', providerAccountId: 'rbc-9734',
        pendingTransactionId: null, date: '2026-12-27',
        description: 'PENDING PURCHASE', amount: -42, currency: 'CAD',
      }],
      modified: [], removed: [], nextCursor: 'cursor-replay-pending', hasMore: false,
    });
    const run2 = await syncConnection('conn-agha', 'manual');
    expect(run2.deduped).toBe(1);
    expect(run2.added).toBe(0);
    expect(storedTxs).toHaveLength(1);
    expect(storedLinks).toHaveLength(1);
  });

  test('TRANSACTIONS_SYNC_ITEM_LIMIT_EXCEEDED never resets cursor or restarts pagination', async () => {
    mockSyncPage.mockReset();
    storedCursor = 'cursor-durable';
    mockSyncPage.mockRejectedValue(
      Object.assign(new Error('item limit exceeded'), {
        response: { status: 400, data: { error_code: 'TRANSACTIONS_SYNC_ITEM_LIMIT_EXCEEDED' } },
      }),
    );
    await expect(syncConnection('conn-agha', 'manual')).rejects.toThrow();
    expect(mockSyncPage).toHaveBeenCalledTimes(1); // no restart, no null replay
    expect(mockSyncPage).toHaveBeenNthCalledWith(1, expect.objectContaining({ cursor: 'cursor-durable' }));
    expect(storedCursor).toBe('cursor-durable');
    expect(storedSyncRuns[0]).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('PLAID_API_ERROR'),
    });
    expect(classifySyncError({
      response: { status: 400, data: { error_code: 'TRANSACTIONS_SYNC_ITEM_LIMIT_EXCEEDED' } },
    }).code).toBe('PLAID_API_ERROR');
  });

  test('P2002 constraint target allowlist drops non-identifier parts', () => {
    const classified = classifySyncError(Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
      meta: { target: ['transactionId', 'x; DROP TABLE', 'a'.repeat(65), 'providerAccountId'] },
    }));
    expect(classified.constraintTarget).toBe('transactionId+providerAccountId');
    expect(classified.userMessage).not.toContain('DROP');
  });
});
