import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliver, runAttempt, shouldRetry, attemptTime, emptyState, DEFAULT_ENV } from '../src/execute.mjs';
import { parse } from '../src/keyexpr.mjs';

const retry = (over = {}) => ({ attempts: 3, on: ['timeout', '5xx'], maxSpanMs: 30000, keyPolicy: 'stable', ...over });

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

const spec = (over = {}) => ({ service: 's', retry: retry(over.retry), endpoints: [] });

test('attemptTime 的退避序列是字面量 0/5000/15000/35000', () => {
  assert.equal(attemptTime(1), 0);
  assert.equal(attemptTime(2), 5000);
  assert.equal(attemptTime(3), 15000);
  assert.equal(attemptTime(4), 35000);
});

test('shouldRetry：5xx 且策略含 5xx → true', () => {
  assert.equal(shouldRetry(retry(), { kind: 'return', status: 503 }), true);
});

test('shouldRetry：5xx 但策略只重试 timeout → false', () => {
  assert.equal(shouldRetry(retry({ on: ['timeout'] }), { kind: 'return', status: 503 }), false);
});

test('shouldRetry：throw 携带 500 也算 5xx（不能只看 reason 字符串）', () => {
  const outcome = { kind: 'throw', status: 500, reason: 'upstream 5xx' };
  assert.equal(shouldRetry(retry(), outcome), true);
});

test('shouldRetry：401 只在策略含 4xx 时重试', () => {
  assert.equal(shouldRetry(retry(), { kind: 'return', status: 401 }), false);
  assert.equal(shouldRetry(retry({ on: ['4xx'] }), { kind: 'return', status: 401 }), true);
});

test('shouldRetry：reason 含 timeout 且策略含 timeout → true', () => {
  assert.equal(shouldRetry(retry(), { kind: 'throw', status: 0, reason: 'gateway timeout' }), true);
});

test('shouldRetry：200 永远不重试', () => {
  assert.equal(shouldRetry(retry({ on: ['5xx', '4xx', 'timeout'] }), { kind: 'return', status: 200 }), false);
});

test('runAttempt：正常路径按顺序记账', () => {
  const state = emptyState();
  const out = runAttempt(state, ep(), 'k1', 1);
  assert.equal(out.kind, 'return');
  assert.equal(out.status, 201);
  assert.equal(out.effects, 1);
  assert.equal(state.effects.length, 1);
});

test('runAttempt：唯一约束冲突时返回首次的状态并标记 deduped', () => {
  const state = emptyState();
  runAttempt(state, ep(), 'k1', 1);
  const out = runAttempt(state, ep(), 'k1', 2);
  assert.equal(out.deduped, true);
  assert.equal(out.status, 201);
  assert.equal(out.effects, 0);
  assert.equal(state.effects.length, 1);
});

test('runAttempt：占位中没有最终状态时返回 409，不返回假的 200', () => {
  const state = emptyState();
  const e = ep();
  e.steps = [{ op: 'insert', table: 'dedupe', key: '$key', unique: true }, { op: 'throw', status: 504, reason: 'timeout' }];
  runAttempt(state, e, 'k1', 1);
  const out = runAttempt(state, e, 'k1', 2);
  assert.equal(out.status, 409);
});

test('runAttempt：没有 return 的 handler 以 200 收尾', () => {
  const state = emptyState();
  const e = ep();
  e.steps = [{ op: 'effect', name: 'e', rows: 1 }];
  const out = runAttempt(state, e, 'k1', 1);
  assert.equal(out.kind, 'return');
  assert.equal(out.status, 200);
});

test('deliver：稳定键 + 排他先行 → 只执行一次', () => {
  const e = ep();
  e.__keyAst = parse(e.idempotency.key.expr);
  e.steps = [
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'throw', status: 504, reason: 'timeout' },
  ];
  const r = deliver(spec(), e, DEFAULT_ENV);
  assert.equal(r.attempts.length, 2);
  assert.equal(r.totalEffects, 1);
  assert.equal(r.attempts[1].deduped, true);
});

test('deliver：易变键 → 每次都执行', () => {
  const e = ep();
  e.idempotency.key.expr = 'tenant + ":" + requestId';
  e.__keyAst = parse(e.idempotency.key.expr);
  e.steps = [
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'throw', status: 504, reason: 'timeout' },
  ];
  const r = deliver(spec(), e, DEFAULT_ENV);
  assert.equal(r.attempts.length, 3);
  assert.equal(r.totalEffects, 3);
  assert.notEqual(r.attempts[0].key, r.attempts[1].key);
});

test('deliver：keyPolicy=regenerated 时每次重新求值', () => {
  const e = ep();
  e.idempotency.key.expr = 'tenant + ":" + uuid()';
  e.__keyAst = parse(e.idempotency.key.expr);
  e.steps = [
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'throw', status: 504, reason: 'timeout' },
  ];
  const r = deliver(spec({ retry: { keyPolicy: 'regenerated' } }), e, DEFAULT_ENV);
  assert.equal(r.totalEffects, 3);
});

test('deliver：窗口在第二跳过期 → 表被清空，副作用再来一次', () => {
  const e = ep();
  e.idempotency.windowMs = 2000;
  e.__keyAst = parse(e.idempotency.key.expr);
  e.steps = [
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'throw', status: 504, reason: 'timeout' },
  ];
  const r = deliver(spec(), e, DEFAULT_ENV);
  assert.equal(r.totalEffects, 3, '三跳都在窗口外，应该三次都执行');
  assert.equal(r.attempts.every((a) => a.deduped === false), true);
});

test('deliver：窗口足够长时不会被清空', () => {
  const e = ep();
  e.idempotency.windowMs = 600000;
  e.__keyAst = parse(e.idempotency.key.expr);
  e.steps = [
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'throw', status: 504, reason: 'timeout' },
  ];
  const r = deliver(spec(), e, DEFAULT_ENV);
  assert.equal(r.totalEffects, 1);
});

test('deliver：cachesErrors 覆盖占位记录，后续跳拿到 500 且 stuck', () => {
  const e = ep();
  e.idempotency.cachesErrors = true;
  e.__keyAst = parse(e.idempotency.key.expr);
  e.steps = [
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'throw', status: 500, reason: 'upstream' },
  ];
  const r = deliver(spec(), e, DEFAULT_ENV);
  assert.equal(r.stuck, true);
  assert.equal(r.attempts[1].status, 500);
  assert.equal(r.attempts[1].deduped, true);
  assert.equal(r.totalEffects, 1);
});

test('deliver：只投递一次时不看窗口', () => {
  const e = ep();
  e.idempotency.windowMs = 1;
  e.__keyAst = parse(e.idempotency.key.expr);
  const r = deliver(spec({ retry: { attempts: 1 } }), e, DEFAULT_ENV);
  assert.equal(r.attempts.length, 1);
  assert.equal(r.totalEffects, 1);
});

test('deliver：rows 大于 1 时按行数累计', () => {
  const e = ep();
  e.__keyAst = parse(e.idempotency.key.expr);
  e.steps = [{ op: 'effect', name: 'e', rows: 3 }];
  const r = deliver(spec({ retry: { attempts: 1 } }), e, DEFAULT_ENV);
  assert.equal(r.totalEffects, 3);
});

test('deliver：没有 steps 时零副作用且不崩', () => {
  const e = ep({ steps: null });
  const r = deliver(spec(), e, DEFAULT_ENV);
  assert.equal(r.totalEffects, 0);
  assert.equal(r.attempts.length, 1);
});
