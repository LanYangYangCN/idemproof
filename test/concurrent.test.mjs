import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interleaveCount, interleavings, explore, INTERLEAVE_LIMIT } from '../src/concurrent.mjs';
import { parse } from '../src/keyexpr.mjs';

test('interleaveCount 返回字面量阶乘比', () => {
  assert.equal(interleaveCount(2, 2), 6);
  assert.equal(interleaveCount(3, 3), 20);
  assert.equal(interleaveCount(4, 4), 70);
  assert.equal(interleaveCount(5, 5), 252);
  assert.equal(interleaveCount(10, 10), 184756);
});

test('interleaveCount 对不等长也正确', () => {
  assert.equal(interleaveCount(1, 3), 4);
  assert.equal(interleaveCount(2, 5), 21);
});

test('interleavings 生成的数量与公式一致', () => {
  for (const n of [1, 2, 3, 4]) {
    let count = 0;
    for (const _ of interleavings(n, n)) count += 1;
    assert.equal(count, interleaveCount(n, n), `n=${n}`);
  }
});

test('每个交错里 a 和 b 各出现 n 次，且各自相对顺序不变', () => {
  const n = 3;
  for (const s of interleavings(n, n)) {
    assert.equal(s.length, 2 * n);
    assert.equal(s.filter((x) => x === 'a').length, n);
    assert.equal(s.filter((x) => x === 'b').length, n);
    const aPos = s.map((x, i) => (x === 'a' ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(aPos, [...aPos].sort((x, y) => x - y));
  }
});

const ep = (over = {}) => ({
  method: 'POST',
  path: '/x',
  effects: ['e'],
  idempotency: {
    key: { expr: 'tenant + ":" + body.clientKey' },
    store: 'dedupe',
    unique: true,
    claim: 'insert-first',
    windowMs: 86400000,
    cachesErrors: false,
  },
  steps: [
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'return', status: 201 },
  ],
  ...over,
});

const spec = { service: 's', retry: { attempts: 2, on: ['timeout'], maxSpanMs: 1, keyPolicy: 'stable' }, endpoints: [] };

test('explore：排他先行时并发最大副作用是 1', () => {
  const r = explore(spec, ep(), 'k');
  assert.equal(r.ok, true);
  assert.equal(r.maxEffects, 1);
  assert.equal(r.schedules, 20);
});

test('explore：排他晚于副作用时并发最大是 2', () => {
  const e = ep();
  e.steps = [
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
  ];
  const r = explore(spec, e, 'k');
  assert.equal(r.maxEffects, 2);
  assert.equal(r.worst.length, 4);
  assert.match(r.worst, /^[ab]{4}$/);
});

test('explore：先查后写时并发最大是 2', () => {
  const e = ep();
  e.idempotency.unique = false;
  e.steps = [
    { op: 'read', table: 'dedupe', key: '$key' },
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'insert', table: 'dedupe', key: '$key', unique: false },
  ];
  const r = explore(spec, e, 'k');
  assert.equal(r.maxEffects, 2);
});

test('explore：没有去重键时不跑（没有「同键」这回事）', () => {
  const e = ep({ idempotency: null });
  const r = explore(spec, e, '');
  assert.equal(r.ok, false);
  assert.match(r.reason, /没有去重键/);
});

test('explore：没有 steps 时不跑', () => {
  const r = explore(spec, ep({ steps: [] }), 'k');
  assert.equal(r.ok, false);
  assert.match(r.reason, /没有 steps/);
});

test('explore：交错数超上限时弃权而不是硬跑', () => {
  const e = ep();
  e.steps = Array.from({ length: 12 }, (_, i) => ({ op: 'effect', name: `e${i}`, rows: 1 }));
  const r = explore(spec, e, 'k');
  assert.equal(r.ok, false);
  assert.match(r.reason, /超过上限/);
  assert.ok(INTERLEAVE_LIMIT > 0);
});

test('explore：rows 大于 1 时按行数算并发', () => {
  const e = ep();
  e.steps = [
    { op: 'effect', name: 'e', rows: 3 },
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
  ];
  const r = explore(spec, e, 'k');
  assert.equal(r.maxEffects, 6);
});

test('explore 用到的键来自调用方，不由表达式重算', () => {
  const e = ep();
  e.__keyAst = parse(e.idempotency.key.expr);
  const a = explore(spec, e, 'k1');
  const b = explore(spec, e, 'k2');
  assert.equal(a.maxEffects, b.maxEffects);
});
