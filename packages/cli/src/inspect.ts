import {
  type ClickSentEvent,
  type ClickSettledEvent,
  type GhostEvent,
  type ReplayResult,
  type ResyncEvent,
  replayJournal,
  type SlotUpdateEvent,
  WindowAudit,
  type WindowAuditEvents,
  type WindowCloseEvent,
  type WindowOpenEvent,
  type WindowSnapshot,
} from '@window-audit/core';
import { type JournalWarning, readJournal, stableStringify } from '@window-audit/journal';
import {
  colorEnabled,
  createPalette,
  formatItem,
  formatSeconds,
  formatTime,
  formatTitle,
  formatWindowType,
  type Palette,
} from './format.js';
import { resolveJournalInput } from './paths.js';

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

export interface InspectOptions {
  paths: string[];
  window?: number;
  json?: boolean;
  jsonl?: boolean;
  follow?: boolean;
  prediction?: 'packet' | 'off';
  timeoutMs?: number;
  color?: boolean;
  showPackets?: boolean;
  strict?: boolean;
}

interface TimelineEntry {
  at: number;
  windowId?: number;
  lines: string[];
}

interface JournalSummary {
  journal: string;
  header: unknown;
  warnings: JournalWarning[];
  windows: unknown[];
  pending: unknown[];
  resyncs: unknown[];
  ghosts: unknown[];
  stats: unknown;
  diagnostics: unknown;
}

const EVENT_LABEL: Record<string, string> = {
  windowOpen: 'OPEN',
  windowClose: 'CLOSE',
  slotUpdate: 'SLOT',
  clickSent: 'CLICK',
  clickSettled: 'SETTLED',
  resync: 'RESYNC',
  ghost: 'GHOST',
};

function tag(label: string): string {
  return label.padEnd(8);
}

function outcomeColor(palette: Palette, outcome: string): (text: string) => string {
  switch (outcome) {
    case 'accepted':
      return palette.green;
    case 'resynced':
      return palette.magenta;
    case 'ignored':
    case 'timed-out':
    case 'abandoned':
      return palette.yellow;
    default:
      return palette.dim;
  }
}

function fmtPrediction(
  prediction: ClickSentEvent['prediction'],
  version: string,
  palette: Palette,
): string {
  if (!prediction) return 'predict (none)';
  const parts = prediction.changedSlots.map(
    (change) => `slot ${change.slot}: ${formatItem(change.item, version, palette)}`,
  );
  if (prediction.cursor !== undefined) {
    parts.push(`cursor -> ${formatItem(prediction.cursor, version, palette)}`);
  }
  return parts.length === 0 ? 'predict (empty)' : `predict ${parts.join(', ')}`;
}

function renderOpen(event: WindowOpenEvent, version: string, palette: Palette): TimelineEntry {
  const state = event.stateId === null ? '?' : String(event.stateId);
  return {
    at: event.at,
    windowId: event.windowId,
    lines: [
      `${tag('OPEN')}${palette.green(`#${event.windowId}`)} ${formatWindowType(
        event.type,
      )} ${formatTitle(event.title, event.titleRaw)} slots=${event.slotCount} state=${state}`,
    ],
  };
}

function renderClose(event: WindowCloseEvent, palette: Palette): TimelineEntry {
  return {
    at: event.at,
    windowId: event.windowId,
    lines: [`${tag('CLOSE')}${palette.dim(`#${event.windowId} ${event.reason}`)}`],
  };
}

function renderSlot(event: SlotUpdateEvent, version: string, palette: Palette): TimelineEntry {
  return {
    at: event.at,
    windowId: event.windowId,
    lines: [
      `${tag('SLOT')}#${event.windowId} ${event.slot}: ${formatItem(
        event.previous,
        version,
        palette,
      )} -> ${formatItem(event.item, version, palette)} (${event.source})`,
    ],
  };
}

function renderClick(event: ClickSentEvent, version: string, palette: Palette): TimelineEntry {
  const button = event.button === 1 ? 'R' : event.button === 0 ? 'L' : String(event.button);
  const state = event.stateIdAtSend === null ? '?' : String(event.stateIdAtSend);
  const lines = [
    `${tag('CLICK')}${palette.bold(event.pendingId)} #${event.windowId} slot=${event.slot} btn=${button} mode=${event.mode} state=${state}`,
    fmtPrediction(event.prediction, version, palette),
  ];
  return { at: event.at, windowId: event.windowId, lines };
}

