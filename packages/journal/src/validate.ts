import { promises as fs } from 'node:fs';
import { JournalError, JournalReadError } from './errors.js';
import { type JournalWarning, type ReadJournalOptions, readJournal } from './reader.js';
import type { JournalHeader } from './schema.js';

export interface ValidationReport {
  ok: boolean;
  header: JournalHeader | null;
  records: number;
  warnings: JournalWarning[];
  errors: JournalWarning[];
}

function errorFromException(error: unknown, path: string): JournalWarning {
  if (error instanceof JournalReadError) {
    return {
      file: error.file ?? path,
      line: error.line,
      code: error.code,
      message: error.message,
    };
  }
  if (error instanceof JournalError) {
    return { file: path, code: error.code, message: error.message };
  }
  return {
    file: path,
    code: 'JOURNAL_READ_ERROR',
    message: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Validate a journal file or directory without throwing for bad content.
 * A missing top-level path still throws JournalReadError.
 */
export async function validateJournal(
  path: string,
  opts?: ReadJournalOptions,
): Promise<ValidationReport> {
  try {
    await fs.stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new JournalReadError('JOURNAL_FILE_MISSING', `Journal not found: ${path}`, path);
    }
    throw new JournalReadError(
      'JOURNAL_READ_ERROR',
      `Cannot access journal ${path}: ${error instanceof Error ? error.message : String(error)}`,
      path,
    );
  }

  const warnings: JournalWarning[] = [];
  const errors: JournalWarning[] = [];

  try {
    const result = await readJournal(path, { ...opts, strict: false });
    for (const warning of result.warnings) {
      if (warning.code === 'JOURNAL_TIME_JITTER') warnings.push(warning);
      else errors.push(warning);
    }
    return {
      ok: errors.length === 0,
      header: result.header,
      records: result.records.length,
      warnings,
      errors,
    };
  } catch (error) {
    const failure = errorFromException(error, path);
    return {
      ok: false,
      header: null,
      records: 0,
      warnings,
      errors: [failure],
    };
  }
}
