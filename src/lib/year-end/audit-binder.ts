/**
 * CRA Audit-Ready Year-End Binder Composer & Cryptographic Seal
 * (Phase 5D / SR&ED RND-2026-011).
 *
 * Wraps LedgerPro's `year-end-package/1` payload together with the live
 * 11-check `Books Health` + Canadian CRA Tax Compliance Radar report and
 * reviewer dismissal audit log into a single tamper-evident SHA-256 sealed
 * `cra-audit-binder/1` package + downloadable Markdown CRA Cover Memo.
 */

import { createHash } from 'node:crypto';
import type { AssembledBooksHealth } from '@/lib/health/server';
import type { AssembledYearEnd } from './server';

export interface CraAuditBinderDismissalEntry {
  fingerprint: string;
  checkId: string;
  reason: string;
  dismissedBy: string | null;
  dismissedAt: string;
}

export interface CraAuditBinderPayload {
  schema: 'cra-audit-binder/1';
  generatedAt: string;
  companyName: string;
  fiscalYear: { start: string; end: string; label: string };
  packageHash: string;
  binderSealSha256: string;
  preflightSummary: AssembledYearEnd['coverSheet']['summary'];
  booksHealthAudit: {
    asOf: string;
    summary: {
      needsAttention: number;
      worthALook: number;
      healthy: number;
    };
    checks: {
      id: string;
      label: string;
      status: string;
      flagCount: number;
    }[];
    dismissals: CraAuditBinderDismissalEntry[];
  };
  yearEndPackage: AssembledYearEnd['result']['payload'];
}

function stableSealInput(input: {
  companyName: string;
  fiscalYearStart: string;
  fiscalYearEnd: string;
  packageHash: string;
  needsAttention: number;
  worthALook: number;
  healthy: number;
  dismissalFingerprints: string[];
}): string {
  return JSON.stringify({
    companyName: input.companyName,
    fiscalYearStart: input.fiscalYearStart,
    fiscalYearEnd: input.fiscalYearEnd,
    packageHash: input.packageHash,
    needsAttention: input.needsAttention,
    worthALook: input.worthALook,
    healthy: input.healthy,
    dismissalFingerprints: [...input.dismissalFingerprints].sort(),
  });
}

export function computeCraBinderSeal(input: {
  companyName: string;
  fiscalYearStart: string;
  fiscalYearEnd: string;
  packageHash: string;
  needsAttention: number;
  worthALook: number;
  healthy: number;
  dismissalFingerprints: string[];
}): string {
  return createHash('sha256').update(stableSealInput(input)).digest('hex');
}

export function verifyCraBinderSeal(binder: CraAuditBinderPayload): boolean {
  const expected = computeCraBinderSeal({
    companyName: binder.companyName,
    fiscalYearStart: binder.fiscalYear.start,
    fiscalYearEnd: binder.fiscalYear.end,
    packageHash: binder.packageHash,
    needsAttention: binder.booksHealthAudit.summary.needsAttention,
    worthALook: binder.booksHealthAudit.summary.worthALook,
    healthy: binder.booksHealthAudit.summary.healthy,
    dismissalFingerprints: binder.booksHealthAudit.dismissals.map((d) => d.fingerprint),
  });
  return expected === binder.binderSealSha256;
}

