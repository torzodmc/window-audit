/**
 * Errors thrown by the protocol package. Codes are stable and safe to switch on.
 */
export class ProtocolError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

/**
 * Thrown when a version is unknown, below 1.20 (protocol 763), or does not
 * expose the state-ID packet shape this package relies on.
 */
export class UnsupportedVersionError extends ProtocolError {
  constructor(message: string) {
    super('UNSUPPORTED_VERSION', message);
    this.name = 'UnsupportedVersionError';
  }
}
