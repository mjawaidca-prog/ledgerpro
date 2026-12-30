/**
 * Payee normalization for AI categorization memory matching (Phase 2 item 1,
 * extended in RND-2026-003).
 *
 * `guessPayee` (banking/payee) produces a *display* payee from a statement
 * description. Memory matching needs something stricter: a stable key where
 * "PETRO-CANADA #4412 CALGARY AB", "Petro Canada 0391" and "SQ *PETRO CANADA"
 * all collapse to the same payee, so a company's own history can be counted
 * per payee. Pure functions, no DB.
 *
 * What gets stripped beyond guessPayee:
 *  - processor prefixes: "SQ *", "TST*", "PAYPAL *", "AMZN MKTP*", "DD *"
 *  - store numbers: "#4412", "STORE 0391", trailing long digit runs
 *  - trailing reference/invoice marker pairs ("INV 200", "REF A9283",
 *    "ORDER 991", "TXN 1234", "AUTH 4512") and mixed-digit trailing codes
 *  - trailing corporate suffixes (INC / LTD / CORP / LLC / ULC) so
 *    "ACME INC" and "ACME" share one history
 * Keys are UPPERCASE, punctuation collapsed to single spaces.
 */

import { guessPayee, titleCasePayee } from '@/lib/banking/payee';

// Card-processor / aggregator prefixes that precede the real merchant name.
const PROCESSOR_PREFIXES = [
  /^SQ\s*\*\s*/i,
  /^TST\s*\*\s*/i,
  /^PAYPAL\s*\*\s*/i,
  /^PP\s*\*\s*/i,
  /^AMZN\s+MKTP\s*\*\s*/i,
  /^AMZN\s*\*\s*/i,
  /^DD\s*\*\s*/i,
  /^SP\s*\*\s*/i,
  /^CKE\s*\*\s*/i,
];

const CORPORATE_SUFFIXES = new Set(['INC', 'LTD', 'CORP', 'LLC', 'ULC', 'LP', 'CO']);

// Reference-number prefixes that commonly appear immediately before a trailing
// invoice/order/auth identifier on Canadian bank & credit-card statements.
const TRAILING_REF_MARKERS = new Set([
  'INV', 'INVOICE', 'REF', 'ORDER', 'ORD', 'TXN', 'AUTH', 'CONF', 'NO', 'NUM', 'ID',
]);

/** True when a token looks like a random/reference code (pure digits >=2, or >=4 chars with >=2 digits). */
function isReferenceCodeToken(token: string): boolean {
  if (/^\d{2,}$/.test(token)) return true;
  if (token.length >= 4 && /^[A-Z0-9]+$/.test(token)) {
    const digitCount = (token.match(/\d/g) ?? []).length;
    return digitCount >= 2;
  }
  return false;
}

/**
 * Normalize a display payee (or an already-guessed payee) into a matching
 * key. Returns null when nothing usable remains.
 */
export function normalizePayeeName(name: string | null | undefined): string | null {
  if (!name) return null;
  let s = name.toUpperCase().trim();
  if (!s) return null;

  for (const prefix of PROCESSOR_PREFIXES) {
    s = s.replace(prefix, '');
  }

  s = s
    .replace(/#\d+/g, ' ') // "#4412" card/store refs anywhere
    .replace(/\bSTORE\s*\d+\b/g, ' ') // "STORE 0391"
    .replace(/[^A-Z0-9&']+/g, ' ') // punctuation → single spaces
    .replace(/\s+/g, ' ')
    .trim();

  // Strip trailing reference codes and any immediately preceding reference marker
  // (e.g., "ADOBE CREATIVE CLOUD INV 200" → "ADOBE CREATIVE CLOUD",
  //  "UBER TRIP 8K29L4" → "UBER TRIP"), while keeping at least one merchant token.
  const tokens = s.split(' ').filter(Boolean);
  let strippedCode = false;
  while (tokens.length > 1 && isReferenceCodeToken(tokens[tokens.length - 1])) {
    tokens.pop();
    strippedCode = true;
  }
  if (strippedCode) {
    while (tokens.length > 1 && (TRAILING_REF_MARKERS.has(tokens[tokens.length - 1]) || tokens[tokens.length - 1] === 'STORE')) {
      tokens.pop();
    }
  } else if (tokens.length > 1 && tokens[tokens.length - 1] === 'STORE') {
    tokens.pop();
  }

  // Trailing corporate suffixes merge variants of the same business.
  while (tokens.length > 1 && CORPORATE_SUFFIXES.has(tokens[tokens.length - 1])) {
    tokens.pop();
  }
  s = tokens.join(' ');

  if (!s || s.length < 2) return null;
  return s;
}

/**
 * The memory key for a statement row: normalize the guessed payee when one
 * exists, otherwise normalize the raw description directly (guessPayee
 * returns null for bank-fee style rows, whose descriptions ARE the payee
 * for history purposes — "MONTHLY PLAN FEE" is a perfectly good key).
 */
export function payeeKeyFor(description: string, payeeGuess?: string | null): string | null {
  const fromGuess = normalizePayeeName(payeeGuess ?? guessPayee(description));
  if (fromGuess) return fromGuess;
  return normalizePayeeName(description);
}

/** Human-readable payee for reason strings ("Petro-Canada", "Shell"). */
export function payeeDisplayName(payeeKey: string, payeeGuess?: string | null): string {
  if (payeeGuess && normalizePayeeName(payeeGuess) === payeeKey) return payeeGuess;
  return titleCasePayee(payeeKey.toLowerCase());
}
