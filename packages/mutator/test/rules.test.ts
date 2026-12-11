import { WindowAudit } from '@window-audit/core';
import { describe, expect, it } from 'vitest';
import {
  MutatorError,
  parseRule,
  parseRuleFile,
  type Rule,
  RuleEngine,
  resolvePath,
} from '../src/index.js';

function engine(rules: Rule[]): RuleEngine {
  return new RuleEngine(rules);
}

function markerRule(overrides: Partial<Rule> = {}): Rule {
  return {
    id: 'mark',
    match: { dir: '*', name: 'set_slot' },
    actions: [{ type: 'marker', label: 'hit' }],
    ...overrides,
  };
}

describe('rules file validation', () => {
  it('parses the documented example file', () => {
    const file = parseRuleFile({
      schema: 'window-audit.rules/1',
      rules: [
        {
          id: 'drop-content',
          match: { dir: 'clientbound', name: 'window_items', where: { windowId: { eq: 2 } } },
          when: { windowOpen: true },
          actions: [
            { type: 'drop' },
            { type: 'marker', label: 'dropped-content', data: { windowId: 2 } },
          ],
          limit: 1,
        },
      ],
    });
    expect(file.rules[0]?.id).toBe('drop-content');
  });

  it('rejects bad schemas, ids, actions and regexes', () => {
    expect(() => parseRuleFile({ schema: 'window-audit.rules/2', rules: [] })).toThrow(
      MutatorError,
    );
    expect(() => parseRule({ ...markerRule(), id: 'Bad Id' })).toThrow(/rule id/);
    expect(() => parseRule({ ...markerRule(), actions: [] })).toThrow(MutatorError);
    expect(() =>
      parseRule({
        ...markerRule(),
        match: { dir: '*', name: 'x', where: { field: 'a', matches: '[unclosed' } },
      }),
    ).not.toThrow(); // regexes compile at engine add time
    expect(() =>
      engine([
        {
          ...markerRule(),
          match: { dir: '*', name: 'x', where: { field: 'a', matches: '[unclosed' } },
        },
      ]),
    ).toThrow(/invalid regex/);
    expect(() =>
      engine([
        {
          ...markerRule(),
          match: { dir: '*', name: 'x', where: { field: 'a', matches: 'a'.repeat(1001) } },
        },
      ]),
    ).toThrow(/1000/);
    expect(() => engine([markerRule(), markerRule()])).toThrow(/duplicate rule id/);
  });
});

describe('rule matching', () => {
  it('supports all/any/not, comparison operators and shorthand conditions', () => {
    const rules = [
      markerRule({
        id: 'all',
        match: {
          dir: '*',
          name: 'p',
          where: { all: [{ windowId: { eq: 2 } }, { slot: { gte: 10 } }] },
        },
      }),
      markerRule({
        id: 'any',
        match: { dir: '*', name: 'p', where: { any: [{ slot: { lt: 0 } }, { slot: { eq: 12 } }] } },
      }),
      markerRule({
        id: 'not',
        match: { dir: '*', name: 'p', where: { not: { windowId: { eq: 9 } } } },
      }),
      markerRule({ id: 'in', match: { dir: '*', name: 'p', where: { name: { in: ['a', 'b'] } } } }),
      markerRule({
        id: 'exists',
        match: { dir: '*', name: 'p', where: { optional: { exists: false } } },
      }),
      markerRule({
        id: 'regex',
        match: { dir: '*', name: 'p', where: { name: { matches: '^a+$' } } },
      }),
      markerRule({
        id: 'explicit',
        match: { dir: '*', name: 'p', where: { field: 'nested.deep[1].value', eq: 7 } },
      }),
    ];
    const result = engine(rules).apply({
      dir: 'clientbound',
      name: 'p',
      seq: 1,
      data: { windowId: 2, slot: 12, name: 'aaa', nested: { deep: [{}, { value: 7 }] } },
    });
    expect(result.matched.sort()).toEqual(['all', 'any', 'exists', 'explicit', 'not', 'regex']);
  });

  it('matches rule names by exact string or list and respects direction', () => {
    const rules = [
      markerRule({ id: 'one', match: { dir: 'clientbound', name: 'window_items' } }),
      markerRule({
        id: 'two',
        match: { dir: 'serverbound', name: ['window_click', 'window_items'] },
      }),
      markerRule({ id: 'three', match: { dir: '*', name: 'set_slot' } }),
    ];
    const result = engine(rules).apply({
      dir: 'clientbound',
      name: 'window_items',
      seq: 1,
      data: {},
    });
    expect(result.matched).toEqual(['one']);
  });
});

