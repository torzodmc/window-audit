import {
  createJournalHeader,
  type JournalHeader,
  type JournalRecord,
  JournalWriter,
  type RedactionLevel,
} from '@window-audit/journal';
import {
  type ItemStack,
  type ProtocolCapabilities,
  resolveCapabilities,
  resolveLayout,
} from '@window-audit/protocol';
import { slots as buildSlots, encodeSlot, encodeSlots, menuId, nbtTitle } from './items.js';

export interface FixtureHeaderOptions {
  username?: string | null;
  notes?: string | null;
  remote?: string | null;
  local?: string | null;
  journalId?: string;
  createdAt?: string;
  recording?: 'containers' | 'all';
  direction?: 'both' | 'clientbound' | 'serverbound';
}

export interface OpenWindowInput {
  windowId: number;
  type: number | string;
  title?: string;
  at?: number;
}

export interface ContentInput {
  windowId: number;
  stateId: number;
  slots?: ReadonlyArray<ItemStack | null> | Record<number, ItemStack | null>;
  slotCount?: number;
  cursor?: ItemStack | null;
  at?: number;
}

export interface SetSlotInput {
  windowId: number;
  stateId: number;
  slot: number;
  item: ItemStack | null;
  at?: number;
}

export interface ClickInput {
  windowId: number;
  stateId?: number;
  slot: number;
  button?: number;
  mode?: number;
  changedSlots?: Array<{ location: number; item: ItemStack | null }>;
  cursorItem?: ItemStack | null;
  at?: number;
}

export interface FixtureWriteOptions {
  gzip?: boolean;
  redaction?: RedactionLevel;
}

const DEFAULT_CREATED_AT = '2026-01-01T00:00:00.000Z';

/**
 * Chainable synthetic journal builder. Timestamps default to +100 ms and `seq`
 * starts at 1, so generated fixtures are byte-for-byte deterministic.
 */
export class FixtureBuilder {
  readonly version: string;
  readonly capabilities: ProtocolCapabilities;
  private readonly records: JournalRecord[] = [];
  private readonly windowSlots = new Map<number, number>();
  private readonly windowState = new Map<number, number>();
  private headerOptions: FixtureHeaderOptions = {};
  private seq = 0;
  private lastT = -100;
  private nextT: number | null = null;

  constructor(version: string) {
    this.version = version;
    this.capabilities = resolveCapabilities(version);
  }

  header(options: FixtureHeaderOptions): this {
    this.headerOptions = { ...this.headerOptions, ...options };
    return this;
  }

  /** Set the exact timestamp of the next record. */
  at(t: number): this {
    this.nextT = t;
    return this;
  }

  private stamp(at?: number): { seq: number; t: number } {
    const t = at ?? this.nextT ?? this.lastT + 100;
    this.nextT = null;
    if (!Number.isFinite(t)) throw new RangeError('fixture timestamp must be finite');
    if (t < this.lastT) throw new RangeError(`timestamp ${t} is before ${this.lastT}`);
    this.lastT = t;
    this.seq += 1;
    return { seq: this.seq, t };
  }

  private push(record: JournalRecord): this {
    this.records.push(record);
    return this;
  }

  openWindow(input: OpenWindowInput): this {
    const { seq, t } = this.stamp(input.at);
    const type = menuId(input.type);
    const layout = resolveLayout(this.capabilities, type);
    this.windowSlots.set(input.windowId, layout?.slotCount ?? 63);
    this.windowState.set(input.windowId, 0);
    return this.push({
      type: 'packet',
      seq,
      t,
      dir: 'clientbound',
      name: 'open_window',
      data: {
        windowId: input.windowId,
        inventoryType: type,
        windowTitle: nbtTitle(input.title ?? 'Chest'),
      },
    });
  }

  content(input: ContentInput): this {
    const { seq, t } = this.stamp(input.at);
    const size = input.slotCount ?? this.windowSlots.get(input.windowId) ?? 63;
    const values = Array.isArray(input.slots)
      ? [...input.slots]
      : buildSlots(input.slots ?? {}, size);
    this.windowSlots.set(input.windowId, values.length);
    this.windowState.set(input.windowId, input.stateId);
    return this.push({
      type: 'packet',
      seq,
      t,
      dir: 'clientbound',
      name: 'window_items',
      data: {
        windowId: input.windowId,
        stateId: input.stateId,
        items: encodeSlots(this.version, values),
        carriedItem: encodeSlot(this.version, input.cursor ?? null),
      },
    });
  }

