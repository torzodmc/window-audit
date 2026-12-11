import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  dirt,
  expectedFromReplay,
  type FixtureBuilder,
  journalFor,
  replayFixture,
  slots,
  stone,
} from '../packages/testkit/src/index.js';

const VERSIONS = ['1.20.4', '1.21.1', '1.21.4'] as const;
const ROOT = join(process.cwd(), 'fixtures', 'synthetic');

type Scenario = (version: string) => FixtureBuilder;

const chest = (version: string, type = 2) =>
  journalFor(version).openWindow({ windowId: 2, type, title: 'Chest' });

const scenarios: Record<string, Scenario> = {
  'accepted-single': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots({ 13: stone(64) }) })
      .click({
        windowId: 2,
        slot: 13,
        changedSlots: [{ location: 13, item: null }],
        cursorItem: stone(64),
      })
      .content({ windowId: 2, stateId: 1, slots: slots({ 13: null }), cursor: stone(64) })
      .end(),

  'accepted-multi': (version) =>
    chest(version, 5)
      .content({
        windowId: 2,
        stateId: 0,
        slots: slots({ 0: stone(64), 1: dirt(2) }),
      })
      .click({
        windowId: 2,
        slot: 0,
        changedSlots: [
          { location: 0, item: null },
          { location: 10, item: stone(64) },
        ],
        cursorItem: null,
      })
      .content({
        windowId: 2,
        stateId: 1,
        slots: slots({ 0: null, 10: stone(64) }),
        cursor: null,
      })
      .end(),

  'accepted-cursor': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots(), cursor: stone(64) })
      .click({
        windowId: 2,
        slot: -999,
        changedSlots: [],
        cursorItem: null,
      })
      .content({ windowId: 2, stateId: 1, slots: slots(), cursor: null })
      .end(),

  'ignored-noop': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots() })
      .click({ windowId: 2, slot: 13, changedSlots: [], cursorItem: null })
      .end(3300),

  'timed-out': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots(), cursor: stone(64) })
      .click({
        windowId: 2,
        slot: 13,
        changedSlots: [{ location: 13, item: stone(64) }],
        cursorItem: null,
      })
      .end(3300),

  'resync-full-content': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots({ 13: stone(64) }) })
      .content({ windowId: 2, stateId: 1, slots: slots({ 13: dirt(2) }) })
      .end(),

  'resync-jump': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots() })
      .content({ windowId: 2, stateId: 4, slots: slots({ 5: dirt() }) })
      .end(),

  'resync-backwards': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 5, slots: slots({ 0: stone() }) })
      .content({ windowId: 2, stateId: 3, slots: slots({ 0: dirt() }) })
      .end(),

  'forced-sync': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 2, slots: slots({ 0: stone() }) })
      .content({ windowId: 2, stateId: 2, slots: slots({ 0: stone() }) })
      .end(),

  'ghost-slot': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots({ 13: null }) })
      .click({
        windowId: 2,
        slot: 13,
        changedSlots: [
          { location: 13, item: stone(64) },
          { location: 14, item: stone(64) },
        ],
        cursorItem: null,
      })
      .setSlot({ windowId: 2, stateId: 1, slot: 13, item: stone(64) })
      .setSlot({ windowId: 2, stateId: 2, slot: 14, item: null })
      .end(),

  'ghost-cursor': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots({ 13: stone(64) }) })
      .click({
        windowId: 2,
        slot: 13,
        changedSlots: [{ location: 13, item: null }],
        cursorItem: stone(64),
      })
      .setSlot({ windowId: 2, stateId: 1, slot: 13, item: null })
      .setSlot({ windowId: 2, stateId: 2, slot: -1, item: null })
      .end(),

  'window-replace': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots({ 0: stone() }) })
      .openWindow({ windowId: 2, type: 5, title: 'Large chest' })
      .content({ windowId: 2, stateId: 0, slots: slots({ 0: stone() }) })
      .end(),

  'content-before-open': (version) =>
    journalFor(version)
      .content({ windowId: 3, stateId: 0, slots: slots({ 0: stone() }) })
      .openWindow({ windowId: 3, type: 2, title: 'Chest' })
      .end(),

  'stale-click': (version) =>
    chest(version)
      .content({ windowId: 2, stateId: 0, slots: slots() })
      .content({ windowId: 2, stateId: 2, slots: slots() })
      .click({ windowId: 2, stateId: 0, slot: 13, changedSlots: [], cursorItem: null })
      .end(3400),
};

async function main(): Promise<void> {
  let count = 0;
  for (const version of VERSIONS) {
    for (const [scenario, build] of Object.entries(scenarios)) {
      const dir = join(ROOT, version, scenario);
      await mkdir(dir, { recursive: true });
      const builder = build(version);
      const journalPath = join(dir, 'journal.jsonl');
      await builder.write(journalPath);

      const replay = await replayFixture(journalPath, { strict: true });
      const expected = expectedFromReplay(replay);
      await writeFile(join(dir, 'expected.json'), `${JSON.stringify(expected, null, 2)}\n`, 'utf8');
      await writeFile(
        join(dir, 'meta.json'),
        `${JSON.stringify(
          {
            schema: 'window-audit.fixture/1',
            version,
            scenario,
            synthetic: true,
            generator: '@window-audit/testkit@0.1.0',
            notes: 'Generated by scripts/generate-fixtures.ts; expected.json is locked.',
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      count += 1;
      const clicks = expected.clicks.map((click) => `${click.id}:${click.outcome}`).join(', ');
      console.log(
        `${version} ${scenario}: ${expected.stats.packets} packets, ${expected.resyncs.length} resyncs, ${expected.ghostsOpened.length} ghosts${clicks ? `, ${clicks}` : ''}`,
      );
    }
  }
  console.log(`\nWrote ${count} fixtures to ${ROOT}`);
}

await main();
