import { NextRequest } from 'next/server';
import {
  detectProcessorSignal,
  findNettedFeeSubsets,
  matchStandardFeeSchedule,
} from '@/lib/recon/fee-solver';
import { proposeMatches, pairingKeyFor, splitKeyFor } from '@/lib/recon/engine';
import type { OpenDocument } from '@/lib/banking/matching';

// Mock DB + journal for POST /api/bank-transactions/[id]/match fee-posting test
const mockTxFindUnique = jest.fn();
const mockTxUpdate = jest.fn();
const mockCompanyFindUnique = jest.fn();
const mockCoaFindMany = jest.fn();
const mockInvoiceFindUnique = jest.fn();
const mockPostInvoicePayment = jest.fn();
const mockPostJournalEntry = jest.fn();
const mockAuditLog = jest.fn();

jest.mock('@/lib/db', () => ({
  db: {
    transaction: {
      findUnique: (...a: unknown[]) => mockTxFindUnique(...a),
      update: (...a: unknown[]) => mockTxUpdate(...a),
    },
    company: { findUnique: (...a: unknown[]) => mockCompanyFindUnique(...a) },
    chartOfAccount: { findMany: (...a: unknown[]) => mockCoaFindMany(...a) },
    invoice: { findUnique: (...a: unknown[]) => mockInvoiceFindUnique(...a) },
  },
}));

jest.mock('@/lib/api-helpers', () => ({
  requireCompany: jest.fn().mockResolvedValue({ companyId: 'co-1', userId: 'u-1', error: null }),
  auditLog: (...a: unknown[]) => mockAuditLog(...a),
  closedPeriodGuard: jest.fn().mockResolvedValue(null),
  accountLockedGuard: jest.fn().mockResolvedValue(null),
}));

jest.mock('@/lib/journal', () => ({
  postInvoicePayment: (...a: unknown[]) => mockPostInvoicePayment(...a),
  postBillPayment: jest.fn(),
  postJournalEntry: (...a: unknown[]) => mockPostJournalEntry(...a),
}));

import { POST as postMatchRoute } from '@/app/api/bank-transactions/[id]/match/route';

const OPEN_INVOICES: OpenDocument[] = [
  { type: 'invoice', id: 'inv-1', ref: 'INV-101', contactId: 'c-acme', contactName: 'Acme Logistics', total: 1000, outstanding: 1000, dueDate: '2026-06-10' },
  { type: 'invoice', id: 'inv-2', ref: 'INV-102', contactId: 'c-acme', contactName: 'Acme Logistics', total: 840.5, outstanding: 840.5, dueDate: '2026-06-12' },
  { type: 'invoice', id: 'inv-3', ref: 'INV-103', contactId: 'c-north', contactName: 'Northstar', total: 410.25, outstanding: 410.25, dueDate: '2026-06-13' },
  { type: 'invoice', id: 'inv-4', ref: 'INV-104', contactId: 'c-pacific', contactName: 'Pacific Freight', total: 315.75, outstanding: 315.75, dueDate: '2026-06-14' },
];