  setSlot(input: SetSlotInput): this {
    const { seq, t } = this.stamp(input.at);
    this.windowState.set(input.windowId, input.stateId);
    return this.push({
      type: 'packet',
      seq,
      t,
      dir: 'clientbound',
      name: 'set_slot',
      data: {
        windowId: input.windowId,
        stateId: input.stateId,
        slot: input.slot,
        item: encodeSlot(this.version, input.item),
      },
    });
  }

  property(windowId: number, property: number, value: number, at?: number): this {
    const { seq, t } = this.stamp(at);
    return this.push({
      type: 'packet',
      seq,
      t,
      dir: 'clientbound',
      name: 'craft_progress_bar',
      data: { windowId, property, value },
    });
  }

  click(input: ClickInput): this {
    const { seq, t } = this.stamp(input.at);
    return this.push({
      type: 'packet',
      seq,
      t,
      dir: 'serverbound',
      name: 'window_click',
      data: {
        windowId: input.windowId,
        stateId: input.stateId ?? this.windowState.get(input.windowId) ?? 0,
        slot: input.slot,
        mouseButton: input.button ?? 0,
        mode: input.mode ?? 0,
        changedSlots: (input.changedSlots ?? []).map((delta) => ({
          location: delta.location,
          item: encodeSlot(this.version, delta.item),
        })),
        cursorItem: encodeSlot(this.version, input.cursorItem ?? null),
      },
    });
  }

  marker(label: string, data?: unknown, at?: number): this {
    const { seq, t } = this.stamp(at);
    return this.push({ type: 'marker', seq, t, label, ...(data === undefined ? {} : { data }) });
  }

  session(action: 'open' | 'ready' | 'close' | 'error', data?: unknown, at?: number): this {
    const { seq, t } = this.stamp(at);
    return this.push({ type: 'session', seq, t, action, ...(data === undefined ? {} : { data }) });
  }

  /** Append a session close record (does not set the timestamp unless given). */
  end(at?: number): this {
    return this.session('close', { reason: 'fixture-end' }, at);
  }

  recordsView(): JournalRecord[] {
    return this.records.map((record) => ({ ...record }));
  }

  headerView(): JournalHeader {
    return createJournalHeader({
      minecraftVersion: this.version,
      requestedVersion: this.version,
      protocolVersion: this.capabilities.protocolVersion,
      generator: { name: '@window-audit/testkit', version: '0.1.0' },
      direction: this.headerOptions.direction ?? 'both',
      recording: this.headerOptions.recording ?? 'containers',
      connection: {
        remote: this.headerOptions.remote ?? null,
        local: this.headerOptions.local ?? null,
        username: this.headerOptions.username ?? 'FixtureBot',
      },
      redaction: { level: 'none', fields: [] },
      journalId: this.headerOptions.journalId ?? `fixture-${this.version}`,
      createdAt: this.headerOptions.createdAt ?? DEFAULT_CREATED_AT,
      notes: this.headerOptions.notes ?? null,
    });
  }

  /** Write the journal to a file or directory. */
  async write(path: string, options: FixtureWriteOptions = {}): Promise<string> {
    const writer = new JournalWriter({
      path,
      header: this.headerView(),
      gzip: options.gzip,
      redaction: options.redaction ?? 'none',
    });
    for (const record of this.records) {
      if (record.type === 'packet') {
        writer.writePacket(record.dir, record.name, record.data, {
          seq: record.seq,
          t: record.t,
          recordMeta: record.meta,
        });
      } else if (record.type === 'marker') {
        writer.writeMarker(record.label, record.data, { seq: record.seq, t: record.t });
      } else {
        writer.writeSession(record.action, record.data, { seq: record.seq, t: record.t });
      }
    }
    await writer.close();
    return path;
  }
}

/** Entry point used by fixture tests and scripts. */
export function journalFor(version: string): FixtureBuilder {
  return new FixtureBuilder(version);
}
