import { evaluateHealth, type HealthFacts } from '@/lib/health/engine';
import {
  detectDescriptorProvince,
  evaluateCanadianTaxRadar,
  isMealsAndEntertainmentAccount,
  type HealthTaxLineFact,
} from '@/lib/health/canadian-tax-radar';
import {
  computeModifiedZScore,
  detectRobustPayeeOutliers,
  hasRecurringPeakCadence,
} from '@/lib/health/seasonal-outlier';

function baseFacts(): HealthFacts {
  return {
    asOf: '2026-09-30',
    payments: [],
    journalLines: [],
    accounts: [],
    suspense: [],
    uncategorized: [],
    bankAccounts: [],
    loans: [],
    gst: { registrationPresent: false, unfiledPeriods: [] },
  };
}

function taxLine(overrides: Partial<HealthTaxLineFact> = {}): HealthTaxLineFact {
  return {
    id: 'tx-1:0',
    sourceKind: 'bank_split',
    date: '2026-06-15',
    description: 'RESTAURANT CLIENT DINNER',
    direction: 'purchase',
    amountCents: 42_000, // $420.00
    categoryCode: '6510',
    categoryName: 'Meals & Entertainment',
    gifiCode: '8523',
    taxProvince: 'AB',
    taxCode: 'Tax — AB',
    taxRatePct: null,
    taxInclusive: true,
    taxRecoverable: true,
    taxRecoveryPercent: null,
    ...overrides,
  };
}

describe('RND-2026-006: Canadian Tax Compliance Radar', () => {
  test('flags Meals & Entertainment claiming 100% ITC and computes exact 50% CRA overclaim', () => {
    // $420.00 inclusive in AB (5% GST): tax = $20.00; 100% claimed vs 50% allowed = $10.00 overclaim
    const findings = evaluateCanadianTaxRadar([taxLine()], 'AB');
    expect(findings).toHaveLength(1);
    expect(findings[0].ruleId).toBe('meals_itc_overclaim');
    expect(findings[0].severity).toBe('attention');
    expect(findings[0].impactCents).toBe(1000);
    expect(findings[0].figures).toContainEqual({ label: 'Overclaim', value: '$10.00' });
  });

  test('does NOT flag Meals & Entertainment properly capped at 50% ITC recovery', () => {
    const findings = evaluateCanadianTaxRadar(
      [taxLine({ taxRecoveryPercent: 50 })],
      'AB',
    );
    expect(findings).toHaveLength(0);
  });

  test('flags non-recoverable BC PST claimed as federal ITC', () => {
    const findings = evaluateCanadianTaxRadar(
      [
        taxLine({
          id: 'tx-pst:0',
          description: 'STAPLES VANCOUVER BC',
          categoryCode: '6100',
          categoryName: 'Office Supplies',
          gifiCode: '8810',
          taxProvince: 'BC',
          taxCode: 'BC GST+PST',
          taxRatePct: 12,
          taxInclusive: false,
          taxRecoverable: true,
          amountCents: 100_000, // $1,000 -> $70 improper PST ITC
        }),
      ],
      'BC',
    );
    expect(findings.some((f) => f.ruleId === 'pst_claimed_recoverable')).toBe(true);
    const pstFlag = findings.find((f) => f.ruleId === 'pst_claimed_recoverable')!;
    expect(pstFlag.impactCents).toBe(7000);
  });

  test('does NOT flag simple-path BC split ("Tax — BC") which separates PST automatically', () => {
    const findings = evaluateCanadianTaxRadar(
      [
        taxLine({
          id: 'tx-bc-ok:0',
          description: 'STAPLES VANCOUVER BC',
          categoryCode: '6100',
          categoryName: 'Office Supplies',
          gifiCode: '8810',
          taxProvince: 'BC',
          taxCode: 'Tax — BC',
          taxRatePct: null,
          taxInclusive: true,
          taxRecoverable: true,
          amountCents: 112_000,
        }),
      ],
      'BC',
    );
    expect(findings).toHaveLength(0);
  });

  test('flags inter-provincial place-of-supply conflict (Toronto ON purchase stamped AB)', () => {
    expect(detectDescriptorProvince('FAIRMONT ROYAL YORK TORONTO ON')).toBe('ON');
    const findings = evaluateCanadianTaxRadar(
      [
        taxLine({
          id: 'tx-pos:0',
          description: 'FAIRMONT ROYAL YORK TORONTO ON',
          categoryCode: '6500',
          categoryName: 'Travel',
          gifiCode: '9200',
          taxProvince: 'AB',
          taxCode: 'Tax — AB',
          amountCents: 100_000,
        }),
      ],
      'AB',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].ruleId).toBe('tax_province_mismatch');
    expect(findings[0].severity).toBe('look');
    expect(findings[0].detail).toContain('ON');
    expect(findings[0].detail).toContain('AB');
  });

  test('flags statutory tax-rate mismatch respecting Nova Scotia effective-date HST change (14% after 2025-04-01)', () => {
    const findings = evaluateCanadianTaxRadar(
      [
        taxLine({
          id: 'inv-ns-old:0',
          sourceKind: 'invoice',
          direction: 'sale',
          date: '2026-06-15',
          description: 'INV-401 Halifax Client',
          categoryCode: '4000',
          categoryName: 'Consulting Revenue',
          gifiCode: '8000',
          taxProvince: 'NS',
          taxCode: 'HST',
          taxRatePct: 15, // stale pre-Apr-2025 rate!
          taxInclusive: false,
          taxRecoverable: false,
          amountCents: 200_000,
        }),
      ],
      'NS',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].ruleId).toBe('tax_province_mismatch');
    expect(findings[0].title).toContain('14%');
  });

  test('evaluateHealth integrates canadian_tax_compliance check cleanly', () => {
    const facts = baseFacts();
    facts.taxAudit = {
      companyProvince: 'ON',
      lines: [taxLine({ taxProvince: 'ON', taxCode: 'Tax — ON', amountCents: 113_000 })],
    };
    const report = evaluateHealth(facts);
    const check = report.checks.find((c) => c.id === 'canadian_tax_compliance')!;
    expect(check.status).toBe('attention');
    expect(check.flags).toHaveLength(1);
    expect(check.flags[0].ruleId).toBe('meals_itc_overclaim');
    expect(isMealsAndEntertainmentAccount('8523', 'General')).toBe(true);
  });
});

