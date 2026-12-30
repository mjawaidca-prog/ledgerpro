/**
 * CRA T2 GIFI Summary Aggregator (Phase 5C — Nexvar Tax & MCP Integration).
 *
 * Groups a company's active Chart of Accounts balances by CRA GIFI code as of
 * a reporting date, separating mapped GIFI totals from accounts still needing
 * a GIFI code so external tax software (Nexvar Tax, TaxCycle, Profile) can
 * ingest a balanced, audit-ready trial balance.
 */

import { db } from '@/lib/db';
import { getGLActivity, toDebitCredit, endOfDay, type AccountActivity } from '@/lib/reporting';
import { moneyNumber } from '@/lib/api/serialize';
import type { GLType } from '@prisma/client';

export interface GifiAccountEntry {
  code: string;
  name: string;
  type: string;
  debit: string;
  credit: string;
}

export interface GifiBucketRow {
  gifiCode: string;
  accountCount: number;
  debit: string;
  credit: string;
  netBalance: string;
  accounts: GifiAccountEntry[];
}

export interface GifiSummaryReport {
  asOf: string;
  totalDebit: string;
  totalCredit: string;
  isBalanced: boolean;
  mappedBucketCount: number;
  unmappedAccountCount: number;
  buckets: GifiBucketRow[];
  unmappedAccounts: GifiAccountEntry[];
}

export function aggregateGifiRows(
  asOfYmd: string,
  accounts: { code: string; name: string; type: string; gifiCode: string | null }[],
  activity: Record<string, AccountActivity>,
): GifiSummaryReport {
  const bucketsMap = new Map<
    string,
    { debit: number; credit: number; accounts: GifiAccountEntry[] }
  >();
  const unmappedAccounts: GifiAccountEntry[] = [];
  let totalDebit = 0;
  let totalCredit = 0;

  for (const acct of accounts) {
    const { debit, credit } = toDebitCredit(acct.type as GLType, activity[acct.code]);
    totalDebit += debit;
    totalCredit += credit;
    const entry: GifiAccountEntry = {
      code: acct.code,
      name: acct.name,
      type: acct.type,
      debit: moneyNumber(debit).toFixed(2),
      credit: moneyNumber(credit).toFixed(2),
    };

    const gifi = acct.gifiCode?.trim();
    if (!gifi) {
      if (debit > 0 || credit > 0) unmappedAccounts.push(entry);
      continue;
    }

    let bucket = bucketsMap.get(gifi);
    if (!bucket) {
      bucket = { debit: 0, credit: 0, accounts: [] };
      bucketsMap.set(gifi, bucket);
    }
    bucket.debit += debit;
    bucket.credit += credit;
    bucket.accounts.push(entry);
  }

  const buckets: GifiBucketRow[] = [...bucketsMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([gifiCode, b]) => ({
      gifiCode,
      accountCount: b.accounts.length,
      debit: moneyNumber(b.debit).toFixed(2),
      credit: moneyNumber(b.credit).toFixed(2),
      netBalance: moneyNumber(b.debit - b.credit).toFixed(2),
      accounts: b.accounts,
    }));

  const td = moneyNumber(totalDebit);
  const tc = moneyNumber(totalCredit);

  return {
    asOf: asOfYmd,
    totalDebit: td.toFixed(2),
    totalCredit: tc.toFixed(2),
    isBalanced: Math.abs(td - tc) < 0.005,
    mappedBucketCount: buckets.length,
    unmappedAccountCount: unmappedAccounts.length,
    buckets,
    unmappedAccounts,
  };
}

export async function buildGifiSummary(companyId: string, asOf: Date): Promise<GifiSummaryReport> {
  const [accounts, activity] = await Promise.all([
    db.chartOfAccount.findMany({
      where: { companyId, active: true },
      orderBy: { code: 'asc' },
      select: { code: true, name: true, type: true, gifiCode: true },
    }),
    getGLActivity(companyId, { to: endOfDay(asOf) }),
  ]);

  return aggregateGifiRows(asOf.toISOString().slice(0, 10), accounts, activity);
}