describe('rule actions', () => {
  it('applies priorities, stop, limits and per-session counters', () => {
    const rules: Rule[] = [
      {
        id: 'high',
        priority: 10,
        match: { dir: '*', name: 'p' },
        actions: [{ type: 'patch', set: [{ path: 'order', value: 'high' }] }],
      },
      {
        id: 'low',
        priority: 0,
        match: { dir: '*', name: 'p' },
        actions: [
          { type: 'marker', label: 'low' },
          { type: 'patch', set: [{ path: 'order', value: 'low' }] },
        ],
      },
      {
        id: 'stop',
        priority: 20,
        stop: true,
        match: { dir: '*', name: 'stopme' },
        actions: [{ type: 'marker', label: 'stop' }],
      },
      {
        id: 'after-stop',
        priority: 0,
        match: { dir: '*', name: 'stopme' },
        actions: [{ type: 'marker', label: 'after-stop' }],
      },
      {
        id: 'first',
        when: { first: true },
        match: { dir: '*', name: 'once' },
        actions: [{ type: 'marker', label: 'first' }],
      },
      {
        id: 'second',
        when: { everyNth: 2 },
        match: { dir: '*', name: 'nth' },
        actions: [{ type: 'marker', label: 'nth' }],
      },
      {
        id: 'limited',
        limit: 2,
        match: { dir: '*', name: 'limited' },
        actions: [{ type: 'marker', label: 'limited' }],
      },
    ];
    const ruleEngine = engine(rules);
    const first = ruleEngine.apply({ dir: 'clientbound', name: 'p', seq: 1, data: { order: 'x' } });
    expect(first.data).toEqual({ order: 'low' });
    expect(first.matched).toEqual(['high', 'low']);

    const stopped = ruleEngine.apply({ dir: 'clientbound', name: 'stopme', seq: 2, data: {} });
    expect(stopped.stopped).toBe(true);
    expect(stopped.markers.map((marker) => marker.label)).toEqual(['stop']);

    for (let index = 0; index < 3; index += 1) {
      ruleEngine.apply({ dir: 'clientbound', name: 'once', seq: 3 + index, data: {} });
    }
    expect(
      ruleEngine.apply({ dir: 'clientbound', name: 'once', seq: 10, data: {} }).markers,
    ).toEqual([]);
    expect(ruleEngine.countsSnapshot().first).toBe(4);

    const nthMatches: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const result = ruleEngine.apply({
        dir: 'clientbound',
        name: 'nth',
        seq: 100 + index,
        data: {},
      });
      if (result.matched.includes('second')) nthMatches.push(index);
    }
    expect(nthMatches).toEqual([1, 3]);

    let limited = 0;
    for (let index = 0; index < 4; index += 1) {
      const result = ruleEngine.apply({
        dir: 'clientbound',
        name: 'limited',
        seq: 200 + index,
        data: {},
      });
      limited += result.matched.includes('limited') ? 1 : 0;
    }
    expect(limited).toBe(2);
  });

  it('patches nested paths, creates objects and rejects prototype pollution', () => {
    const ruleEngine = engine([
      markerRule({
        id: 'patch',
        match: { dir: '*', name: 'p' },
        actions: [
          {
            type: 'patch',
            set: [
              { path: 'a.b[0].c', value: 42 },
              { path: 'new.deep.value', value: 'ok' },
            ],
          },
        ],
      }),
    ]);
    const input = { a: { b: [{ c: 1 }] } };
    const result = ruleEngine.apply({ dir: 'clientbound', name: 'p', seq: 1, data: input });
    expect(result.data).toEqual({
      a: { b: [{ c: 42 }] },
      new: { deep: { value: 'ok' } },
    });
    expect(input).toEqual({ a: { b: [{ c: 1 }] } });

    for (const path of ['__proto__.polluted', 'constructor.prototype.polluted', 'a.prototype.x']) {
      const pollution = engine([
        markerRule({
          id: 'pollute',
          match: { dir: '*', name: 'p' },
          actions: [{ type: 'patch', set: [{ path, value: 1 }] }],
        }),
      ]);
      expect(() => pollution.apply({ dir: 'clientbound', name: 'p', seq: 1, data: {} })).toThrow(
        /forbidden segment/,
      );
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const missingIndex = engine([
      markerRule({
        id: 'missing',
        match: { dir: '*', name: 'p' },
        actions: [{ type: 'patch', set: [{ path: 'a[3]', value: 1 }] }],
      }),
    ]);
    expect(() =>
      missingIndex.apply({ dir: 'clientbound', name: 'p', seq: 1, data: { a: [1, 2] } }),
    ).toThrow(/does not exist/);
  });

  it('replaces, drops, delays, injects and marks in one pass', () => {
    const ruleEngine = engine([
      markerRule({
        id: 'kitchen-sink',
        match: { dir: '*', name: 'p' },
        actions: [
          { type: 'replace', value: { replaced: true } },
          { type: 'delay', ms: 25 },
          { type: 'delay', ms: 50 },
          { type: 'drop' },
          { type: 'marker', label: 'seen', data: { ok: true } },
          { type: 'inject', dir: 'clientbound', name: 'chat', data: { message: 'hi' } },
        ],
      }),
    ]);
    const result = ruleEngine.apply({
      dir: 'serverbound',
      name: 'p',
      seq: 1,
      data: { original: true },
    });
    expect(result).toMatchObject({ data: { replaced: true }, drop: true, delayMs: 75 });
    expect(result.markers).toEqual([{ label: 'seen', data: { ok: true } }]);
    expect(result.injections).toEqual([
      { dir: 'clientbound', name: 'chat', data: { message: 'hi' } },
    ]);
  });

  it('supports programmatic apply hooks and reports failures', () => {
    const ruleEngine = engine([
      markerRule({
        id: 'programmatic',
        match: { dir: '*', name: 'p' },
        actions: [{ type: 'marker', label: 'after' }],
        apply: (ctx) => ({
          data: { ...(ctx.data as Record<string, unknown>), touched: ctx.matchCount },
          delayMs: 5,
        }),
      }),
      markerRule({
        id: 'boom',
        match: { dir: '*', name: 'fail' },
        actions: [{ type: 'drop' }],
        apply: () => {
          throw new Error('nope');
        },
      }),
    ]);
    const result = ruleEngine.apply({ dir: 'clientbound', name: 'p', seq: 1, data: { a: 1 } });
    expect(result.data).toEqual({ a: 1, touched: 1 });
    expect(result.delayMs).toBe(5);
    expect(result.markers[0]?.label).toBe('after');
    expect(() => ruleEngine.apply({ dir: 'clientbound', name: 'fail', seq: 2, data: {} })).toThrow(
      /rule boom failed: nope/,
    );
  });
});

