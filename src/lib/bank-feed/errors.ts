// Safe error classification for bank-feed sync runs.
//
// Maps Plaid, network, Prisma, and configuration errors into fixed safe codes
// and user-facing messages. Never copies raw provider error messages, tokens,
// bank credentials, stack traces, or client transaction details into stored
// sync-run errors, API responses, audit logs, or UI alerts.

export type SyncErrorCode =
  | 'PLAID_ITEM_LOGIN_REQUIRED'
  | 'PLAID_PRODUCT_NOT_READY'
  | 'PLAID_RATE_LIMIT'
  | 'PLAID_INSTITUTION_ERROR'
  | 'PLAID_INVALID_CURSOR'
  | 'PLAID_API_ERROR'
  | 'PLAID_TIMEOUT'
  | 'PLAID_NETWORK_ERROR'
  | 'PLAID_CONFIG_ERROR'
  | 'DB_TX_TIMEOUT'
  | 'DB_CONSTRAINT_ERROR'
  | 'DB_ERROR'
  | 'TOKEN_DECRYPT_ERROR'
  | 'CONNECTION_REVOKED'
  | 'SYNC_TIME_BUDGET'
  | 'SYNC_UNKNOWN_ERROR';

export interface ClassifiedSyncError {
  code: SyncErrorCode;
  userMessage: string;
  providerCode?: string;
  prismaCode?: string;
  httpStatus?: number;
  /** Safe P2002 constraint target: field/constraint names only, never values. */
  constraintTarget?: string;
}

export class SyncBudgetError extends Error {
  readonly code: SyncErrorCode = 'SYNC_TIME_BUDGET';
  constructor(message = 'Sync exceeded time budget before committing a page.') {
    super(message);
    this.name = 'SyncBudgetError';
  }
}

const SAFE_ENUM_CODE_RE = /^[A-Z0-9_]{2,64}$/;
const PRISMA_CODE_RE = /^P\d{4}$/;
// P2002 meta.target parts are surfaced only if they are plain schema
// identifiers — never values, never arbitrary strings.
const SAFE_CONSTRAINT_TARGET_RE = /^[A-Za-z0-9_]{1,64}$/;

function sanitizeEnumCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_ENUM_CODE_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeHttpStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  return undefined;
}

