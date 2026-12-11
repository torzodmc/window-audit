import { Command, CommanderError, Option } from 'commander';
import { type CliIo, inspectCommand } from './inspect.js';
import { normalizeCommand } from './normalize.js';
import { proxyCommand } from './proxy.js';
import { replayCommand } from './replay.js';
import { validateCommand } from './validate.js';

export const CLI_VERSION = '0.1.0';

const defaultIo: CliIo = {
  out: (text) => {
    process.stdout.write(text + '\n');
  },
  err: (text) => {
    process.stderr.write(text + '\n');
  },
};

function intOption(value: string, label: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== value.trim()) {
    throw new Error(`${label} must be an integer, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

function numberOption(value: string, label: string): number {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${label} must be a number, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  let exitCode = 0;
  let verbose = false;

  const program = new Command();
  program
    .name('window-audit')
    .description('Semantic container/window analyzer for Minecraft 1.20+ journals')
    .version(CLI_VERSION)
    .option('--verbose', 'print stack traces for errors')
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.out(text.replace(/\n$/, '')),
      writeErr: (text) => io.err(text.replace(/\n$/, '')),
      outputError: (text, write) => write(text),
    });

  program
    .command('inspect')
    .description('render a semantic timeline for one or more journals')
    .argument('<journal...>', 'journal file or directory')
    .option('--window <id>', 'only show one window id')
    .option('--json', 'print a JSON summary')
    .option('--jsonl', 'print events as JSONL')
    .option('--follow', 'tail a live journal (200 ms poll)')
    .addOption(
      new Option('--prediction <mode>', 'prediction mode')
        .choices(['packet', 'off'])
        .default('packet'),
    )
    .option('--timeout <ms>', 'pending timeout in milliseconds', '3000')
    .option('--no-color', 'disable ANSI colors')
    .option('--show-packets', 'include raw packet names')
    .option('--no-strict', 'relax journal validation')
    .action(async (journals: string[], options: Record<string, unknown>, command: Command) => {
      verbose = Boolean(command.parent?.opts().verbose);
      const windowId =
        options.window === undefined ? undefined : intOption(String(options.window), '--window');
      const timeoutMs = intOption(String(options.timeout ?? 3000), '--timeout');
      if (timeoutMs <= 0) throw new Error('--timeout must be positive');
      exitCode = await inspectCommand(
        {
          paths: journals,
          window: windowId,
          json: Boolean(options.json),
          jsonl: Boolean(options.jsonl),
          follow: Boolean(options.follow),
          prediction: (options.prediction as 'packet' | 'off') ?? 'packet',
          timeoutMs,
          color: options.color !== false,
          showPackets: Boolean(options.showPackets),
          strict: options.strict !== false,
        },
        io,
      );
    });

  program
    .command('validate')
    .description('strictly validate journals (exit 3 on failure)')
    .argument('<journal...>', 'journal file or directory')
    .option('--json', 'print a JSON report')
    .action(async (journals: string[], options: Record<string, unknown>, command: Command) => {
      verbose = Boolean(command.parent?.opts().verbose);
      exitCode = await validateCommand({ paths: journals, json: Boolean(options.json) }, io);
    });

  program
    .command('normalize')
    .description('re-encode a journal with a different redaction level')
    .argument('<in>', 'input journal')
    .requiredOption('--out <file>', 'output .jsonl or .jsonl.gz file')
    .addOption(
      new Option('--redact <level>', 'redaction level')
        .choices(['default', 'strict'])
        .default('default'),
    )
    .action(async (input: string, options: Record<string, unknown>, command: Command) => {
      verbose = Boolean(command.parent?.opts().verbose);
      exitCode = await normalizeCommand(
        {
          input,
          out: String(options.out),
          redact: (options.redact as 'default' | 'strict') ?? 'default',
        },
        io,
      );
    });

  program
    .command('replay')
    .description('experimentally replay recorded clicks against a live server')
    .argument('<journal>', 'journal file or directory')
    .requiredOption('--host <host>', 'target server host')
    .requiredOption('--port <port>', 'target server port')
    .requiredOption('--username <name>', 'offline-mode username')
    .option('--speed <speed>', 'timing multiplier (1 = recorded delays, 0 = max rate)', '1')
    .option('--rules <file>', 'rules file applied to outgoing clicks')
    .option('--dry-run', 'print planned clicks without connecting')
    .option('--lenient', 'continue when the window shape does not match')
    .option('--timeout <ms>', 'settlement timeout in milliseconds', '5000')
    .action(async (journal: string, options: Record<string, unknown>, command: Command) => {
      verbose = Boolean(command.parent?.opts().verbose);
      exitCode = await replayCommand(
        {
          journal,
          host: String(options.host),
          port: intOption(String(options.port), '--port'),
          username: String(options.username),
          speed: numberOption(String(options.speed ?? 1), '--speed'),
          rulesFile: options.rules === undefined ? undefined : String(options.rules),
          dryRun: Boolean(options.dryRun),
          lenient: Boolean(options.lenient),
          timeoutMs: intOption(String(options.timeout ?? 5000), '--timeout'),
          verbose,
        },
        io,
      );
    });

  program
    .command('proxy')
    .description('run the recording proxy')
    .option('--config <file>', 'window-audit.config.json')
    .option('--listen <endpoint>', 'listen host:port (default 127.0.0.1:25566)')
    .option('--target <endpoint>', 'upstream host:port (default 127.0.0.1:25565)')
    .option('--version <version>', 'Minecraft version (1.20+)')
    .option('--journal <path>', 'journal output directory')
    .option('--rules <file>', 'rules file')
    .addOption(
      new Option('--recording <mode>', 'what to record').choices(['containers', 'all', 'off']),
    )
    .addOption(
      new Option('--redact <level>', 'journal redaction').choices(['none', 'default', 'strict']),
    )
    .option('--gzip', 'gzip journal files')
    .option('--allow-remote', 'allow a non-loopback listen address')
    .option('--max-sessions <n>', 'concurrent session limit')
    .action(async (options: Record<string, unknown>, command: Command) => {
      verbose = Boolean(command.parent?.opts().verbose);
      exitCode = await proxyCommand(
        {
          config: options.config === undefined ? undefined : String(options.config),
          listen: options.listen === undefined ? undefined : String(options.listen),
          target: options.target === undefined ? undefined : String(options.target),
          version: options.version === undefined ? undefined : String(options.version),
          journal: options.journal === undefined ? undefined : String(options.journal),
          rules: options.rules === undefined ? undefined : String(options.rules),
          recording: options.recording as 'containers' | 'all' | 'off' | undefined,
          redact: options.redact as 'none' | 'default' | 'strict' | undefined,
          gzip: options.gzip === undefined ? undefined : Boolean(options.gzip),
          allowRemote: options.allowRemote === undefined ? undefined : Boolean(options.allowRemote),
          maxSessions:
            options.maxSessions === undefined
              ? undefined
              : intOption(String(options.maxSessions), '--max-sessions'),
          verbose,
        },
        io,
      );
    });

  try {
    await program.parseAsync(argv, { from: 'user' });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (['commander.helpDisplayed', 'commander.version', 'commander.help'].includes(error.code)) {
        return 0;
      }
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.err(`error: ${message}`);
    if (verbose && error instanceof Error && error.stack) io.err(error.stack);
    return 1;
  }
}
