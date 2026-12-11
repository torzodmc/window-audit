export {
  isSupportedVersion,
  type ProtocolCapabilities,
  resolveCapabilities,
} from './capabilities.js';
export { ProtocolError, UnsupportedVersionError } from './errors.js';
export {
  canonicalizeItem,
  type ItemStack,
  itemFingerprint,
  itemsEqual,
  snapshotHash,
} from './items.js';
export { resolveLayout, type WindowLayout } from './layout.js';
export {
  type Direction,
  type NormalizedClick,
  type NormalizedCloseWindow,
  type NormalizedContent,
  type NormalizedCreativeSlot,
  type NormalizedOpenWindow,
  type NormalizedProperty,
  type NormalizedRecord,
  type NormalizedSetSlot,
  normalizePacket,
} from './packets.js';
export { extractTitleText } from './titles.js';
export { FIXTURE_VERSIONS, SUPPORTED_MIN_PROTOCOL } from './versions.js';
