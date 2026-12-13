import minecraftData from 'minecraft-data';
import { UnsupportedVersionError } from './errors.js';
import { HASHED_CLICK_MIN_PROTOCOL, SUPPORTED_MIN_PROTOCOL } from './versions.js';

export interface ProtocolCapabilities {
  requestedVersion: string;
  minecraftVersion: string;
  protocolVersion: number;
  mode: 'state';
  hasCarriedItem: boolean;
  hasChangedSlots: boolean;
  windowTypeKind: 'varint' | 'registry';
  titleKind: 'json' | 'nbt';
  itemShape: 'nbt' | 'components';
  /** Wire shape of `window_click.changedSlots` / `cursorItem`. */
  clickSlotShape: 'full-item' | 'hashed';
  /**
   * False when click slots are component hashes (1.21.5+). The audit still
   * models state, but the mutator must not build click packets.
   */
  exactClickPrediction: boolean;
  packets: {
    openWindow: 'open_window';
    closeWindow: 'close_window';
    content: 'window_items';
    setSlot: 'set_slot';
    property: 'craft_progress_bar';
    click: 'window_click';
    creativeSlot: 'set_creative_slot' | null;
  };
}

interface ProtocolTypes {
  play?: {
    toClient?: { types?: Record<string, unknown> };
    toServer?: { types?: Record<string, unknown> };
  };
}

const capabilitiesCache = new Map<string, ProtocolCapabilities>();

/**
 * Extract the field entries of a minecraft-data container schema. The data
 * format has used `["container", [...]]` arrays exclusively for the packets
 * this package consumes, but object-form containers are accepted as well.
 */
function containerFieldEntries(schema: unknown): unknown[] {
  if (Array.isArray(schema)) {
    if (schema[0] === 'container' && Array.isArray(schema[1])) return schema[1];
    // A bare array of field descriptors (accept for robustness).
    if (
      schema.every(
        (entry) =>
          typeof entry === 'object' && entry !== null && ('name' in entry || 'anon' in entry),
      )
    ) {
      return schema;
    }
    return [];
  }

  if (typeof schema === 'object' && schema !== null) {
    const object = schema as Record<string, unknown>;
    if (Array.isArray(object.fields)) return object.fields;
  }

  return [];
}

function fieldsOf(schema: unknown): string[] {
  const fields: string[] = [];
  for (const entry of containerFieldEntries(schema)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const name = (entry as Record<string, unknown>).name;
    if (typeof name === 'string') fields.push(name);
  }
  return fields;
}

function packetSchema(
  types: Record<string, unknown> | undefined,
  name: string,
): unknown | undefined {
  return types?.[`packet_${name}`];
}

function unsupportedShape(version: string, detail: string): UnsupportedVersionError {
  return new UnsupportedVersionError(
    `Minecraft ${version} does not expose the state-ID window protocol required by window-audit (${detail})`,
  );
}

/**
 * Resolve version capabilities through minecraft-data. Results are cached and
 * deeply frozen. Throws UnsupportedVersionError for unknown versions, versions
 * below 1.20, and versions without the required state-ID packet fields.
 *
 * 1.21.5+ resolves for observation, but `exactClickPrediction` is false because
 * the click wire format switched to CRC32C component hashes (`HashedSlot`).
 */
