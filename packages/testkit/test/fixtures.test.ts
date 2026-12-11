import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type ExpectedFixture,
  expectedFromReplay,
  expectFixtures,
  replayFixture,
} from '../src/index.js';

const ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'fixtures',
  'synthetic',
);

function versions(): string[] {
  return readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function scenarios(version: string): string[] {
  return readdirSync(join(ROOT, version), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

describe('synthetic fixture matrix', () => {
  it('contains the three required versions', () => {
    expect(versions()).toEqual(['1.20.4', '1.21.1', '1.21.4']);
  });

  for (const version of versions()) {
    describe(version, () => {
      for (const scenario of scenarios(version)) {
        it(scenario, async () => {
          const dir = join(ROOT, version, scenario);
          const expected = JSON.parse(
            readFileSync(join(dir, 'expected.json'), 'utf8'),
          ) as ExpectedFixture;
          const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as {
            version: string;
            scenario: string;
            synthetic: boolean;
          };
          expect(meta).toMatchObject({ version, scenario, synthetic: true });
          expect(expected.version).toBe(version);
          expect(expected.schema).toBe('window-audit.expected/1');

          const replay = await replayFixture(join(dir, 'journal.jsonl'), { strict: true });
          expect(replay.header.minecraftVersion).toBe(version);
          expectFixtures(replay, expected);

          // Determinism: replaying again yields the same expectation object.
          const again = await replayFixture(join(dir, 'journal.jsonl'), { strict: true });
          expect(expectedFromReplay(again)).toEqual(expectedFromReplay(replay));
        });
      }
    });
  }
});
