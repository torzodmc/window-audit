/**
 * 1.20.0 is protocol 763 and is the first version with the state-ID window
 * protocol (window_items/set_slot carrying stateId).
 */
export const SUPPORTED_MIN_PROTOCOL = 763;

/**
 * 1.21.5 is protocol 770. From this protocol on, `window_click.changedSlots`
 * and `cursorItem` are `HashedSlot` values (CRC32C component hashes), not full
 * item stacks. window-audit models state but cannot build exact click packets
 * for this shape yet, so action building is gated at 1.21.4.
 */
export const HASHED_CLICK_MIN_PROTOCOL = 770;

/**
 * Versions covered by the fixture gates. Other supported 1.20+ versions are
 * accepted when capability detection succeeds.
 */
export const FIXTURE_VERSIONS: readonly string[] = Object.freeze(['1.20.4', '1.21.1', '1.21.4']);