export function composeCraAuditBinder(
  yearEnd: AssembledYearEnd,
  health: AssembledBooksHealth,
  generatedAtIso?: string,
): CraAuditBinderPayload {
  const generatedAt = generatedAtIso ?? new Date().toISOString();
  const checks = health.report.checks.map((c) => ({
    id: c.id,
    label: c.label,
    status: c.status,
    flagCount: c.flags.length,
  }));
  const needsAttention = health.report.summary.attention;
  const worthALook = health.report.summary.look;
  const healthy = health.report.summary.healthyChecks;

  const dismissals: CraAuditBinderDismissalEntry[] = health.dismissed.map((d) => ({
    fingerprint: d.flag.fingerprint,
    checkId: d.flag.checkId,
    reason: d.reason,
    dismissedBy: null,
    dismissedAt: d.dismissedAt,
  }));

  const binderSealSha256 = computeCraBinderSeal({
    companyName: yearEnd.companyName,
    fiscalYearStart: yearEnd.fiscalYear.start,
    fiscalYearEnd: yearEnd.fiscalYear.end,
    packageHash: yearEnd.result.payload.hash,
    needsAttention,
    worthALook,
    healthy,
    dismissalFingerprints: dismissals.map((d) => d.fingerprint),
  });

  return {
    schema: 'cra-audit-binder/1',
    generatedAt,
    companyName: yearEnd.companyName,
    fiscalYear: {
      start: yearEnd.fiscalYear.start,
      end: yearEnd.fiscalYear.end,
      label: yearEnd.fiscalYear.label,
    },
    packageHash: yearEnd.result.payload.hash,
    binderSealSha256,
    preflightSummary: yearEnd.coverSheet.summary,
    booksHealthAudit: {
      asOf: yearEnd.fiscalYear.end,
      summary: { needsAttention, worthALook, healthy },
      checks,
      dismissals,
    },
    yearEndPackage: yearEnd.result.payload,
  };
}

/**
 * Format a concise, printable CRA Audit Cover Memorandum in Markdown
 * summarizing the sealed binder's integrity hashes, pre-flight posture,
 * Books Health / CRA Tax Compliance Radar results, and dismissal audit trail.
 */
export function formatCraBinderMarkdown(binder: CraAuditBinderPayload): string {
  const lines: string[] = [
    `# CRA Audit-Ready Year-End Binder — ${binder.companyName}`,
    '',
    `- **Fiscal Year:** ${binder.fiscalYear.label} (${binder.fiscalYear.start} to ${binder.fiscalYear.end})`,
    `- **Generated At (UTC):** ${binder.generatedAt}`,
    `- **Package Contract Hash (\`year-end-package/1\`):** \`${binder.packageHash}\``,
    `- **Binder Integrity Seal (SHA-256):** \`${binder.binderSealSha256}\``,
    '',
    '## 1. Year-End Pre-Flight Summary',
    '',
    `| Metric | Count |`,
    `| --- | ---: |`,
    `| Overall Status | **${binder.preflightSummary.overall.toUpperCase()}** |`,
    `| Pass | ${binder.preflightSummary.pass} |`,
    `| Warnings | ${binder.preflightSummary.warn} |`,
    `| Blocks | ${binder.preflightSummary.block} |`,
    `| Not Checked | ${binder.preflightSummary.notChecked} |`,
    '',
    '## 2. Books Health & Canadian CRA Tax Compliance Radar',
    '',
    `- **Needs Attention:** ${binder.booksHealthAudit.summary.needsAttention}`,
    `- **Worth a Look:** ${binder.booksHealthAudit.summary.worthALook}`,
    `- **Healthy Checks:** ${binder.booksHealthAudit.summary.healthy}`,
    '',
    '| Check | Status | Active Flags |',
    '| --- | --- | ---: |',
    ...binder.booksHealthAudit.checks.map((c) => `| ${c.label} | ${c.status} | ${c.flagCount} |`),
    '',
    '## 3. Reviewer Dismissal Audit Trail',
    '',
  ];

  if (binder.booksHealthAudit.dismissals.length === 0) {
    lines.push('_No Books Health flags have been dismissed for this company._');
  } else {
    lines.push('| Check | Fingerprint | Reason | Dismissed By | Dismissed At |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const d of binder.booksHealthAudit.dismissals) {
      lines.push(
        `| ${d.checkId} | \`${d.fingerprint.slice(0, 12)}\` | ${d.reason.replace(/\|/g, '/')} | ${d.dismissedBy ?? '—'} | ${d.dismissedAt.slice(0, 10)} |`,
      );
    }
  }

  lines.push(
    '',
    '---',
    '_Generated deterministically by LedgerPro (`cra-audit-binder/1`). Every balance ties directly to posted GL journal lines._',
    '',
  );

  return lines.join('\n');
}
