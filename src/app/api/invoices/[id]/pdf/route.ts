import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
import { buildInvoicePdfData, renderInvoicePdf } from '@/lib/pdf/invoice-pdf';
export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const invoice = await db.invoice.findUnique({
      where: { id: params.id, companyId },
      include: {
        company: { select: { name: true, legalName: true, gstNumber: true } },
        customer: true,
        lineItems: {
          orderBy: { sortOrder: 'asc' },
          include: { taxSnapshot: { include: { components: true, taxCodeVersion: { include: { taxCode: true } } } } },
        },
      },
    });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    const buffer = await renderInvoicePdf(buildInvoicePdfData(invoice));
    const fileName = `invoice-${invoice.id.replace(/[^a-zA-Z0-9-_]+/g, '-')}.pdf`;

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${fileName}"`,
      },
    });
  } catch (error) {
    console.error('GET /api/invoices/[id]/pdf error:', error);
    return NextResponse.json({ error: 'Failed to generate invoice PDF' }, { status: 500 });
  }
}
