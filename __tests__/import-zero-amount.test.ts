import { normalizeRows } from '@/lib/banking/import-service';

describe('normalizeRows zero-amount guard (Spartans 2026 zero import)', () => {
  it('rejects $0 rows instead of importing them', () => {
    const { rows, errors } = normalizeRows({
      rows: [
        { raw: { Date: '2026-01-02', Description: 'Monthly fee', Debit: '6', Credit: '' }, rowIndex: 0 },
        { raw: { Date: '2026-01-09', Description: 'Deposit', Debit: '', Credit: '100' }, rowIndex: 1 },
      ],
      // Wrong mapping: signed mode over a debit/credit file — the Dec 27 bug.
      map: { Date: 'date', Description: 'description' },
      dateFormat: 'YYYY_MM_DD',
      amountMode: 'signed',
    });
    expect(rows).toHaveLength(0);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('$0');
  });

  it('still imports signed amounts', () => {
    const { rows, errors } = normalizeRows({
      rows: [{ raw: { Date: '2026-01-02', Description: 'Monthly fee', Amount: '-6' }, rowIndex: 0 }],
      map: { Date: 'date', Description: 'description', Amount: 'amount_signed' },
      dateFormat: 'YYYY_MM_DD',
      amountMode: 'signed',
    });
    expect(errors).toHaveLength(0);
    expect(rows[0].amount).toBe(-6);
    expect(rows[0].date).toBe('2026-01-02');
  });
});
