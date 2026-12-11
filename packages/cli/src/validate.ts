import { type ValidationReport, validateJournal } from '@window-audit/journal';
import type { CliIo } from './inspect.js';
import { resolveJournalInput } from './paths.js';

export interface ValidateOptions {
  paths: string[];
  json?: boolean;
}

interface ValidateSummary {
  journal: string;
  ok: boolean;
  records: number;
  warnings: Array<{ file?: string; line?: number; code: string; message: string }>;
  errors: Array<{ file?: string; line?: number; code: string; message: string }>;
}

function location(entry: { file?: string; line?: number }, fallback: string): string {
  const file = entry.file ?? fallback;
  return entry.line === undefined ? file : `${file}:${entry.line}`;
}

export async function validateCommand(options: ValidateOptions, io: CliIo): Promise<number> {
  const summaries: ValidateSummary[] = [];
  for (const path of options.paths) {
    let report: ValidationReport;
    try {
      report = await validateJournal(await resolveJournalInput(path));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const summary: ValidateSummary = {
        journal: path,
        ok: false,
        records: 0,
        warnings: [],
        errors: [{ file: path, code: 'JOURNAL_READ_ERROR', message }],
      };
      summaries.push(summary);
      if (!options.json) {
        io.out(`# journal ${path}`);
        io.out('failed  0 records, 1 error');
        io.out(`${path}: JOURNAL_READ_ERROR ${message}`);
      }
      continue;
    }
    const summary: ValidateSummary = {
      journal: path,
      ok: report.ok,
      records: report.records,
      warnings: report.warnings,
      errors: report.errors,
    };
    summaries.push(summary);
    if (!options.json) {
      io.out(`# journal ${path}`);
      if (report.ok) {
        io.out(
          `ok  ${report.records} records, ${report.warnings.length} warning${
            report.warnings.length === 1 ? '' : 's'
          }`,
        );
      } else {
        io.out(
          `failed  ${report.records} records, ${report.errors.length} error${
            report.errors.length === 1 ? '' : 's'
          }`,
        );
      }
      for (const warning of report.warnings) {
        io.out(`${location(warning, path)}: ${warning.code} ${warning.message}`);
      }
      for (const error of report.errors) {
        io.out(`${location(error, path)}: ${error.code} ${error.message}`);
      }
    }
  }

  if (options.json) {
    io.out(JSON.stringify({ schema: 'window-audit.validate/1', journals: summaries }, null, 2));
  }

  return summaries.every((summary) => summary.ok) ? 0 : 3;
}
