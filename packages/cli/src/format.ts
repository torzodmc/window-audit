import type { ItemStack } from '@window-audit/protocol';
import minecraftData from 'minecraft-data';

export interface Palette {
  enabled: boolean;
  green(text: string): string;
  yellow(text: string): string;
  magenta(text: string): string;
  cyan(text: string): string;
  dim(text: string): string;
  bold(text: string): string;
}

function paint(enabled: boolean, code: number, text: string): string {
  return enabled ? `\u001b[${code}m${text}\u001b[0m` : text;
}

export function createPalette(enabled: boolean): Palette {
  return {
    enabled,
    green: (text) => paint(enabled, 32, text),
    yellow: (text) => paint(enabled, 33, text),
    magenta: (text) => paint(enabled, 35, text),
    cyan: (text) => paint(enabled, 36, text),
    dim: (text) => paint(enabled, 2, text),
    bold: (text) => paint(enabled, 1, text),
  };
}

export function colorEnabled(noColorFlag: boolean): boolean {
  if (noColorFlag) return false;
  return process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
}

/** `mm:ss.mmm`, with hours folded into minutes when necessary. */
export function formatTime(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSeconds = safe / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const millis = Math.floor(safe % 1000);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(
    millis,
  ).padStart(3, '0')}`;
}

export function formatSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(3)}s`;
}

const dataCache = new Map<string, ReturnType<typeof minecraftData> | null>();

function versionData(version: string): ReturnType<typeof minecraftData> | null {
  if (dataCache.has(version)) return dataCache.get(version) ?? null;
  let data: ReturnType<typeof minecraftData> | null = null;
  try {
    data = minecraftData(version);
  } catch {
    data = null;
  }
  dataCache.set(version, data);
  return data;
}

/** Resolve an item's namespaced registry name through minecraft-data. */
export function itemName(version: string, id: number): string | null {
  const data = versionData(version);
  const item = data?.items?.[id];
  if (!item || typeof item.name !== 'string') return null;
  return item.name.includes(':') ? item.name : `minecraft:${item.name}`;
}

export function formatItem(
  item: ItemStack | null | undefined,
  version: string,
  palette: Palette,
): string {
  if (!item || item.count <= 0) return palette.dim('empty');
  const name = itemName(version, item.id) ?? `item#${item.id}`;
  const suffix =
    item.components !== undefined ? ' +components' : item.nbt !== undefined ? ' +nbt' : '';
  return `${item.count}x ${name}${suffix}`;
}

export function formatTitle(title: string | null, raw: unknown): string {
  if (title !== null && title.length > 0) return JSON.stringify(title);
  if (raw === null || raw === undefined) return '"<nbt>"';
  return '"<nbt>"';
}

export function formatWindowType(type: unknown): string {
  if (typeof type === 'number') return `type=${type}`;
  if (typeof type === 'string') return type;
  if (typeof type === 'bigint') return `type=${type.toString()}`;
  if (type === null || type === undefined) return 'type=?';
  try {
    return JSON.stringify(type);
  } catch {
    return String(type);
  }
}
