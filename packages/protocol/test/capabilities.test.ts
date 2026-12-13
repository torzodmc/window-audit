import {
  FIXTURE_VERSIONS,
  isSupportedVersion,
  resolveCapabilities,
  SUPPORTED_MIN_PROTOCOL,
  UnsupportedVersionError,
} from '@window-audit/protocol';
import { describe, expect, it } from 'vitest';

describe('capabilities', () => {
  it('exports the supported minimum protocol and fixture matrix', () => {
    expect(SUPPORTED_MIN_PROTOCOL).toBe(763);
    expect(FIXTURE_VERSIONS).toEqual(['1.20.4', '1.21.1', '1.21.4']);
    expect(Object.isFrozen(FIXTURE_VERSIONS)).toBe(true);
  });

  it.each([
    {
      version: '1.20.4',
      protocol: 765,
      titleKind: 'nbt',
      itemShape: 'nbt',
      windowTypeKind: 'varint',
      clickSlotShape: 'full-item',
      exactClickPrediction: true,
    },
    {
      version: '1.21.1',
      protocol: 767,
      titleKind: 'nbt',
      itemShape: 'components',
      windowTypeKind: 'registry',
      clickSlotShape: 'full-item',
      exactClickPrediction: true,
    },
    {
      version: '1.21.4',
      protocol: 769,
      titleKind: 'nbt',
      itemShape: 'components',
      windowTypeKind: 'registry',
      clickSlotShape: 'full-item',
      exactClickPrediction: true,
    },
  ] as const)(
    'resolves capabilities for $version',
    ({
      version,
      protocol,
      titleKind,
      itemShape,
      windowTypeKind,
      clickSlotShape,
      exactClickPrediction,
    }) => {
      const cap = resolveCapabilities(version);

      expect(cap.requestedVersion).toBe(version);
      expect(cap.minecraftVersion).toBe(version);
      expect(cap.protocolVersion).toBe(protocol);
      expect(cap.mode).toBe('state');
      expect(cap.hasCarriedItem).toBe(true);
      expect(cap.hasChangedSlots).toBe(true);
      expect(cap.titleKind).toBe(titleKind);
      expect(cap.itemShape).toBe(itemShape);
      expect(cap.windowTypeKind).toBe(windowTypeKind);
      expect(cap.clickSlotShape).toBe(clickSlotShape);
      expect(cap.exactClickPrediction).toBe(exactClickPrediction);
      expect(cap.packets).toEqual({
        openWindow: 'open_window',
        closeWindow: 'close_window',
        content: 'window_items',
        setSlot: 'set_slot',
        property: 'craft_progress_bar',
        click: 'window_click',
        creativeSlot: 'set_creative_slot',
      });
    },
  );

  it('resolves 1.21.5+ for observation but gates exact click prediction', () => {
    const cap = resolveCapabilities('1.21.5');

    expect(cap.protocolVersion).toBe(770);
    expect(cap.clickSlotShape).toBe('hashed');
    expect(cap.exactClickPrediction).toBe(false);
    expect(isSupportedVersion('1.21.5')).toBe(true);
  });

  it.each(['1.16.5', '1.19.4'])('rejects %s with UnsupportedVersionError', (version) => {
    expect(() => resolveCapabilities(version)).toThrowError(UnsupportedVersionError);
    expect(() => resolveCapabilities(version)).toThrowError(
      new RegExp(
        `window-audit supports Minecraft 1\\.20\\+ \\(state-ID protocol\\); got ${version.replace(
          /\./g,
          '\\.',
        )}`,
      ),
    );
  });

  it('rejects unknown versions', () => {
    expect(() => resolveCapabilities('1.99.99')).toThrowError(UnsupportedVersionError);
    expect(() => resolveCapabilities('not-a-version')).toThrowError(UnsupportedVersionError);
    expect(() => resolveCapabilities('')).toThrowError(UnsupportedVersionError);
  });

  it('classifies support without throwing', () => {
    expect(isSupportedVersion('1.20.4')).toBe(true);
    expect(isSupportedVersion('1.21.1')).toBe(true);
    expect(isSupportedVersion('1.21.4')).toBe(true);
    expect(isSupportedVersion('1.16.5')).toBe(false);
    expect(isSupportedVersion('1.19.4')).toBe(false);
    expect(isSupportedVersion('1.99.99')).toBe(false);
    expect(isSupportedVersion('')).toBe(false);
  });

  it('freezes and caches capability objects', () => {
    const first = resolveCapabilities('1.20.4');
    const second = resolveCapabilities('1.20.4');

    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.packets)).toBe(true);

    expect(() => {
      (first as { protocolVersion: number }).protocolVersion = 1;
    }).toThrowError(TypeError);
  });

  it('uses stable packet names and a stable error code', () => {
    try {
      resolveCapabilities('1.19.4');
      throw new Error('expected resolveCapabilities to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(UnsupportedVersionError);
      expect((error as UnsupportedVersionError).code).toBe('UNSUPPORTED_VERSION');
      expect((error as UnsupportedVersionError).name).toBe('UnsupportedVersionError');
    }
  });
});
