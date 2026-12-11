/** Errors thrown by the proxy. Codes are stable and safe to switch on. */
export type ProxyErrorCode =
  | 'CONFIG_INVALID'
  | 'AUTH_UNSUPPORTED'
  | 'AUTH_REQUIRED'
  | 'REMOTE_LISTEN_FORBIDDEN'
  | 'SESSION_LIMIT'
  | 'ALREADY_STARTED'
  | 'NOT_STARTED'
  | 'LISTEN_FAILED'
  | 'RULES_LOAD_FAILED'
  | 'SCRIPT_LOAD_FAILED';

export class ProxyError extends Error {
  readonly code: ProxyErrorCode;
  readonly detail: unknown;

  constructor(code: ProxyErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = 'ProxyError';
    this.code = code;
    this.detail = detail;
  }
}

/** @internal Runtime failures that should close a single session. */
export class SessionError extends Error {
  readonly detail: unknown;

  constructor(message: string, detail?: unknown) {
    super(message);
    this.name = 'SessionError';
    this.detail = detail;
  }
}
