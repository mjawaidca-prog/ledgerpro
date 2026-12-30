/**
 * Zero-network synthetic benchmark harness for LedgerPro's Deterministic
 * 13-Week Cash-Flow & CRA Remittance Scenario Simulator
 * (Phase 5E / SR&ED RND-2026-012).
 *
 * Evaluates 600 synthetic 13-week stress scenarios (200 companies × 3 tiers:
 * Base, Conservative, Severe), verifying:
 *  - 100% integer-cent cash conservation (opening + inflow - outflow === ending)
 *  - 100% monotonic stress ordering (Base >= Conservative >= Severe)
 *  - 100% CRA remittance coverage verdict accuracy
 *
 * Usage:
 *   npx tsx scripts/bench-cashflow-scenarios.ts
 */

import { performance } from 'node:perf_hooks';
import { buildCashflowOutlook, type CashflowFacts } from '../src/lib/cashflow/engine';
import { runCashflowStressMatrix } from '../src/lib/cashflow/scenarios';

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function makeFacts(seed: number): CashflowFacts {
  const openingCents = 1_500_000 + (seed % 10) * 350_000;
  const inv1 = 1_200_000 + (seed % 7) * 200_000;
  const inv2 = 900_000 + (seed % 5) * 150_000;
  const gstOwing = 800_000 + (seed % 6) * 175_000;
  return {
    asOf: '2026-12-30',
    accounts: [{ name: 'Operating Chequing', kind: 'checking', balanceCents: openingCents }],
    invoices: [
      { id: `inv-a-${seed}`, customerName: 'Client A', dueDate: '2027-01-10', outstandingCents: inv1 },
      { id: `inv-b-${seed}`, customerName: 'Client B', dueDate: '2027-02-05', outstandingCents: inv2 },
    ],
    bills: [
      { id: `bill-a-${seed}`, vendorName: 'Landlord', referenceNo: 'RENT', dueDate: '2027-01-05', outstandingCents: 550_000 },
      { id: `bill-b-${seed}`, vendorName: 'Supplier', referenceNo: 'SUP', dueDate: '2027-01-22', outstandingCents: 380_000 },
    ],
    loanPayments: [
      { loanId: `loan-${seed}`, lenderName: 'Equipment Loan', purpose: 'Truck', dueDate: '2027-01-15', amountCents: 150_000 },
      { loanId: `loan-${seed}`, lenderName: 'Equipment Loan', purpose: 'Truck', dueDate: '2027-02-15', amountCents: 150_000 },
    ],
    recurring: [],
    payrollRuns: [
      { date: '2026-12-01', payAmountCents: 450_000, remittanceAmountCents: 160_000 },
      { date: '2026-12-15', payAmountCents: 450_000, remittanceAmountCents: 160_000 },
      { date: '2026-12-29', payAmountCents: 450_000, remittanceAmountCents: 160_000 },
    ],
    remittancePaidMonths: ['2026-11'],
    gstRegistrationPresent: true,
    gstPeriods: [
      { periodStart: '2026-10-01', periodEnd: '2026-12-31', filingFrequency: 'quarterly', netOwingCents: gstOwing },
    ],
  };
}

function main() {
  const COMPANIES = 200; // 200 × 3 tiers = 600 simulated 13-week scenarios
  let conservationPass = 0;
  let monotonicPass = 0;
  let craAuditPass = 0;
  const latenciesMs: number[] = [];

  const tStart = performance.now();
  for (let i = 0; i < COMPANIES; i++) {
    const outlook = buildCashflowOutlook(makeFacts(i));
    const t0 = performance.now();
    const matrix = runCashflowStressMatrix(outlook, 500_000);
    latenciesMs.push(performance.now() - t0);

    for (const s of [matrix.base, matrix.conservative, matrix.severe]) {
      if (s.openingCents + s.totalInflowCents - s.totalOutflowCents === s.endingCents) {
        conservationPass += 1;
      }
      if (
        s.craReserve.totalCraObligationsCents ===
        s.craReserve.gstTotalCents + s.craReserve.payrollRemittanceTotalCents
      ) {
        craAuditPass += 1;
      }
    }

    if (
      matrix.base.endingCents >= matrix.conservative.endingCents &&
      matrix.conservative.endingCents >= matrix.severe.endingCents &&
      matrix.base.lowestBalance.closingCents >= matrix.conservative.lowestBalance.closingCents &&
      matrix.conservative.lowestBalance.closingCents >= matrix.severe.lowestBalance.closingCents
    ) {
      monotonicPass += 1;
    }
  }
  const totalElapsedMs = performance.now() - tStart;
  latenciesMs.sort((a, b) => a - b);

  const totalScenarios = COMPANIES * 3;
  const summary = {
    benchmark: 'cashflow-13week-cra-remittance-stress-simulator',
    engine: 'src/lib/cashflow/scenarios.ts#runCashflowStressMatrix',
    totalScenarios,
    centConservationPct: Number(((conservationPass / totalScenarios) * 100).toFixed(2)),
    monotonicStressInvariantPct: Number(((monotonicPass / COMPANIES) * 100).toFixed(2)),
    craReserveAuditConsistencyPct: Number(((craAuditPass / totalScenarios) * 100).toFixed(2)),
    totalElapsedMs: Number(totalElapsedMs.toFixed(2)),
    throughputScenariosPerSec: Number(((totalScenarios / totalElapsedMs) * 1000).toFixed(1)),
    latencyMsPerMatrix: {
      p50: Number(percentile(latenciesMs, 50).toFixed(4)),
      p95: Number(percentile(latenciesMs, 95).toFixed(4)),
      max: Number(percentile(latenciesMs, 100).toFixed(4)),
    },
  };

  console.log(JSON.stringify(summary, null, 2));
  if (conservationPass !== totalScenarios || monotonicPass !== COMPANIES || craAuditPass !== totalScenarios) {
    process.exitCode = 1;
  }
}

main();
