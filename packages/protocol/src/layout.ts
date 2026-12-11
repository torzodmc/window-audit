import prismarineWindows from 'prismarine-windows';
import type { ProtocolCapabilities } from './capabilities.js';

// prismarine-windows is CommonJS (`module.exports = loader`), while its type
// declaration also has a default export. Under NodeNext the default import is
// sometimes typed as the module namespace, so narrow it explicitly.
const windowsLoader = prismarineWindows as unknown as typeof import('prismarine-windows').loader;

export interface WindowLayout {
  slotCount: number;
  inventoryStart: number;
  inventoryEnd: number;
  hotbarStart: number;
  craftingResultSlot: number;
  containerStart: 0;
  containerEnd: number;
  requiresConfirmation: boolean;
}

const layoutCache = new Map<string, WindowLayout | null>();

function typeCacheKey(type: unknown): string {
  if (typeof type === 'string') return `s:${type}`;
  if (typeof type === 'number') return `n:${type}`;
  if (typeof type === 'bigint') return `b:${type}`;
  if (type === null) return 'null';
  if (type === undefined) return 'undefined';
  try {
    return `j:${JSON.stringify(type)}`;
  } catch {
    return `o:${String(type)}`;
  }
}

/**
 * Resolve a window layout through prismarine-windows using the version's
 * numeric/registry menu type. `slotCountHint` is only used by
 * prismarine-windows as a fallback for unknown menu types and is treated as
 * the container (non-player-inventory) slot count.
 *
 * Returns null when prismarine-windows cannot construct the window without a
 * slot count hint.
 */
export function resolveLayout(
  cap: ProtocolCapabilities,
  type: unknown,
  slotCountHint?: number,
): WindowLayout | null {
  const version = cap.minecraftVersion;
  const key = `${version}|${typeCacheKey(type)}|${
    slotCountHint === undefined ? '' : String(slotCountHint)
  }`;

  if (layoutCache.has(key)) {
    return layoutCache.get(key) ?? null;
  }

  let layout: WindowLayout | null = null;
  try {
    const windows = windowsLoader(version);
    const window = windows.createWindow(0, type as number | string, '', slotCountHint);
    if (window) {
      layout = Object.freeze({
        slotCount: window.slots.length,
        inventoryStart: window.inventoryStart,
        inventoryEnd: window.inventoryEnd,
        hotbarStart: window.hotbarStart,
        craftingResultSlot: window.craftingResultSlot,
        containerStart: 0 as const,
        containerEnd: window.inventoryStart,
        requiresConfirmation: window.requiresConfirmation,
      });
    }
  } catch {
    layout = null;
  }

  layoutCache.set(key, layout);
  return layout;
}
