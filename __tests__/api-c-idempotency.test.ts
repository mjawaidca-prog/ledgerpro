import { NextRequest } from 'next/server';
import { idempotencyContextFrom, withIdempotency, requestFingerprint } from '@/lib/api/idempotency';

const mockFindUnique = jest.fn();
const mockCreate = jest.fn();
const mockTransaction = jest.fn();
const mockLock = jest.fn();
jest.mock('@/lib/db', () => ({
  db: {
    apiIdempotencyRecord: {
      findUnique: (...a: unknown[]) => mockFindUnique(...a),
      create: (...a: unknown[]) => mockCreate(...a),
    },
    $transaction: (fn: (tx: unknown) => unknown) => {
      mockTransaction(fn);
      return fn({ $executeRaw: mockLock, apiIdempotencyRecord: { findUnique: mockFindUnique, create: mockCreate } });
    },
  },
}));

describe('idempotency header parsing', () => {
  const req = (key?: string) =>
    new NextRequest('http://localhost/api/v1/contacts', {
      method: 'POST',
      headers: key === undefined ? {} : { 'Idempotency-Key': key },
    });

  test('writes without an Idempotency-Key header are rejected', () => {
    const result = idempotencyContextFrom(req(), { apiKeyId: 'k', companyId: 'co-1' });
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect(result.error.status).toBe(400);
    }
  });

  test('keys are trimmed and length-bounded', () => {
    const ok = idempotencyContextFrom(req('  my-key-123  '), { apiKeyId: 'k', companyId: 'co-1' });
    expect('context' in ok).toBe(true);
    if ('context' in ok) {
      expect(ok.context.requestKey).toBe('my-key-123');
    }

    const tooLong = idempotencyContextFrom(req('x'.repeat(201)), { apiKeyId: 'k', companyId: 'co-1' });
    expect('error' in tooLong).toBe(true);
  });

  test('fingerprints are stable across object key order but preserve value changes', () => {
    expect(requestFingerprint({ amount: 10, contact: { id: 'c-1', name: 'A' } }))
      .toBe(requestFingerprint({ contact: { name: 'A', id: 'c-1' }, amount: 10 }));
    expect(requestFingerprint({ amount: 10 })).not.toBe(requestFingerprint({ amount: 11 }));
  });
});

describe('withIdempotency', () => {
  const ctx = { requestKey: 'key-1', apiKeyId: 'k', companyId: 'co-1', method: 'POST', path: '/api/v1/contacts', requestHash: requestFingerprint({ name: 'Cust' }) };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('executes exactly once and stores the outcome', async () => {
    mockFindUnique.mockResolvedValue(null);
    const execute = jest.fn().mockResolvedValue({
      resourceType: 'contact',
      resourceId: 'c-1',
      statusCode: 201,
      body: { data: { id: 'c-1' } },
    });

    const outcome = await withIdempotency(ctx, execute);
    expect(outcome.replayed).toBe(false);
    expect(outcome.body).toEqual({ data: { id: 'c-1' } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          apiKeyId: 'k',
          requestKey: 'key-1',
          resourceId: 'c-1',
          statusCode: 201,
          response: { data: { id: 'c-1' } },
        }),
      })
    );
  });

  test('replays the stored response without executing again', async () => {
    mockFindUnique.mockResolvedValue({
      requestHash: ctx.requestHash, companyId: ctx.companyId, method: ctx.method, path: ctx.path,
      response: { data: { id: 'c-1' } },
      statusCode: 201,
    });
    const execute = jest.fn();

    const outcome = await withIdempotency(ctx, execute);
    expect(outcome.replayed).toBe(true);
    expect(outcome.statusCode).toBe(201);
    expect(outcome.body).toEqual({ data: { id: 'c-1' } });
    expect(execute).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('a retry racing an in-flight request re-reads the winner inside the transaction', async () => {
    // After acquiring the transaction lock, the lookup finds the concurrent
    // winner — execute must not run.
    mockFindUnique.mockResolvedValueOnce({
      requestHash: ctx.requestHash, companyId: ctx.companyId, method: ctx.method, path: ctx.path,
      response: { data: { id: 'c-1' } },
      statusCode: 201,
    });
    const execute = jest.fn();

    const outcome = await withIdempotency(ctx, execute);
    expect(outcome.replayed).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(mockLock).toHaveBeenCalledTimes(1);
  });

  test('rejects the same key used for another endpoint', async () => {
    mockFindUnique.mockResolvedValue({ requestHash: ctx.requestHash, companyId: ctx.companyId, method: ctx.method, path: '/api/v1/payments' });
    const execute = jest.fn();
    expect((await withIdempotency(ctx, execute)).statusCode).toBe(409);
    expect(execute).not.toHaveBeenCalled();
  });

  test('rejects the same key used with a changed request body', async () => {
    mockFindUnique.mockResolvedValue({ ...ctx, requestHash: requestFingerprint({ name: 'Different' }) });
    const execute = jest.fn();
    const outcome = await withIdempotency(ctx, execute);
    expect(outcome.statusCode).toBe(409);
    expect((outcome.body as any).error.code).toBe('idempotency_key_conflict');
    expect(execute).not.toHaveBeenCalled();
  });

  test('legacy records without a fingerprint are not replayed unsafely', async () => {
    mockFindUnique.mockResolvedValue({ ...ctx, requestHash: null });
    const execute = jest.fn();
    const outcome = await withIdempotency(ctx, execute);
    expect(outcome.statusCode).toBe(409);
    expect((outcome.body as any).error.code).toBe('idempotency_legacy_record');
    expect(execute).not.toHaveBeenCalled();
  });

  test('does not store success when the accounting mutation fails', async () => {
    mockFindUnique.mockResolvedValue(null);
    await expect(withIdempotency(ctx, async () => { throw new Error('accounting failure'); })).rejects.toThrow('accounting failure');
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