export function resolveCapabilities(version: string): ProtocolCapabilities {
  if (typeof version !== 'string' || version.trim() === '') {
    throw new UnsupportedVersionError(
      `window-audit supports Minecraft 1.20+ (state-ID protocol); got ${String(version)}`,
    );
  }

  const cached = capabilitiesCache.get(version);
  if (cached) return cached;

  let data: ReturnType<typeof minecraftData> | null = null;
  try {
    data = minecraftData(version);
  } catch {
    throw new UnsupportedVersionError(`Unknown Minecraft version: ${version}`);
  }

  if (!data || !data.version) {
    throw new UnsupportedVersionError(`Unknown Minecraft version: ${version}`);
  }

  const rawProtocolVersion = data.version.version;
  const rawMinecraftVersion = data.version.minecraftVersion;

  if (typeof rawProtocolVersion !== 'number' || !Number.isFinite(rawProtocolVersion)) {
    throw new UnsupportedVersionError(`Could not determine the protocol version for ${version}`);
  }

  const protocolVersion = rawProtocolVersion;
  const minecraftVersion =
    typeof rawMinecraftVersion === 'string' && rawMinecraftVersion.length > 0
      ? rawMinecraftVersion
      : version;

  if (protocolVersion < SUPPORTED_MIN_PROTOCOL) {
    throw new UnsupportedVersionError(
      `window-audit supports Minecraft 1.20+ (state-ID protocol); got ${version}`,
    );
  }

  const protocol = (data.protocol ?? {}) as ProtocolTypes;
  const toClient = protocol.play?.toClient?.types;
  const toServer = protocol.play?.toServer?.types;

  const openWindow = packetSchema(toClient, 'open_window');
  const closeWindow = packetSchema(toClient, 'close_window');
  const content = packetSchema(toClient, 'window_items');
  const setSlot = packetSchema(toClient, 'set_slot');
  const property = packetSchema(toClient, 'craft_progress_bar');
  const click = packetSchema(toServer, 'window_click');

  if (!openWindow || !closeWindow || !content || !setSlot || !property || !click) {
    throw unsupportedShape(minecraftVersion, 'missing required packet schemas');
  }

  const openFields = fieldsOf(openWindow);
  const contentFields = fieldsOf(content);
  const clickFields = fieldsOf(click);

  if (!openFields.includes('windowTitle') || !openFields.includes('inventoryType')) {
    throw unsupportedShape(minecraftVersion, 'open_window lacks title/type fields');
  }
  if (!contentFields.includes('stateId')) {
    throw unsupportedShape(minecraftVersion, 'window_items lacks stateId');
  }
  if (!clickFields.includes('stateId') || !clickFields.includes('changedSlots')) {
    throw unsupportedShape(minecraftVersion, 'window_click lacks stateId/changedSlots');
  }

  const hasCarriedItem = contentFields.includes('carriedItem');
  const hasChangedSlots = clickFields.includes('changedSlots');
  const creativeSlot = packetSchema(toServer, 'set_creative_slot');

  const packets = Object.freeze({
    openWindow: 'open_window' as const,
    closeWindow: 'close_window' as const,
    content: 'window_items' as const,
    setSlot: 'set_slot' as const,
    property: 'craft_progress_bar' as const,
    click: 'window_click' as const,
    creativeSlot: creativeSlot ? ('set_creative_slot' as const) : null,
  });

  const capabilities: ProtocolCapabilities = Object.freeze({
    requestedVersion: version,
    minecraftVersion,
    protocolVersion,
    mode: 'state' as const,
    hasCarriedItem,
    hasChangedSlots,
    windowTypeKind: protocolVersion >= 766 ? ('registry' as const) : ('varint' as const),
    titleKind: protocolVersion >= 765 ? ('nbt' as const) : ('json' as const),
    itemShape: protocolVersion >= 766 ? ('components' as const) : ('nbt' as const),
    clickSlotShape:
      protocolVersion >= HASHED_CLICK_MIN_PROTOCOL ? ('hashed' as const) : ('full-item' as const),
    exactClickPrediction: protocolVersion < HASHED_CLICK_MIN_PROTOCOL,
    packets,
  });

  capabilitiesCache.set(version, capabilities);
  return capabilities;
}

/**
 * True when resolveCapabilities succeeds. Unknown and <1.20 versions are false.
 */
export function isSupportedVersion(version: string): boolean {
  try {
    resolveCapabilities(version);
    return true;
  } catch {
    return false;
  }
}
