import { createHash } from 'crypto';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

const rawBody = JSON.stringify({ item_id: 'item-1' });
const bodyHash = createHash('sha256').update(rawBody).digest('hex');

process.env.BANK_FEED_KEK = Buffer.alloc(32, 7).toString('base64');

const mockConnectionFindFirst = jest.fn();
jest.mock('@/lib/db', () => ({
  db: { bankConnection: { findFirst: (...a: unknown[]) => mockConnectionFindFirst(...a) } },
}));
jest.mock('@/lib/bank-feed/crypto', () => ({
  decryptToken: jest.fn().mockReturnValue('decrypted-token'),
}));

const mockGetKey = jest.fn();
jest.mock('@/lib/bank-feed/plaid-client', () => ({
  getWebhookVerificationKey: (...a: unknown[]) => mockGetKey(...a),
}));

import { verifyPlaidWebhook } from '@/lib/bank-feed/webhook';

// Each test uses a unique kid: the JWK cache is module-level and persists
// across tests in this file.
async function setup(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = await exportJWK(publicKey);
  mockConnectionFindFirst.mockResolvedValue({ id: 'conn-1', accessTokenEncrypted: 'v1.x' });
  const sign = () =>
    new SignJWT({ request_body_sha256: bodyHash })
      .setIssuedAt()
      .setProtectedHeader({ alg: 'ES256', kid })
      .sign(privateKey);
  return { jwk, sign };
}

describe('Batch 3A Plaid webhook JWK cache', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('cache hit avoids repeat getWebhookVerificationKey calls', async () => {
    const { jwk, sign } = await setup('cache-hit-kid');
    mockGetKey.mockResolvedValue(jwk);

    const jwt = await sign();
    expect(await verifyPlaidWebhook({ verificationHeader: jwt, itemId: 'item-1', rawBody })).toEqual({
      connectionId: 'conn-1',
    });
    expect(await verifyPlaidWebhook({ verificationHeader: await sign(), itemId: 'item-1', rawBody })).toEqual({
      connectionId: 'conn-1',
    });
    expect(mockGetKey).toHaveBeenCalledTimes(1);
    expect(mockGetKey).toHaveBeenCalledWith('decrypted-token', 'cache-hit-kid');
  });

  test('expired_at key is rejected and never cached', async () => {
    const { jwk, sign } = await setup('expired-kid');
    mockGetKey.mockResolvedValue({ ...jwk, expired_at: 1700000000 });

    const jwt = await sign();
    expect(await verifyPlaidWebhook({ verificationHeader: jwt, itemId: 'item-1', rawBody })).toBeNull();
    // Not cached: a second attempt fetches from Plaid again.
    expect(await verifyPlaidWebhook({ verificationHeader: jwt, itemId: 'item-1', rawBody })).toBeNull();
    expect(mockGetKey).toHaveBeenCalledTimes(2);
  });

  test('verification failure evicts the cached key', async () => {
    const { jwk, sign } = await setup('evict-kid');
    mockGetKey.mockResolvedValue(jwk);

    const jwt = await sign();
    expect(await verifyPlaidWebhook({ verificationHeader: jwt, itemId: 'item-1', rawBody })).toEqual({
      connectionId: 'conn-1',
    });
    // Body-hash mismatch: verification failure evicts the entry.
    expect(await verifyPlaidWebhook({ verificationHeader: jwt, itemId: 'item-1', rawBody: rawBody + ' ' })).toBeNull();
    expect(await verifyPlaidWebhook({ verificationHeader: await sign(), itemId: 'item-1', rawBody })).toEqual({
      connectionId: 'conn-1',
    });
    expect(mockGetKey).toHaveBeenCalledTimes(2);
  });

  test('entry older than the 12h TTL is re-fetched', async () => {
    const { jwk, sign } = await setup('ttl-kid');
    mockGetKey.mockResolvedValue(jwk);

    expect(
      await verifyPlaidWebhook({ verificationHeader: await sign(), itemId: 'item-1', rawBody })
    ).toEqual({ connectionId: 'conn-1' });
    expect(mockGetKey).toHaveBeenCalledTimes(1);

    const realNow = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(realNow + 12 * 60 * 60 * 1000 + 1000);
    // Sign after advancing the clock so iat/maxTokenAge stay valid.
    expect(
      await verifyPlaidWebhook({ verificationHeader: await sign(), itemId: 'item-1', rawBody })
    ).toEqual({ connectionId: 'conn-1' });
    expect(mockGetKey).toHaveBeenCalledTimes(2);
  });
});