describe('RND-2026-005: Netted processor-fee & FX-spread reconciliation solver', () => {
  test('detectProcessorSignal identifies Canadian payment processors and wires', () => {
    expect(detectProcessorSignal('DIRECT DEPOSIT STRIPE PAYOUT')?.provider).toBe('Stripe');
    expect(detectProcessorSignal('SQ *PAYOUT 2026-06-15')?.provider).toBe('Square');
    expect(detectProcessorSignal('SHOPIFY PAYMENTS SETTLEMENT')?.provider).toBe('Shopify Payments');
    expect(detectProcessorSignal('INCOMING WIRE ACME LOGISTICS')?.kind).toBe('wire_fx');
    expect(detectProcessorSignal('E-TRANSFER ACME LOGISTICS')).toBeNull();
  });

  test('matchStandardFeeSchedule recognizes Stripe 2.9%+$0.30 and flat wire fees tightly', () => {
    const stripeSingle = matchStandardFeeSchedule(100_000, 2930, 1, { provider: 'Stripe', kind: 'card_processor' });
    expect(stripeSingle?.isTightMatch).toBe(true);
    expect(stripeSingle?.scheduleName).toContain('Stripe');

    const wire = matchStandardFeeSchedule(125_000, 2500, 1, { provider: 'Wire / FX Transfer', kind: 'wire_fx' });
    expect(wire?.isTightMatch).toBe(true);
    expect(wire?.scheduleName).toContain('$25.00');
  });

  test('proposeMatches identifies Stripe 3-invoice netted batch payout with exact fee breakdown', () => {
    // 840.50 + 410.25 + 315.75 = 1566.50; Stripe 2.9% + 3*$0.30 = $46.33; net = $1,520.17
    const proposals = proposeMatches({
      row: {
        id: 'tx-stripe-3',
        date: '2026-06-15',
        description: 'STRIPE TRANSFER PAYOUT BATCH',
        amount: 1520.17,
        payeeGuess: 'Stripe',
        reference: null,
      },
      docs: OPEN_INVOICES,
      entries: [],
      contacts: [],
      payeeKey: 'STRIPE',
      payeeDisplay: 'Stripe',
      memory: new Map(),
      rejectedSingles: new Set(),
      rejectedSplits: new Set(),
    });

    expect(proposals[0]?.kind).toBe('netted_fee');
    expect(proposals[0]?.targets.map((t) => t.id).sort()).toEqual(['inv-2', 'inv-3', 'inv-4']);
    expect(proposals[0]?.feeBreakdown).toMatchObject({
      grossAmount: 1566.5,
      netAmount: 1520.17,
      feeAmount: 46.33,
      processorProvider: 'Stripe',
    });

    // Rejecting the split combination suppresses it permanently
    const afterReject = proposeMatches({
      row: {
        id: 'tx-stripe-3',
        date: '2026-06-15',
        description: 'STRIPE TRANSFER PAYOUT BATCH',
        amount: 1520.17,
        payeeGuess: 'Stripe',
        reference: null,
      },
      docs: OPEN_INVOICES,
      entries: [],
      contacts: [],
      payeeKey: 'STRIPE',
      payeeDisplay: 'Stripe',
      memory: new Map(),
      rejectedSingles: new Set(),
      rejectedSplits: new Set([splitKeyFor(proposals[0].targets)]),
    });
    expect(afterReject.some((p) => p.targets.length === 3)).toBe(false);
  });

  test('anti-false-positive gate suppresses uncorroborated deposits inside the raw 4.5% band', () => {
    // $963.00 is 3.7% below $1,000.00 (no processor signal, no payee match, off standard fee curves)
    const proposals = proposeMatches({
      row: {
        id: 'tx-trap',
        date: '2026-06-15',
        description: 'MISC BRANCH COUNTER DEPOSIT',
        amount: 963.0,
        payeeGuess: null,
        reference: null,
      },
      docs: [OPEN_INVOICES[0]],
      entries: [],
      contacts: [],
      payeeKey: null,
      payeeDisplay: 'Misc',
      memory: new Map(),
      rejectedSingles: new Set(),
      rejectedSplits: new Set(),
    });
    expect(proposals).toHaveLength(0);
  });

  test('exact single match ALWAYS outranks a netted_fee candidate', () => {
    const docs: OpenDocument[] = [
      { type: 'invoice', id: 'inv-exact', ref: 'INV-EXACT', contactId: 'c-acme', contactName: 'Acme Logistics', total: 970.7, outstanding: 970.7, dueDate: '2026-06-15' },
      { type: 'invoice', id: 'inv-netted', ref: 'INV-NET', contactId: 'c-acme', contactName: 'Acme Logistics', total: 1000, outstanding: 1000, dueDate: '2026-06-15' },
    ];
    const proposals = proposeMatches({
      row: {
        id: 'tx-exact-wins',
        date: '2026-06-15',
        description: 'STRIPE PAYOUT ACME LOGISTICS',
        amount: 970.7,
        payeeGuess: 'Acme Logistics',
        reference: null,
      },
      docs,
      entries: [],
      contacts: [{ id: 'c-acme', name: 'Acme Logistics', companyName: 'Acme Logistics' }],
      payeeKey: 'ACME LOGISTICS',
      payeeDisplay: 'Acme Logistics',
      memory: new Map(),
      rejectedSingles: new Set(),
      rejectedSplits: new Set(),
    });
    expect(proposals[0]?.kind).toBe('single');
    expect(proposals[0]?.targets[0].id).toBe('inv-exact');
  });

  test('findNettedFeeSubsets terminates cleanly within maxNodes on adversarial pool', () => {
    const pool = Array.from({ length: 60 }, (_, i) => ({ item: `inv-${i}`, cents: 25_000 }));
    const res = findNettedFeeSubsets(pool, 97_000, { provider: 'Stripe', kind: 'card_processor' }, {
      minSize: 1,
      maxSize: 4,
      maxMatches: 12,
      maxNodes: 2_000,
    });
    expect(res.matches.length).toBeLessThanOrEqual(12);
    expect(res.nodesVisited).toBeLessThanOrEqual(2_001);
  });

  test('rejecting a single netted invoice suppresses it cleanly', () => {
    const proposals = proposeMatches({
      row: {
        id: 'tx-rej-single',
        date: '2026-06-15',
        description: 'STRIPE PAYOUT',
        amount: 970.7,
        payeeGuess: 'Stripe',
        reference: null,
      },
      docs: [OPEN_INVOICES[0]],
      entries: [],
      contacts: [],
      payeeKey: 'STRIPE',
      payeeDisplay: 'Stripe',
      memory: new Map(),
      rejectedSingles: new Set([pairingKeyFor('invoice', 'inv-1')]),
      rejectedSplits: new Set(),
    });
    expect(proposals).toHaveLength(0);
  });
});

