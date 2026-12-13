/**
 * Errors thrown by the mutator and rule engine. Codes are stable and safe to
 * switch on.
 */
export type MutatorErrorCode =
  | 'WINDOW_NOT_OPEN'
  | 'WINDOW_AMBIGUOUS'
  | 'SLOT_OUT_OF_RANGE'
  | 'INVALID_MODE'
  | 'INVALID_DRAG'
  | 'UNRESOLVED_PENDING'
  | 'RATE_LIMITED'
  | 'NO_TRANSPORT'
  | 'STALE_STATE'
  | 'UNSUPPORTED_VERSION'
  | 'RULE_INVALID'
  | 'RULE_APPLY_FAILED';

export class MutatorError extends Error {
  readonly code: MutatorErrorCode;
  readonly detail: unknown;

  constructor(code: MutatorErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = 'MutatorError';
    this.code = code;
    this.detail = detail;
  }
}