export function classifySyncError(error: unknown): ClassifiedSyncError {
  const err = error as Record<string, any> | null | undefined;
  const rawMessage = typeof err?.message === 'string' ? err.message : '';
  const errName = typeof err?.name === 'string' ? err.name : '';

  // 1. Explicit internal time-budget error (hit before committing any page).
  if (error instanceof SyncBudgetError || err?.code === 'SYNC_TIME_BUDGET') {
    return {
      code: 'SYNC_TIME_BUDGET',
      userMessage: 'Sync reached the request time limit before committing a page (SYNC_TIME_BUDGET). Retry Sync now.',
    };
  }

  // 2. Plaid API response errors (Axios response.data.error_code / error_type).
  const responseData = err?.response?.data as Record<string, any> | undefined;
  const providerCode = sanitizeEnumCode(responseData?.error_code);
  const providerType = sanitizeEnumCode(responseData?.error_type);
  const httpStatus = sanitizeHttpStatus(err?.response?.status);

  if (providerCode || providerType) {
    if (
      providerCode === 'ITEM_LOGIN_REQUIRED' ||
      providerCode === 'ITEM_LOCKED' ||
      providerCode === 'USER_SETUP_REQUIRED' ||
      providerCode === 'PENDING_EXPIRATION'
    ) {
      return {
        code: 'PLAID_ITEM_LOGIN_REQUIRED',
        providerCode,
        httpStatus,
        userMessage: 'Bank connection needs to be reconnected (PLAID_ITEM_LOGIN_REQUIRED). Use Reconnect to refresh consent.',
      };
    }
    if (providerCode === 'PRODUCT_NOT_READY') {
      return {
        code: 'PLAID_PRODUCT_NOT_READY',
        providerCode,
        httpStatus,
        userMessage: 'Your bank is still preparing transaction history (PLAID_PRODUCT_NOT_READY). Retry Sync now in a few minutes.',
      };
    }
    // Only these three codes may trigger pagination restart in sync.ts.
    // TRANSACTIONS_SYNC_ITEM_LIMIT_EXCEEDED deliberately falls through to
    // PLAID_API_ERROR: Plaid forbids restarting from an empty cursor for it.
    if (
      providerCode === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' ||
      providerCode === 'TRANSACTIONS_SYNC_INVALID_CURSOR' ||
      providerCode === 'INVALID_CURSOR'
    ) {
      return {
        code: 'PLAID_INVALID_CURSOR',
        providerCode,
        httpStatus,
        userMessage: 'Bank data changed during pagination (PLAID_INVALID_CURSOR). Committed pages were kept; retry Sync now to restart pagination safely.',
      };
    }
    if (providerCode === 'RATE_LIMIT_EXCEEDED' || providerType === 'RATE_LIMIT_EXCEEDED' || httpStatus === 429) {
      return {
        code: 'PLAID_RATE_LIMIT',
        providerCode,
        httpStatus,
        userMessage: 'Bank feed rate limit reached (PLAID_RATE_LIMIT). Wait a minute and retry Sync now.',
      };
    }
    if (
      providerType === 'INSTITUTION_ERROR' ||
      providerCode === 'INSTITUTION_DOWN' ||
      providerCode === 'INSTITUTION_NOT_RESPONDING' ||
      providerCode === 'INSTITUTION_ERROR' ||
      providerCode === 'INTERNAL_SERVER_ERROR'
    ) {
      return {
        code: 'PLAID_INSTITUTION_ERROR',
        providerCode,
        httpStatus,
        userMessage: 'Bank provider is temporarily unavailable (PLAID_INSTITUTION_ERROR). Retry Sync now shortly.',
      };
    }
    const detailCode = providerCode ? `PLAID_API_ERROR:${providerCode}` : 'PLAID_API_ERROR';
    return {
      code: 'PLAID_API_ERROR',
      providerCode,
      httpStatus,
      userMessage: `Bank provider returned an error (${detailCode}). Committed pages were kept; retry or contact support.`,
    };
  }

  if (httpStatus === 429) {
    return {
      code: 'PLAID_RATE_LIMIT',
      httpStatus,
      userMessage: 'Bank feed rate limit reached (PLAID_RATE_LIMIT). Wait a minute and retry Sync now.',
    };
  }

  if (httpStatus && httpStatus >= 500) {
    return {
      code: 'PLAID_INSTITUTION_ERROR',
      httpStatus,
      userMessage: 'Bank provider is temporarily unavailable (PLAID_INSTITUTION_ERROR). Retry Sync now shortly.',
    };
  }

  if (httpStatus && httpStatus >= 400) {
    return {
      code: 'PLAID_API_ERROR',
      httpStatus,
      userMessage: `Bank provider rejected the sync request (PLAID_API_ERROR:${httpStatus}). Retry or contact support.`,
    };
  }

  // 3. Axios / network timeouts and transport failures.
  const errCode = typeof err?.code === 'string' ? err.code : '';
  if (
    errCode === 'ECONNABORTED' ||
    errCode === 'ETIMEDOUT' ||
    /timeout of \d+ms exceeded/i.test(rawMessage)
  ) {
    return {
      code: 'PLAID_TIMEOUT',
      userMessage: 'Bank provider request timed out (PLAID_TIMEOUT). Committed pages were kept; retry Sync now.',
    };
  }

  if (
    errCode === 'ECONNRESET' ||
    errCode === 'ENOTFOUND' ||
    errCode === 'EAI_AGAIN' ||
    errCode === 'ECONNREFUSED' ||
    errCode === 'ERR_NETWORK'
  ) {
    return {
      code: 'PLAID_NETWORK_ERROR',
      userMessage: 'Could not reach the bank provider (PLAID_NETWORK_ERROR). Retry Sync now.',
    };
  }

  // 4. Prisma / database errors.
  const prismaCode = PRISMA_CODE_RE.test(errCode) ? errCode : undefined;
  if (prismaCode === 'P2028' || prismaCode === 'P1008' || prismaCode === 'P2024' || /transaction already closed/i.test(rawMessage)) {
    return {
      code: 'DB_TX_TIMEOUT',
      prismaCode,
      userMessage: 'Sync batch timed out while saving transactions (DB_TX_TIMEOUT). Committed pages were kept; retry Sync now.',
    };
  }

  if (prismaCode === 'P2002' || prismaCode === 'P2003' || prismaCode === 'P2025') {
    // Prisma P2002 meta.target names the violated fields/constraint.
    // Field names are safe to surface and identify the exact unique.
    const rawTarget = err?.meta?.target;
    const targetParts = (Array.isArray(rawTarget) ? rawTarget : [rawTarget])
      .filter((v: unknown): v is string => typeof v === 'string' && SAFE_CONSTRAINT_TARGET_RE.test(v));
    const constraintTarget = targetParts.length ? targetParts.join('+') : undefined;
    return {
      code: 'DB_CONSTRAINT_ERROR',
      prismaCode,
      ...(constraintTarget ? { constraintTarget } : {}),
      userMessage: `Database constraint error during sync (DB_CONSTRAINT_ERROR:${prismaCode}${constraintTarget ? `:${constraintTarget}` : ''}). Committed pages were kept; contact support if retries fail.`,
    };
  }

  if (prismaCode || errName.startsWith('PrismaClient')) {
    return {
      code: 'DB_ERROR',
      prismaCode,
      userMessage: 'Database error during sync (DB_ERROR). Committed pages were kept; retry Sync now.',
    };
  }

  // 5. Local configuration, decryption, and connection-state errors.
  if (
    /Plaid credentials|PLAID_SECRET_PRODUCTION|Unsupported Plaid environment|Production must use Plaid production|Plaid callback/i.test(
      rawMessage,
    )
  ) {
    return {
      code: 'PLAID_CONFIG_ERROR',
      userMessage: 'Bank feed provider configuration is incomplete (PLAID_CONFIG_ERROR). Contact support.',
    };
  }

  if (
    /BANK_FEED_KEK|Unsupported state or unable to authenticate data|Invalid encrypted token|decrypt/i.test(
      rawMessage,
    )
  ) {
    return {
      code: 'TOKEN_DECRYPT_ERROR',
      userMessage: 'Could not unlock bank connection credentials (TOKEN_DECRYPT_ERROR). Reconnect the bank or contact support.',
    };
  }

  if (/Connection is revoked/i.test(rawMessage)) {
    return {
      code: 'CONNECTION_REVOKED',
      userMessage: 'Bank connection is revoked (CONNECTION_REVOKED). Reconnect the bank to resume syncing.',
    };
  }

  // 6. Fallback — never echo arbitrary raw messages.
  return {
    code: 'SYNC_UNKNOWN_ERROR',
    userMessage: 'Sync failed (SYNC_UNKNOWN_ERROR); committed pages and cursor kept, resume on retry.',
  };
}
