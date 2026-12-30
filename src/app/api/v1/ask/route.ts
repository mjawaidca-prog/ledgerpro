import { NextRequest, NextResponse } from 'next/server';
import { authenticateApiRequest } from '@/lib/api/auth';
import { answerQuestion } from '@/lib/ask/service';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/ask — deterministic Ask Your Books API with verifiable
 * row-level journal citation proofs and pre-LLM adversarial refusal guard.
 */
export async function POST(req: NextRequest) {
  const { context, error } = await authenticateApiRequest(req, {
    permission: 'read',
    rateScope: 'report',
  });
  if (error) return error;

  const body = await req.json().catch(() => null);
  const question = typeof body?.question === 'string' ? body.question.trim() : '';
  if (question.length < 3 || question.length > 500) {
    return NextResponse.json(
      {
        error: {
          code: 'validation_error',
          message: 'question must be a string between 3 and 500 characters.',
          fields: { question: 'Provide a financial question between 3 and 500 characters.' },
        },
      },
      { status: 400 },
    );
  }

  const result = await answerQuestion(context!.companyId, null, question);
  return NextResponse.json({
    data: {
      ...result,
      meta: {
        tenantScoped: true,
        readOnly: true,
      },
    },
  });
}