describe('RND-2026-006: Seasonal-Aware Robust MAD Outlier Detection', () => {
  test('suppresses recurring winter utility peaks (zero seasonal alert fatigue)', () => {
    const utilityPayments = [
      { id: 'u1', date: '2026-01-15', payee: 'ENMAX Energy', description: 'Gas & power', amountCents: 92_000, accountName: 'RBC' },
      { id: 'u2', date: '2026-02-15', payee: 'ENMAX Energy', description: 'Gas & power', amountCents: 88_000, accountName: 'RBC' },
      { id: 'u3', date: '2026-04-15', payee: 'ENMAX Energy', description: 'Gas & power', amountCents: 22_000, accountName: 'RBC' },
      { id: 'u4', date: '2026-05-15', payee: 'ENMAX Energy', description: 'Gas & power', amountCents: 20_000, accountName: 'RBC' },
      { id: 'u5', date: '2026-06-15', payee: 'ENMAX Energy', description: 'Gas & power', amountCents: 21_000, accountName: 'RBC' },
      { id: 'u6', date: '2026-07-15', payee: 'ENMAX Energy', description: 'Gas & power', amountCents: 20_000, accountName: 'RBC' },
      { id: 'u7', date: '2026-08-15', payee: 'ENMAX Energy', description: 'Gas & power', amountCents: 19_500, accountName: 'RBC' },
      { id: 'u8', date: '2026-12-15', payee: 'ENMAX Energy', description: 'Gas & power', amountCents: 95_000, accountName: 'RBC' },
    ];
    expect(hasRecurringPeakCadence(utilityPayments[0], utilityPayments)).toBe(true);
    expect(detectRobustPayeeOutliers(utilityPayments)).toHaveLength(0);
  });

  test('suppresses normal upper-tail invoice on naturally high-dispersion supplier but catches true shock', () => {
    const variableSupplier = [
      { id: 'v1', date: '2026-01-10', payee: 'Apex Parts', description: 'Parts', amountCents: 15_000, accountName: 'RBC' },
      { id: 'v2', date: '2026-02-10', payee: 'Apex Parts', description: 'Parts', amountCents: 20_000, accountName: 'RBC' },
      { id: 'v3', date: '2026-03-10', payee: 'Apex Parts', description: 'Parts', amountCents: 30_000, accountName: 'RBC' },
      { id: 'v4', date: '2026-04-10', payee: 'Apex Parts', description: 'Parts', amountCents: 45_000, accountName: 'RBC' },
      { id: 'v5', date: '2026-05-10', payee: 'Apex Parts', description: 'Parts', amountCents: 60_000, accountName: 'RBC' },
      { id: 'v6', date: '2026-06-10', payee: 'Apex Parts', description: 'Parts', amountCents: 80_000, accountName: 'RBC' },
      // $1400 is 3.1x median ($450) but MAD is $250 → Modified Z = 2.56 < 3.5 → natural variance
      { id: 'v7', date: '2026-07-10', payee: 'Apex Parts', description: 'Parts', amountCents: 140_000, accountName: 'RBC' },
    ];
    expect(computeModifiedZScore(140_000, 45_000, 25_000)!).toBeLessThan(3.5);
    expect(detectRobustPayeeOutliers(variableSupplier)).toHaveLength(0);

    // True shock: $450,000 ($4,500, 10x median, Modified Z = 10.9) MUST flag
    const withShock = [
      ...variableSupplier,
      { id: 'v8', date: '2026-08-10', payee: 'Apex Parts', description: 'Parts', amountCents: 450_000, accountName: 'RBC' },
    ];
    const hits = detectRobustPayeeOutliers(withShock);
    expect(hits).toHaveLength(1);
    expect(hits[0].payment.id).toBe('v8');
  });
});