function renderSettled(event: ClickSettledEvent, palette: Palette): TimelineEntry {
  const paint = outcomeColor(palette, event.outcome);
  const evidence = event.evidence ?? 'no-evidence';
  return {
    at: event.at,
    windowId: event.windowId,
    lines: [
      `${tag('SETTLED')}${event.pendingId} ${paint(event.outcome)} (${evidence}, +${Math.round(
        event.latencyMs,
      )}ms, ${event.confidence})`,
    ],
  };
}

function renderResync(event: ResyncEvent, version: string, palette: Palette): TimelineEntry {
  const causes = event.causes.join(',') || 'unknown';
  const lines = [
    `${tag('RESYNC')}${palette.magenta(`#${event.windowId}`)} causes=${causes} changed=${
      event.diff.changedCount
    } state ${event.stateBefore ?? '?'} -> ${event.stateAfter ?? '?'}`,
  ];
  for (const change of event.diff.slots.slice(0, 20)) {
    lines.push(
      `slot ${change.slot}: ${formatItem(change.before, version, palette)} -> ${formatItem(
        change.after,
        version,
        palette,
      )}`,
    );
  }
  if (event.diff.slots.length > 20) {
    lines.push(`... ${event.diff.slots.length - 20} more changed slots`);
  }
  if (event.diff.cursor) {
    lines.push(
      `cursor: ${formatItem(event.diff.cursor.before, version, palette)} -> ${formatItem(
        event.diff.cursor.after,
        version,
        palette,
      )}`,
    );
  }
  return { at: event.at, windowId: event.windowId, lines };
}

function renderGhost(event: GhostEvent, version: string, palette: Palette): TimelineEntry {
  if (event.state === 'resolved') {
    return {
      at: event.at,
      windowId: event.windowId,
      lines: [
        `${tag('GHOST')}${event.ghostId} ${palette.cyan('resolved')} (${
          event.resolvedBy ?? 'unknown'
        })`,
      ],
    };
  }
  return {
    at: event.at,
    windowId: event.windowId,
    lines: [
      `${tag('GHOST')}${event.ghostId} ${palette.cyan(event.state)} client=${formatItem(
        event.clientItem,
        version,
        palette,
      )} server=${formatItem(event.serverItem, version, palette)} culprits=${
        event.culpritPendingIds.join(',') || '-'
      }`,
    ],
  };
}

export function renderEvent(
  name: string,
  payload: unknown,
  version: string,
  palette: Palette,
): TimelineEntry | null {
  switch (name) {
    case 'windowOpen':
      return renderOpen(payload as WindowOpenEvent, version, palette);
    case 'windowClose':
      return renderClose(payload as WindowCloseEvent, palette);
    case 'slotUpdate':
      return renderSlot(payload as SlotUpdateEvent, version, palette);
    case 'clickSent':
      return renderClick(payload as ClickSentEvent, version, palette);
    case 'clickSettled':
      return renderSettled(payload as ClickSettledEvent, palette);
    case 'resync':
      return renderResync(payload as ResyncEvent, version, palette);
    case 'ghost':
      return renderGhost(payload as GhostEvent, version, palette);
    default:
      return null;
  }
}

function printEntry(io: CliIo, entry: TimelineEntry, palette: Palette): void {
  const [first, ...rest] = entry.lines;
  io.out(`[${formatTime(entry.at)}] ${first ?? ''}`);
  for (const line of rest) io.out(`            ${palette.dim(line)}`);
}

function summaryLine(stats: ReturnType<WindowAudit['stats']>): string {
  const outcomes = stats.byOutcome;
  const extras: string[] = [];
  for (const outcome of ['ignored', 'timed-out', 'resynced', 'abandoned'] as const) {
    if ((outcomes[outcome] ?? 0) > 0) extras.push(`${outcome}=${outcomes[outcome]}`);
  }
  return [
    `windows=${stats.windowsOpened}`,
    `clicks=${stats.clicksSent}`,
    `accepted=${outcomes.accepted ?? 0}`,
    ...extras,
    `resyncs=${stats.resyncs}`,
    `ghosts=${stats.ghostsOpened}/${stats.ghostsResolved}`,
    `diagnostics=${stats.diagnostics}`,
  ].join(' ');
}

function summaryFromResult(path: string, result: ReplayResult, window?: number): JournalSummary {
  const windows = (result.audit.windows() as unknown as Array<{ id: number }>)
    .filter((entry) => window === undefined || entry.id === window)
    .filter((entry) => window !== undefined || entry.id !== 0);
  return {
    journal: path,
    header: result.header,
    warnings: result.warnings,
    windows,
    pending: result.audit.pending(window),
    resyncs: result.audit.resyncs(window),
    ghosts: result.audit.ghosts(window, { includeResolved: true }),
    stats: result.audit.stats(),
    diagnostics: result.audit.diagnostics(),
  };
}

async function inspectOne(
  path: string,
  opts: InspectOptions,
  io: CliIo,
  palette: Palette,
): Promise<JournalSummary> {
  const input = await resolveJournalInput(path);
  const version = (await readJournal(input, { strict: false })).header.minecraftVersion;
  const entries: TimelineEntry[] = [];
  const result = await replayJournal(input, {
    pendingTimeoutMs: opts.timeoutMs,
    prediction: opts.prediction,
    strict: opts.strict,
    onRecord: (record) => {
      if (!opts.showPackets || record.type !== 'packet') return;
      const data = record.data as { windowId?: unknown } | null;
      const windowId = data && typeof data.windowId === 'number' ? data.windowId : undefined;
      if (opts.window !== undefined && windowId !== opts.window) return;
      entries.push({
        at: record.t,
        windowId,
        lines: [
          `${tag('PKT')}${record.dir} ${record.name}${record.seq > 0 ? ` seq=${record.seq}` : ''}`,
        ],
      });
    },
    onEvent: (name, payload) => {
      const entry = renderEvent(name, payload, version, palette);
      if (!entry) return;
      if (opts.window !== undefined && entry.windowId !== opts.window) return;
      entries.push(entry);
    },
  });
  entries.sort((a, b) => a.at - b.at);

  if (!opts.json && !opts.jsonl) {
    io.out(palette.dim(`# journal  ${path}`));
    io.out(
      palette.dim(
        `# version  ${result.header.minecraftVersion} (${result.header.protocolVersion})  generator ${result.header.generator.name} ${result.header.generator.version}`,
      ),
    );
    io.out(
      palette.dim(
        `# range    ${formatSeconds(0)} .. ${formatSeconds(result.durationMs)}   ${
          result.recordsProcessed
        } records   ${result.warnings.length} warnings`,
      ),
    );
    io.out('');
    for (const entry of entries) printEntry(io, entry, palette);
    io.out('');
    io.out(palette.dim(`# summary  ${summaryLine(result.audit.stats())}`));
  } else if (opts.jsonl) {
    for (const entry of entries) {
      io.out(
        stableStringify({
          schema: 'window-audit.inspect-event/1',
          journal: path,
          event: entry.lines[0],
          detail: entry.lines.slice(1),
          at: entry.at,
          windowId: entry.windowId,
        }),
      );
    }
    io.out(
      stableStringify({
        schema: 'window-audit.inspect-summary/1',
        ...summaryFromResult(path, result, opts.window),
      }),
    );
  }
  return summaryFromResult(path, result, opts.window);
}

