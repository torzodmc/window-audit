export class WindowAuditError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class UnsupportedVersionError extends WindowAuditError {
  constructor(version: string, detail?: string) {
    super(
      'UNSUPPORTED_VERSION',
      `window-audit supports Minecraft 1.20+ (state-ID protocol); got ${version}${detail ? `: ${detail}` : ''}`,
    );
  }
}

export class ProtocolError extends WindowAuditError {
  constructor(code: string, message: string) {
    super(code, message);
  }
}

export class AuditClosedError extends WindowAuditError {
  constructor() {
    super('AUDIT_CLOSED', 'window audit has ended; further ingestion is not allowed');
  }
}

export class WaitForTimeoutError extends WindowAuditError {
  constructor(timeoutMs: number) {
    super('WAIT_FOR_TIMEOUT', `waitFor timed out after ${timeoutMs}ms`);
  }
}

export class ReplayVersionMismatchError extends WindowAuditError {
  constructor(requested: string, headerVersion: string) {
    super(
      'REPLAY_VERSION_MISMATCH',
      `requested replay version ${requested} does not match journal version ${headerVersion}`,
    );
  }
}

export class ReplayError extends WindowAuditError {
  constructor(code: string, message: string) {
    super(code, message);
  }
}
