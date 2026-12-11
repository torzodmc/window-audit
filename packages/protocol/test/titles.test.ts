import { extractTitleText } from '@window-audit/protocol';
import { describe, expect, it } from 'vitest';

const nbtString = (value: string) => ({ type: 'string', name: '', value });
const nbtCompound = (value: Record<string, unknown>) => ({
  type: 'compound',
  name: '',
  value,
});
const nbtList = (name: string, values: unknown[]) => ({
  type: 'list',
  name,
  value: { type: 'compound', value: values },
});

describe('extractTitleText', () => {
  describe('NBT titles (1.20.3+)', () => {
    it('extracts a simple text component', () => {
      expect(
        extractTitleText(
          nbtCompound({
            text: nbtString('Chest'),
          }),
        ),
      ).toBe('Chest');
    });

    it('concatenates text and nested extra components', () => {
      const title = nbtCompound({
        text: nbtString('Hello'),
        extra: nbtList('extra', [
          nbtCompound({ text: nbtString(' ') }),
          nbtCompound({
            text: nbtString('World'),
            extra: nbtList('extra', [nbtCompound({ text: nbtString('!') })]),
          }),
        ]),
      });

      expect(extractTitleText(title)).toBe('Hello World!');
    });

    it('ignores styling and non-text NBT', () => {
      const title = nbtCompound({
        color: nbtString('gold'),
        bold: { type: 'byte', name: 'bold', value: 1 },
        text: nbtString('Styled'),
      });

      expect(extractTitleText(title)).toBe('Styled');
    });

    it('returns null for NBT without text', () => {
      expect(extractTitleText(nbtCompound({}))).toBeNull();
      expect(extractTitleText(nbtCompound({ foo: nbtString('bar') }))).toBeNull();
      expect(extractTitleText({ type: 'compound', name: '', value: null })).toBeNull();
    });

    it('never throws on cyclic NBT', () => {
      const cyclic: Record<string, unknown> = { type: 'compound', name: '', value: {} };
      (cyclic.value as Record<string, unknown>).extra = cyclic;

      expect(() => extractTitleText(cyclic)).not.toThrow();
      expect(extractTitleText(cyclic)).toBeNull();
    });
  });

  describe('JSON titles (pre-1.20.3)', () => {
    it('extracts a simple text component', () => {
      expect(extractTitleText('{"text":"Chest"}')).toBe('Chest');
    });

    it('concatenates styled text and extra components', () => {
      expect(
        extractTitleText(
          '{"text":"Hello","color":"red","bold":true,"extra":[{"text":" "},{"text":"World","italic":true}]}',
        ),
      ).toBe('Hello World');
    });

    it('handles component arrays and nested extras', () => {
      expect(
        extractTitleText('["A",{"text":"B","extra":[{"text":"C","extra":[{"text":"D"}]}]}]'),
      ).toBe('ABCD');
    });

    it('returns a bare JSON string as text', () => {
      expect(extractTitleText('"Just a string"')).toBe('Just a string');
    });

    it('returns null for garbage and text-free components', () => {
      expect(extractTitleText('not json')).toBeNull();
      expect(extractTitleText('')).toBeNull();
      expect(extractTitleText('{}')).toBeNull();
      expect(extractTitleText('[]')).toBeNull();
      expect(extractTitleText('null')).toBeNull();
      expect(extractTitleText('42')).toBeNull();
      expect(extractTitleText('{"color":"red"}')).toBeNull();
    });
  });

  it('returns null for non-title values', () => {
    expect(extractTitleText(null)).toBeNull();
    expect(extractTitleText(undefined)).toBeNull();
    expect(extractTitleText(42)).toBeNull();
    expect(extractTitleText(true)).toBeNull();
    expect(extractTitleText(Buffer.from('x'))).toBeNull();
  });
});
