/**
 * Phase 5D regression tests (RND-2026-011):
 *   1. Canadian CRA GST/HST statutory filing deadlines (monthly, quarterly, annual)
 *      & T2 6-month corporate return deadline calculations.
 *   2. Deterministic CPA multi-client readiness scoring & priority ranking
 *      (critical overdue / imminent CRA deadline clients always outrank clean clients).
 *   3. SHA-256 sealed CRA Audit-Ready Year-End Binder (`composeCraAuditBinder`,
 *      `verifyCraBinderSeal`, tamper detection, and Markdown CRA Cover Memo).
 */

import {
  computeNextCraGstDeadline,
  computeT2FilingDueDate,
  rankClientPortfolio,
  type ClientPortfolioInput,
} from '@/lib/accountant/practice-control';
import {
  composeCraAuditBinder,
  formatCraBinderMarkdown,
  verifyCraBinderSeal,
} from '@/lib/year-end/audit-binder';

describe('Phase 5D — CRA Statutory Filing Deadlines & CPA Multi-Client Control Center', () => {
  test('computes exact CRA GST/HST due dates for quarterly, monthly, and annual filers', () => {
    // Quarterly filer whose Q2 (Jun 30) was last filed -> Q3 ends Sep 30 -> due Oct 31 (overdue on Dec 30)
    const q = computeNextCraGstDeadline({
      asOfYmd: '2026-12-30',
      frequency: 'quarterly',
      lastFiledPeriodEnd: '2026-06-30',
    });
    expect(q.periodEnd).toBe('2026-09-30');
    expect(q.dueDate).toBe('2026-10-31');
    expect(q.status).toBe('overdue');
    expect(q.daysUntilDue).toBe(-60);

    // Annual corporate filer with Sep 30 FYE -> due Dec 31 (1 day left on Dec 30!)
    const ann = computeNextCraGstDeadline({
      asOfYmd: '2026-12-30',
      frequency: 'annual',
      lastFiledPeriodEnd: null,
      fiscalYearEnd: '2026-09-30',
    });
    expect(ann.dueDate).toBe('2026-12-31');
    expect(ann.status).toBe('due_soon');
    expect(ann.daysUntilDue).toBe(1);

    // T2 corporate return due 6 months after Sep 30 FYE -> Mar 31, 2027
    expect(computeT2FilingDueDate('2026-09-30')).toBe('2027-03-31');
  });

  test('ranks multi-client CPA portfolio deterministically by urgency, CRA deadline, and readiness score', () => {
    const clients: ClientPortfolioInput[] = [
      {
        companyId: 'co-clean',
        companyName: 'Maple Tech Inc.',
        province: 'ON',
        role: 'accountant',
        planName: 'Pro',
        subscriptionStatus: 'active',
        memberCount: 3,
        lastActivity: '2026-12-29T12:00:00Z',
        fiscalYearEnd: '2026-12-31',
        gstFilingFrequency: 'quarterly',
        lastFiledGstPeriodEnd: '2026-09-30', // Q4 due Jan 31, 2027 (32d away)
        booksHealthNeedsAttention: 0,
        booksHealthWorthALook: 0,
        booksHealthHealthy: 11,
        craTaxComplianceFlags: 0,
        unreconciledCount: 0,
        overdueInvoices: 0,
      },
      {
        companyId: 'co-imminent',
        companyName: 'Agha Brothers Ltd.',
        province: 'AB',
        role: 'accountant',
        planName: 'Pro',
        subscriptionStatus: 'active',
        memberCount: 2,
        lastActivity: '2026-12-30T12:00:00Z',
        fiscalYearEnd: '2026-09-30',
        gstFilingFrequency: 'annual',
        lastFiledGstPeriodEnd: null, // Due Dec 31, 2026 (1d left!)
        booksHealthNeedsAttention: 2,
        booksHealthWorthALook: 1,
        booksHealthHealthy: 9,
        craTaxComplianceFlags: 1,
        unreconciledCount: 100,
        overdueInvoices: 0,
      },
      {
        companyId: 'co-overdue',
        companyName: 'Northern Haulage Corp.',
        province: 'BC',
        role: 'accountant',
        planName: 'Enterprise',
        subscriptionStatus: 'active',
        memberCount: 4,
        lastActivity: '2026-12-15T12:00:00Z',
        fiscalYearEnd: '2026-12-31',
        gstFilingFrequency: 'monthly',
        lastFiledGstPeriodEnd: '2026-09-30', // Oct due Nov 30 -> 30d overdue!
        booksHealthNeedsAttention: 3,
        booksHealthWorthALook: 0,
        booksHealthHealthy: 8,
        craTaxComplianceFlags: 2,
        unreconciledCount: 25,
        overdueInvoices: 4,
      },
    ];

    const overview = rankClientPortfolio(clients, '2026-12-30');
    expect(overview.totals.clientCount).toBe(3);
    expect(overview.totals.criticalCount).toBe(2);
    expect(overview.totals.onTrackCount).toBe(1);
    expect(overview.clients.map((c) => c.companyId)).toEqual([
      'co-overdue', // overdue GST (-30d) first
      'co-imminent', // due tomorrow (+1d) second
      'co-clean', // clean & upcoming third
    ]);
    expect(overview.clients[2].readinessScore).toBe(100);
    expect(overview.clients[0].readinessScore).toBeLessThan(overview.clients[2].readinessScore);
  });
});

describe('Phase 5D — SHA-256 Sealed CRA Audit-Ready Year-End Binder (RND-2026-011)', () => {
  test('composes tamper-evident SHA-256 sealed binder and Markdown CRA Audit Cover Memo', () => {
    const fakeYearEnd = {
      companyName: 'Northwind Trading Ltd.',
      fiscalYear: { start: '2026-01-01', end: '2026-12-31', label: 'FY 2026' },
      coverSheet: {
        checks: [],
        summary: { pass: 8, warn: 1, block: 0, notChecked: 1, overall: 'warn' as const },
      },
      result: {
        payload: {
          schema: 'year-end-package/1',
          hash: 'sha256:abcdef0123456789',
        },
      },
    } as any;

    const fakeHealth = {
      companyName: 'Northwind Trading Ltd.',
      report: {
        asOf: '2026-12-31',
        checks: [
          { id: 'canadian_tax_compliance', label: 'Canadian tax & ITC compliance', status: 'healthy', healthyDetail: 'OK', flags: [] },
        ],
        summary: { attention: 0, look: 1, healthyChecks: 10, totalChecks: 11, overall: 'look' },
      },
      dismissed: [
        {
          flag: { fingerprint: 'fp-meal-1234567890', checkId: 'canadian_tax_compliance' },
          reason: 'Confirmed 50% meals ITC recapture posted manually',
          dismissedAt: '2026-12-29T10:00:00Z',
        },
      ],
    } as any;

    const binder = composeCraAuditBinder(fakeYearEnd, fakeHealth, '2026-12-30T18:00:00Z');
    expect(binder.schema).toBe('cra-audit-binder/1');
    expect(binder.binderSealSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyCraBinderSeal(binder)).toBe(true);

    // Tampering with even one dismissal fingerprint or packageHash breaks the SHA-256 seal
    const tampered = { ...binder, packageHash: 'sha256:tampered' };
    expect(verifyCraBinderSeal(tampered)).toBe(false);

    const memo = formatCraBinderMarkdown(binder);
    expect(memo).toContain('# CRA Audit-Ready Year-End Binder — Northwind Trading Ltd.');
    expect(memo).toContain(binder.binderSealSha256);
    expect(memo).toContain('Confirmed 50% meals ITC recapture posted manually');
  });
});
