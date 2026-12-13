'use client';

import { useEffect, useState } from 'react';
import { isCompleteReportDate } from '@/lib/report-date';

/**
 * Date input for report pages that can never push a partial/invalid
 * value into report state (Dec 13, 2026 bug: typing a year produced
 * year 0002/0020, typing "0" for a month crashed the app).
 *
 * Keeps a local draft while typing; commits via onCommit only when
 * the draft is a complete valid date. On blur an incomplete draft
 * snaps back to the committed value.
 */
export function ReportDateInput({
  value,
  onCommit,
  className,
  ariaLabel,
}: {
  value: string;
  onCommit: (date: string) => void;
  className?: string;
  ariaLabel?: string;
}) {
  const [draft, setDraft] = useState(value);

  // Follow external changes (presets, URL init) when they differ.
  useEffect(() => {
    setDraft((d) => (d === value ? d : value));
  }, [value]);

  return (
    <input
      type="date"
      aria-label={ariaLabel}
      value={draft}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        if (isCompleteReportDate(next)) onCommit(next);
      }}
      onBlur={() => {
        if (!isCompleteReportDate(draft)) setDraft(value);
      }}
      className={className}
    />
  );
}
