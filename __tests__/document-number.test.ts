import { Prisma } from '@prisma/client';
import {
  allocateBillId,
  allocateInvoiceId,
  isUniqueConstraintViolation,
  nextDocumentId,
  withUniqueIdRetry,
} from '@/lib/document-number';

function p2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`id`)', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

describe('nextDocumentId — sequential per-company document numbers', () => {
  test('an empty company starts at 0001', () => {
    expect(nextDocumentId([], 'INV')).toBe('INV-0001');
    expect(nextDocumentId([], 'BILL')).toBe('BILL-0001');
    expect(nextDocumentId([], 'EXP')).toBe('EXP-0001');
  });

  test('increments from the highest existing number', () => {
    expect(nextDocumentId(['INV-0001', 'INV-0002', 'INV-0007'], 'INV')).toBe('INV-0008');
    // The old random scheme left numbers scattered up to 9999; the
    // sequence continues from the highest one actually in use.
    expect(nextDocumentId(['INV-4832', 'INV-1093'], 'INV')).toBe('INV-4833');
  });

  test('ignores ids of other prefixes', () => {
    expect(nextDocumentId(['BILL-0099', 'EXP-0099'], 'INV')).toBe('INV-0001');
    expect(nextDocumentId(['INV-0099', 'BILL-0003'], 'BILL')).toBe('BILL-0004');
  });

  test('ignores non-numeric suffixes (reviewed-tax hash ids, public-API uuid ids)', () => {
    expect(
      nextDocumentId(
        ['INV-9f2c1ab4d5e6478890abcdef12345678', 'INV-3f6d1c2e-7a4b-4c1d-9e2f-0123456789ab', 'INV-0004'],
        'INV',
      ),
    ).toBe('INV-0005');
  });

  test('grows past 9999 instead of wrapping or colliding', () => {
    expect(nextDocumentId(['INV-9999'], 'INV')).toBe('INV-10000');
    expect(nextDocumentId(['INV-10000'], 'INV')).toBe('INV-10001');
  });

  test('handles mixed zero-padding widths by numeric value', () => {
    expect(nextDocumentId(['INV-999', 'INV-1000'], 'INV')).toBe('INV-1001');
  });
});

describe('allocateInvoiceId / allocateBillId — per-company isolation', () => {
  function fakeClient(invoiceIds: string[], billIds: string[]) {
    const calls: any[] = [];
    const client = {
      invoice: {
        findMany: async (args: any) => {
          calls.push(['invoice', args]);
          return invoiceIds.map((id) => ({ id }));
        },
      },
      bill: {
        findMany: async (args: any) => {
          calls.push(['bill', args]);
          return billIds.map((id) => ({ id }));
        },
      },
    };
    return { client: client as any, calls };
  }

  test('invoice allocation queries only the given company and INV- prefix', async () => {
    const { client, calls } = fakeClient(['INV-0010', 'INV-0002'], []);
    await expect(allocateInvoiceId(client, 'company-a')).resolves.toBe('INV-0011');
    expect(calls).toEqual([['invoice', { where: { companyId: 'company-a', id: { startsWith: 'INV-' } }, select: { id: true } }]]);
  });

  test('bill and expense sequences are independent per prefix', async () => {
    const { client, calls } = fakeClient([], ['BILL-0005', 'EXP-0042']);
    // The fake returns the same rows for both prefixes; the prefix
    // filter inside nextDocumentId keeps the sequences apart.
    await expect(allocateBillId(client, 'company-a', 'bill')).resolves.toBe('BILL-0006');
    await expect(allocateBillId(client, 'company-a', 'expense')).resolves.toBe('EXP-0043');
    expect(calls[0][1].where).toEqual({ companyId: 'company-a', id: { startsWith: 'BILL-' } });
    expect(calls[1][1].where).toEqual({ companyId: 'company-a', id: { startsWith: 'EXP-' } });
  });
});

describe('withUniqueIdRetry — P2002 retry', () => {
  test('returns the first successful result without retrying', async () => {
    const attempt = jest.fn(async () => 'ok');
    await expect(withUniqueIdRetry(attempt)).resolves.toBe('ok');
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  test('a P2002 on the first attempt retries and succeeds', async () => {
    const attempt = jest
      .fn()
      .mockRejectedValueOnce(p2002())
      .mockResolvedValueOnce('created');
    await expect(withUniqueIdRetry(attempt)).resolves.toBe('created');
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  test('gives up after the attempt budget and rethrows the P2002', async () => {
    const attempt = jest.fn(async () => {
      throw p2002();
    });
    await expect(withUniqueIdRetry(attempt, 3)).rejects.toMatchObject({ code: 'P2002' });
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  test('non-P2002 errors are not retried', async () => {
    const attempt = jest.fn(async () => {
      throw new Error('boom');
    });
    await expect(withUniqueIdRetry(attempt)).rejects.toThrow('boom');
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});

describe('isUniqueConstraintViolation', () => {
  test('matches only Prisma P2002 errors', () => {
    expect(isUniqueConstraintViolation(p2002())).toBe(true);
    expect(
      isUniqueConstraintViolation(
        new Prisma.PrismaClientKnownRequestError('not found', { code: 'P2025', clientVersion: 'test' }),
      ),
    ).toBe(false);
    expect(isUniqueConstraintViolation(new Error('P2002'))).toBe(false);
    expect(isUniqueConstraintViolation(null)).toBe(false);
  });
});