describe('POST /api/bank-transactions/[id]/match — netted processor-fee double-entry posting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTxFindUnique.mockResolvedValue({
      id: 'tx-stripe-1',
      companyId: 'co-1',
      financialAccountId: 'fa-1',
      date: new Date('2026-06-15T00:00:00Z'),
      description: 'STRIPE PAYOUT',
      amount: 970.7,
      currency: 'CAD',
      status: 'toreview',
      matchRef: null,
      account: { id: 'fa-1', glAccountCode: '1010', currency: 'CAD' },
    });
    mockCompanyFindUnique.mockResolvedValue({ id: 'co-1', currency: 'CAD' });
    mockCoaFindMany.mockResolvedValue([{ code: '6900', name: 'Bank Fees', gifiCode: '8715' }]);
    mockInvoiceFindUnique.mockResolvedValue({
      id: 'inv-1',
      companyId: 'co-1',
      status: 'sent',
      currency: 'CAD',
      fxRate: null,
      customer: { name: 'Acme Logistics', companyName: 'Acme Logistics' },
    });
    mockPostInvoicePayment.mockResolvedValue({ id: 'je-pay-1' });
    mockPostJournalEntry.mockResolvedValue({ id: 'je-fee-1' });
    mockTxUpdate.mockResolvedValue({});
  });

  test('posts gross invoice settlement + balanced DR 6900 / CR 1010 fee journal entry', async () => {
    const req = new NextRequest('http://localhost/api/bank-transactions/tx-stripe-1/match', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        docs: [{ type: 'invoice', id: 'inv-1', amount: 1000 }],
        fee: { amount: 29.3, label: 'Stripe / PayPal (2.9% + $0.30)' },
      }),
    });

    const res = await postMatchRoute(req, { params: { id: 'tx-stripe-1' } });
    expect(res.status).toBe(201);
    expect(mockPostInvoicePayment).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 'inv-1', amountForeign: 1000, paymentAccountCode: '1010' }),
    );
    expect(mockPostJournalEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: 'payment',
        sourceId: 'tx-stripe-1',
        lines: [
          expect.objectContaining({ glAccountCode: '6900', debit: 29.3, credit: 0 }),
          expect.objectContaining({ glAccountCode: '1010', debit: 0, credit: 29.3 }),
        ],
      }),
      'co-1',
    );
    expect(mockAuditLog).toHaveBeenCalledWith(
      'co-1',
      'u-1',
      'bank_transaction.match',
      'transaction',
      'tx-stripe-1',
      expect.objectContaining({ fee: expect.objectContaining({ amount: 29.3, accountCode: '6900' }) }),
    );
  });

  test('rejects netted fee payload when gross - fee != deposit', async () => {
    const req = new NextRequest('http://localhost/api/bank-transactions/tx-stripe-1/match', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        docs: [{ type: 'invoice', id: 'inv-1', amount: 1000 }],
        fee: { amount: 25.0, label: 'Wrong fee' },
      }),
    });

    const res = await postMatchRoute(req, { params: { id: 'tx-stripe-1' } });
    expect(res.status).toBe(400);
    expect(mockPostInvoicePayment).not.toHaveBeenCalled();
    expect(mockPostJournalEntry).not.toHaveBeenCalled();
  });
});