async function inspectFollow(
  path: string,
  opts: InspectOptions,
  io: CliIo,
  palette: Palette,
): Promise<number> {
  if (opts.json || opts.jsonl) {
    io.err('error: --follow cannot be combined with --json or --jsonl');
    return 2;
  }
  let lastSeq = 0;
  let headerPrinted = false;
  let audit: WindowAudit | null = null;
  let version = '';
  let firstT: number | null = null;
  let stopped = false;
  let recordsSeen = 0;
  let warnings = 0;

  const followPath = await resolveJournalInput(path);

  const onSignal = (): void => {
    stopped = true;
  };
  process.once('SIGINT', onSignal);

  const handle = (record: Awaited<ReturnType<typeof readJournal>>['records'][number]): void => {
    if (record.seq <= lastSeq) return;
    lastSeq = record.seq;
    recordsSeen += 1;
    if (firstT === null) firstT = record.t;
    if (record.type === 'packet') {
      if (opts.showPackets) {
        const data = record.data as { windowId?: unknown } | null;
        const windowId = data && typeof data.windowId === 'number' ? data.windowId : undefined;
        if (opts.window === undefined || windowId === opts.window) {
          printEntry(
            io,
            {
              at: record.t,
              windowId,
              lines: [`${tag('PKT')}${record.dir} ${record.name} seq=${record.seq}`],
            },
            palette,
          );
        }
      }
      audit?.ingestRaw(record.name, record.data, {
        dir: record.dir,
        seq: record.seq,
        t: record.t,
      });
      return;
    }
    if (record.type === 'marker') {
      if (opts.window !== undefined) return;
      printEntry(
        io,
        {
          at: record.t,
          lines: [`${tag('MARK')}${record.label}`],
        },
        palette,
      );
      return;
    }
    if (record.type === 'session' && (record.action === 'close' || record.action === 'error')) {
      audit?.end(record.action === 'error' ? 'session-error' : 'session-close');
      stopped = true;
    }
  };

  try {
    while (!stopped) {
      let records: Awaited<ReturnType<typeof readJournal>>['records'] | undefined;
      try {
        const read = await readJournal(followPath, { strict: false });
        warnings = read.warnings.length;
        records = read.records;
        if (!headerPrinted) {
          headerPrinted = true;
          version = read.header.minecraftVersion;
          audit = new WindowAudit({
            version,
            pendingTimeoutMs: opts.timeoutMs,
            prediction: opts.prediction,
            timers: 'real',
          });
          audit.on('windowOpen', (payload) => {
            const entry = renderEvent('windowOpen', payload, version, palette);
            if (entry && (opts.window === undefined || entry.windowId === opts.window)) {
              printEntry(io, entry, palette);
            }
          });
          audit.on('windowClose', (payload) => {
            const entry = renderEvent('windowClose', payload, version, palette);
            if (entry && (opts.window === undefined || entry.windowId === opts.window)) {
              printEntry(io, entry, palette);
            }
          });
          const forward =
            <K extends keyof WindowAuditEvents>(name: K) =>
            (payload: WindowAuditEvents[K]): void => {
              const entry = renderEvent(name, payload, version, palette);
              if (entry && (opts.window === undefined || entry.windowId === opts.window)) {
                printEntry(io, entry, palette);
              }
            };
          audit.on('slotUpdate', forward('slotUpdate'));
          audit.on('clickSent', forward('clickSent'));
          audit.on('clickSettled', forward('clickSettled'));
          audit.on('resync', forward('resync'));
          audit.on('ghost', forward('ghost'));
          io.out(palette.dim(`# journal  ${path}`));
          io.out(
            palette.dim(
              `# version  ${version} (${read.header.protocolVersion})  following; Ctrl-C to stop`,
            ),
          );
          io.out('');
        }
      } catch (error) {
        if (!headerPrinted) {
          io.err(
            palette.dim(
              `# waiting for journal ${path}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ),
          );
        }
      }
      if (records) {
        for (const record of records) handle(record);
      }
      if (!stopped) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    audit?.end('inspect-follow-end');
  }

  if (firstT !== null && recordsSeen > 0) {
    io.out('');
    io.out(
      palette.dim(
        `# summary  ${audit ? summaryLine(audit.stats()) : 'no records'}${
          warnings > 0 ? ` warnings=${warnings}` : ''
        }`,
      ),
    );
  }
  return 0;
}

export async function inspectCommand(opts: InspectOptions, io: CliIo): Promise<number> {
  const palette = createPalette(opts.color === false ? false : colorEnabled(false));
  if (opts.follow) {
    if (opts.paths.length !== 1) {
      io.err('error: --follow requires exactly one journal path');
      return 2;
    }
    return inspectFollow(opts.paths[0]!, opts, io, palette);
  }

  const summaries: JournalSummary[] = [];
  for (const path of opts.paths) {
    try {
      summaries.push(await inspectOne(path, opts, io, palette));
    } catch (error) {
      io.err(`error: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  if (opts.json) {
    if (summaries.length === 1) {
      io.out(stableStringify({ schema: 'window-audit.inspect/1', ...summaries[0]! }));
    } else {
      io.out(stableStringify({ schema: 'window-audit.inspect/1', journals: summaries }));
    }
  }
  return 0;
}
