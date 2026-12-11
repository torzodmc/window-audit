/** Base class for all journal errors. `code` is stable and safe to switch on. */
export class JournalError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A journal could not be read or validated. `file`/`line` locate the problem. */
export class JournalReadError extends JournalError {
  file?: string;
  line?: number;

  constructor(code: string, message: string, file?: string, line?: number) {
    super(code, message);
    this.file = file;
    this.line = line;
  }
}

/** A journal could not be written. */
export class JournalWriteError extends JournalError {
  file?: string;

  constructor(code: string, message: string, file?: string) {
    super(code, message);
    this.file = file;
  }
}
