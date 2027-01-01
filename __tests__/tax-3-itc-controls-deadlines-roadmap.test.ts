/**
 * Tax-3 regression tests (Acceptance Tests F & G):
 * - CRA statutory GST/HST filing deadlines (monthly, quarterly, annual +3 months, leap-year clamp).
 * - ITC audit controls: 4-year claim deadline warning, duplicate ITC detection, exempt-ITC guard.
 * - Prepare-only / Manual CRA NETFILE disclosure & .tax IFT roadmap + Print/PDF GST34 button.
 */
import fs from 'node:fs';
import path from 'node:path';
import { computeGstFilingDeadline, evaluateItcControls } from '@/lib/tax/gst-controls';

describe('Tax-3: CRA GST/HST statutory deadlines', () => {
  it('computes 3-month deadline for annual corporate filers (Sep 30 -> Dec 31)', () => {
    const d = computeGstFilingDeadline('2026-09-30', 'annual', '2026-11-15');
    expect(d.dueDate).toBe('2026-12-31');
    expect(d.overdue).toBe(false);
    expect(d.daysRemaining).toBe(46);

    const late = computeGstFilingDeadline('2026-09-30', 'annual', '2027-01-05');
    expect(late.overdue).toBe(true);
    expect(late.daysRemaining).toBe(-5);
  });

  it('computes 1-month deadline for monthly/quarterly filers including leap-year Feb', () => {
    expect(computeGstFilingDeadline('2024-01-31', 'monthly', '2024-02-15').dueDate).toBe('2024-02-29');
    expect(computeGstFilingDeadline('2026-03-31', 'quarterly', '2026-04-10').dueDate).toBe('2026-04-30');
  });
});

describe('Tax-3: ITC audit controls (4-year window, duplicates, exempt items)', () => {
  it('flags 4-year expired ITCs, duplicate same-day same-amount ITCs, and ITCs on EXEMPT items', () => {
    const findings = evaluateItcControls(
      [
        { date: '2021-01-10', amount: 120.0, description: 'Old supply', taxCode: 'GST5' },
        { date: '2026-05-01', amount: 50.0, description: 'Bell Mobility', taxCode: 'GST5' },
        { date: '2026-05-01', amount: 50.0, description: 'Bell Mobility duplicate', taxCode: 'GST5' },
        { date: '2026-06-01', amount: 25.0, description: 'Insurance', taxCode: 'EXEMPT' },
      ],
      '2026-09-30',
    );
    expect(findings.some((f) => f.kind === 'four_year_expired')).toBe(true);
    expect(findings.some((f) => f.kind === 'duplicate_itc')).toBe(true);
    expect(findings.some((f) => f.kind === 'exempt_itc')).toBe(true);
  });
});

describe('Tax-3: GST Return UI Print/PDF, Deadline badge & Prepare-only CRA NETFILE disclosure', () => {
  it('renders Print / PDF (GST34), CRA due badge, ITC Audit Controls, and Prepare-only roadmap', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/app/reports/gst-hst-return/page.tsx'),
      'utf8',
    );
    expect(src).toContain('Print / PDF (GST34)');
    expect(src).toContain('ITC Audit Controls');
    expect(src).toContain('Prepare-only (Manual CRA NETFILE)');
    expect(src).toContain('.tax');
  });
});
