/**
 * Phase 5E regression tests (RND-2026-012):
 *   1. Deterministic 13-week cash-flow scenario simulation (exact integer-cent
 *      conservation: opening + totalInflow - totalOutflow === ending).
 *   2. AR collection delay & haircut stress testing (exposing CRA GST/HST +
 *      payroll shortfall when customers pay 14–30 days late).
 *   3. Planned one-time purchase / T2 tax reserve shock & safety buffer breach.
 *   4. Canonical 3-tier Stress Matrix monotonic invariant:
 *      Base ending/trough >= Conservative >= Severe.
 */

import { buildCashflowOutlook, type CashflowFacts } from '@/lib/cashflow/engine';
import {
  runCashflowStressMatrix,
  simulateCashflowScenario,
} from '@/lib/cashflow/scenarios';

function buildSampleFacts(): CashflowFacts {
  return {
    asOf: '2026-12-30',
    accounts: [{ name: 'RBC Current 9734', kind: 'checking', balanceCents: 2_500_000 }], // $25,000
    invoices: [
      { id: 'inv-1', customerName: 'Acme Corp', dueDate: '2027-01-10', outstandingCents: 1_800_000 }, // $18,000
      { id: 'inv-2', customerName: 'Vertex Ltd', dueDate: '2027-02-05', outstandingCents: 1_200_000 }, // $12,000
    ],
    bills: [
      { id: 'bill-1', vendorName: 'Warehouse Rent', referenceNo: 'RENT-JAN', dueDate: '2027-01-05', outstandingCents: 600_000 }, // $6,000
      { id: 'bill-2', vendorName: 'Fuel Fleet', referenceNo: 'FUEL-01', dueDate: '2027-01-20', outstandingCents: 400_000 }, // $4,000
    ],
    loanPayments: [
      { loanId: 'loan-1', lenderName: 'Jackson Loan 7001', purpose: 'Truck', dueDate: '2027-01-15', amountCents: 148_250 },
      { loanId: 'loan-1', lenderName: 'Jackson Loan 7001', purpose: 'Truck', dueDate: '2027-02-15', amountCents: 148_250 },
    ],
    recurring: [],
    payrollRuns: [
      { date: '2026-12-01', payAmountCents: 500_000, remittanceAmountCents: 180_000 },
      { date: '2026-12-15', payAmountCents: 500_000, remittanceAmountCents: 180_000 },
      { date: '2026-12-29', payAmountCents: 500_000, remittanceAmountCents: 180_000 },
    ],
    remittancePaidMonths: ['2026-11'],
    gstRegistrationPresent: true,
    gstPeriods: [
      {
        periodStart: '2026-10-01',
        periodEnd: '2026-12-31',
        filingFrequency: 'quarterly',
        netOwingCents: 1_400_000, // $14,000 GST due Jan 31, 2027
      },
    ],
  };
}

describe('Phase 5E — Deterministic 13-Week Cash-Flow & CRA Remittance Simulator (RND-2026-012)', () => {
  test('preserves exact integer-cent cash conservation and audits CRA GST/HST + payroll remittances', () => {
    const outlook = buildCashflowOutlook(buildSampleFacts());
    const base = simulateCashflowScenario(outlook, {
      name: 'Base Case',
      safetyFloorCents: 500_000,
    });

    expect(base.openingCents + base.totalInflowCents - base.totalOutflowCents).toBe(base.endingCents);
    expect(base.craReserve.gstTotalCents).toBe(1_400_000);
    expect(base.craReserve.payrollRemittanceTotalCents).toBeGreaterThan(0);
    expect(base.craReserve.totalCraObligationsCents).toBe(
      base.craReserve.gstTotalCents + base.craReserve.payrollRemittanceTotalCents,
    );
    expect(base.craReserve.events.length).toBeGreaterThanOrEqual(2);
  });

  test('detects CRA remittance shortfall under AR collection delay + haircut and planned CapEx shock', () => {
    const outlook = buildCashflowOutlook(buildSampleFacts());
    const stressed = simulateCashflowScenario(outlook, {
      name: 'Severe Stress + Equipment Purchase',
      arSlipDays: 30,
      arCollectionPct: 70,
      safetyFloorCents: 500_000,
      extraOutflowCents: 1_500_000, // $15,000 planned purchase in Week 2
      extraOutflowDate: '2027-01-08',
      extraOutflowLabel: 'Equipment down payment',
    });

    expect(stressed.openingCents + stressed.totalInflowCents - stressed.totalOutflowCents).toBe(stressed.endingCents);
    expect(stressed.verdict).toBe('shortfall');
    expect(stressed.firstNegative).not.toBeNull();
    expect(stressed.cashNeededForFloorCents).toBeGreaterThan(500_000);
  });

  test('3-tier stress matrix satisfies monotonic liquidity invariant (Base >= Conservative >= Severe)', () => {
    const outlook = buildCashflowOutlook(buildSampleFacts());
    const matrix = runCashflowStressMatrix(outlook, 500_000);

    expect(matrix.base.endingCents).toBeGreaterThanOrEqual(matrix.conservative.endingCents);
    expect(matrix.conservative.endingCents).toBeGreaterThanOrEqual(matrix.severe.endingCents);
    expect(matrix.base.lowestBalance.closingCents).toBeGreaterThanOrEqual(matrix.conservative.lowestBalance.closingCents);
    expect(matrix.conservative.lowestBalance.closingCents).toBeGreaterThanOrEqual(matrix.severe.lowestBalance.closingCents);
  });
});