describe('when conditions', () => {
  function audit(): WindowAudit {
    return new WindowAudit({ version: '1.21.4', timers: 'manual' });
  }

  it('evaluates window, state, pending and open conditions', () => {
    const windowAudit = audit();
    windowAudit.ingest({
      kind: 'openWindow',
      windowId: 2,
      type: 2,
      titleRaw: null,
      titleText: 'Chest',
      seq: 1,
      t: 0,
    });
    windowAudit.ingest({
      kind: 'content',
      windowId: 2,
      stateId: 5,
      items: new Array(63).fill(null),
      cursor: null,
      seq: 2,
      t: 10,
    });
    windowAudit.ingestClick({
      windowId: 2,
      slot: 0,
      button: 0,
      mode: 0,
      changedSlots: [],
      cursorItem: null,
      seq: 3,
      t: 20,
    });

    const ruleEngine = engine([
      markerRule({
        id: 'open',
        when: { windowOpen: true, windowId: 2 },
        match: { dir: '*', name: 'p' },
        actions: [{ type: 'marker', label: 'open' }],
      }),
      markerRule({
        id: 'state',
        when: { stateId: { gte: 5, lte: 5 } },
        match: { dir: '*', name: 'p' },
        actions: [{ type: 'marker', label: 'state' }],
      }),
      markerRule({
        id: 'pending',
        when: { pendingCount: { min: 1 } },
        match: { dir: '*', name: 'p' },
        actions: [{ type: 'marker', label: 'pending' }],
      }),
      markerRule({
        id: 'closed',
        when: { windowOpen: false },
        match: { dir: '*', name: 'p' },
        actions: [{ type: 'marker', label: 'closed' }],
      }),
    ]);
    const result = ruleEngine.apply({
      dir: 'clientbound',
      name: 'p',
      seq: 4,
      data: { windowId: 2 },
      audit: windowAudit,
    });
    expect(result.matched.sort()).toEqual(['open', 'pending', 'state']);
    expect(result.markers.map((marker) => marker.label).sort()).toEqual([
      'open',
      'pending',
      'state',
    ]);
    windowAudit.end();
  });

  it('resolves dotted and indexed paths', () => {
    const value = { a: { b: [{ c: 1 }] } };
    expect(resolvePath(value, 'a.b[0].c')).toBe(1);
    expect(resolvePath(value, 'a.b[1].c')).toBeUndefined();
    expect(resolvePath(value, 'a.b')).toEqual([{ c: 1 }]);
  });
});
