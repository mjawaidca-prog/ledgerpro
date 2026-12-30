// New Plaid connections must request the maximum transaction history at
// Link time: Plaid defaults days_requested to 90 and it cannot be raised
// on an existing Item afterwards.
const mockLinkTokenCreate = jest.fn();

jest.mock('plaid', () => ({
  Configuration: class Configuration {
    constructor(public opts: unknown) {}
  },
  PlaidApi: class PlaidApi {
    linkTokenCreate = (...a: unknown[]) => mockLinkTokenCreate(...a);
  },
  PlaidEnvironments: { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' },
  CountryCode: { Ca: 'CA' },
  Products: { Transactions: 'transactions' },
}));

import { createLinkToken, PLAID_TRANSACTIONS_DAYS_REQUESTED } from '@/lib/bank-feed/plaid-client';

describe('createLinkToken history window', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PLAID_ENV = 'sandbox';
    process.env.PLAID_CLIENT_ID = 'test-client-id';
    process.env.PLAID_SECRET_SANDBOX = 'test-secret';
    delete process.env.PLAID_REDIRECT_URI;
    delete process.env.PLAID_WEBHOOK_URL;
    mockLinkTokenCreate.mockResolvedValue({
      data: { link_token: 'link-sandbox-123', expiration: '2026-12-30T00:00:00Z' },
    });
  });

  test('requests 730 days of transaction history for new connections', async () => {
    expect(PLAID_TRANSACTIONS_DAYS_REQUESTED).toBe(730);
    const result = await createLinkToken({ userId: 'user-1', companyName: 'Agha Brothers Ltd.' });
    expect(result.linkToken).toBe('link-sandbox-123');
    expect(mockLinkTokenCreate).toHaveBeenCalledTimes(1);
    expect(mockLinkTokenCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        products: ['transactions'],
        transactions: { days_requested: 730 },
      }),
    );
  });
});
