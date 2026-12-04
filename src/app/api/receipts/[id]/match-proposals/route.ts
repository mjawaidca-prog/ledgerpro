import { NextRequest, NextResponse } from 'next/server';
import { requireCompany } from '@/lib/api-helpers';
import { loadReceiptMatchProposals } from '@/lib/receipts/match-server';

export const dynamic = 'force-dynamic';

/**
 * GET /api/receipts/[id]/match-proposals — ranked proposals for which
 * bank transaction this receipt documents (amount + date proximity +
 * vendor similarity), each with confidence + reasons. The mirror of
 * /api/bank-transactions/[id]/match-proposals. Propose-only: nothing
 * is written by this route.
 */
export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const loaded = await loadReceiptMatchProposals(companyId!, params.id);
    if (!loaded) return NextResponse.json({ error: 'Receipt not found.' }, { status: 404 });

    return NextResponse.json({
      data: { proposals: loaded.proposals, alreadyAttached: loaded.alreadyAttached },
    });
  } catch (err) {
    console.error('GET /api/receipts/[id]/match-proposals error:', err);
    return NextResponse.json({ error: 'Failed to build match proposals' }, { status: 500 });
  }
}
