// Importing @/lib/db constructs the Prisma client singleton; give it a
// harmless local URL (no credentials, never connected to in this test).
process.env.DATABASE_URL ??= 'postgresql://localhost:5432/ledgerpro_test_dummy';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { reportSlowQuery, SLOW_QUERY_THRESHOLD_MS } = require('@/lib/db') as typeof import('@/lib/db');

describe('Batch 3A slow-query logging', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('warns with structured JSON (model/action/duration only) over 500ms', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    reportSlowQuery('JournalEntry', 'findMany', 812.4);
    expect(warn).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(warn.mock.calls[0][0] as string);
    expect(parsed).toEqual({
      level: 'warn',
      event: 'slow_query',
      model: 'JournalEntry',
      action: 'findMany',
      durationMs: 812,
    });
    // No params/SQL/PII fields can appear.
    expect(Object.keys(parsed).sort()).toEqual(['action', 'durationMs', 'event', 'level', 'model']);
  });

  test('does not warn at or under the threshold', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(SLOW_QUERY_THRESHOLD_MS).toBe(500);
    reportSlowQuery('JournalEntry', 'findMany', 500);
    reportSlowQuery('JournalEntry', 'findMany', 12);
    expect(warn).not.toHaveBeenCalled();
  });

  test('undefined model is logged as null, not omitted or crashing', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    reportSlowQuery(undefined, 'queryRaw', 900);
    expect(JSON.parse(warn.mock.calls[0][0] as string).model).toBeNull();
  });
});
