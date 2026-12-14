import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGuards, extraChecks, effectSteps, exclusiveSteps, GUARD_IDS, GUARD_TITLES } from '../src/guards.mjs';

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

const g = (guards, id) => guards.find((x) => x.id === id);

test('六个守卫的 id 与标题都齐全', () => {
  assert.deepEqual(GUARD_IDS, ['G1', 'G2', 'G3', 'G4', 'G5', 'G6']);
  for (const id of GUARD_IDS) assert.ok(GUARD_TITLES[id], `${id} 没有标题`);
});

test('正例：六个守卫全 pass', () => {
  const guards = runGuards(ep(), retry());
  assert.equal(guards.length, 6);
  for (const x of guards) assert.equal(x.state, 'pass', `${x.id} 是 ${x.state}：${x.detail}`);
});

test('G1：缺 steps 是 unknown（IP041），不是「没有副作用」', () => {
  const guards = runGuards(ep({ steps: undefined }), retry());
  assert.equal(g(guards, 'G1').state, 'unknown');
  assert.equal(g(guards, 'G1').evidence.code, 'IP041');
});

test('G1：POST 无 idem 且有效果 → fail IP001', () => {
  const guards = runGuards(ep({ idempotency: null }), retry());
  assert.equal(g(guards, 'G1').state, 'fail');
  assert.equal(g(guards, 'G1').evidence.code, 'IP001');
});

test('G1：PUT 无 idem 且有效果 → unknown IP008（方法幂等不等于副作用一次）', () => {
  const guards = runGuards(ep({ idempotency: null, method: 'PUT' }), retry());
  assert.equal(g(guards, 'G1').state, 'unknown');
  assert.equal(g(guards, 'G1').evidence.code, 'IP008');
});

test('G1：没有 effect 步骤时 pass', () => {
  const guards = runGuards(ep({ steps: [{ op: 'return', status: 204 }] }), retry());
  assert.equal(g(guards, 'G1').state, 'pass');
});

test('G2：keyPolicy=regenerated 优先于表达式检查 → IP004', () => {
  const guards = runGuards(ep(), retry({ keyPolicy: 'regenerated' }));
  assert.equal(g(guards, 'G2').state, 'fail');
  assert.equal(g(guards, 'G2').evidence.code, 'IP004');
});

test('G2：键里带 requestId → fail IP002，并列出引用', () => {
  const e = ep();
  e.idempotency.key.expr = 'tenant + ":" + requestId';
  const guards = runGuards(e, retry());
  assert.equal(g(guards, 'G2').state, 'fail');
  assert.deepEqual(g(guards, 'G2').evidence.refs, ['requestId']);
});

test('G2：键里带 now() → fail IP002，calls 也进 refs', () => {
  const e = ep();
  e.idempotency.key.expr = 'tenant + ":" + now()';
  const guards = runGuards(e, retry());
  assert.equal(g(guards, 'G2').state, 'fail');
  assert.deepEqual(g(guards, 'G2').evidence.refs, ['now']);
});

test('G2：表达式坏掉 → unknown IP040', () => {
  const e = ep();
  e.idempotency.key.expr = 'tenant +';
  const guards = runGuards(e, retry());
  assert.equal(g(guards, 'G2').state, 'unknown');
  assert.equal(g(guards, 'G2').evidence.code, 'IP040');
});

test('G2：没有 idem 时 unknown 且不带 code', () => {
  const guards = runGuards(ep({ idempotency: null }), retry());
  assert.equal(g(guards, 'G2').state, 'unknown');
  assert.equal(g(guards, 'G2').evidence, null);
});

test('G3：常量键 → fail IP003', () => {
  const e = ep();
  e.idempotency.key.expr = '"orders"';
  const guards = runGuards(e, retry());
  assert.equal(g(guards, 'G3').state, 'fail');
  assert.equal(g(guards, 'G3').evidence.code, 'IP003');
});

test('G3：单维度键 pass，但带 single 标记', () => {
  const e = ep();
  e.idempotency.key.expr = 'tenant';
  const guards = runGuards(e, retry());
  assert.equal(g(guards, 'G3').state, 'pass');
  assert.equal(g(guards, 'G3').evidence.single, 'tenant');
});

test('G3：两维键 pass 且没有 single 标记', () => {
  const guards = runGuards(ep(), retry());
  assert.equal(g(guards, 'G3').state, 'pass');
  assert.equal(g(guards, 'G3').evidence, null);
});

test('G4：去重表上没有唯一约束也没有锁 → fail IP007', () => {
  const e = ep();
  e.idempotency.unique = false;
  e.steps = [
    { op: 'read', table: 'dedupe', key: '$key' },
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'insert', table: 'dedupe', key: '$key', unique: false },
  ];
  const guards = runGuards(e, retry());
  assert.equal(g(guards, 'G4').state, 'fail');
  assert.equal(g(guards, 'G4').evidence.code, 'IP007');
});

test('G4：唯一约束在副作用之后 → fail IP006，并报两个位置', () => {
  const e = ep();
  e.steps = [
    { op: 'effect', name: 'e', rows: 1 },
    { op: 'insert', table: 'dedupe', key: '$key', unique: true },
  ];
  const guards = runGuards(e, retry());
  assert.equal(g(guards, 'G4').state, 'fail');
  assert.equal(g(guards, 'G4').evidence.code, 'IP006');
  assert.equal(g(guards, 'G4').evidence.exclusiveAt, 2);
  assert.equal(g(guards, 'G4').evidence.effectAt, 1);
});

test('G4：lock 也算排他', () => {
  const e = ep();
  e.steps = [
    { op: 'lock', table: 'dedupe', key: '$key' },
    { op: 'effect', name: 'e', rows: 1 },
  ];
  assert.equal(g(runGuards(e, retry()), 'G4').state, 'pass');
});

test('G4：insert 到别的表不算排他', () => {
  const e = ep();
  e.steps = [
    { op: 'insert', table: 'audit', key: '$key', unique: true },
    { op: 'effect', name: 'e', rows: 1 },
  ];
  assert.equal(g(runGuards(e, retry()), 'G4').state, 'fail');
});

test('G5：cachesErrors → fail IP009', () => {
  const e = ep();
  e.idempotency.cachesErrors = true;
  assert.equal(g(runGuards(e, retry()), 'G5').state, 'fail');
});

test('G6：只投递一次时 pass，不要求窗口', () => {
  const e = ep();
  e.idempotency.windowMs = 0;
  const guards = runGuards(e, retry({ attempts: 1 }));
  assert.equal(g(guards, 'G6').state, 'pass');
});

test('G6：窗口未声明 → unknown IP042', () => {
  const e = ep();
  e.idempotency.windowMs = 0;
  const guards = runGuards(e, retry());
  assert.equal(g(guards, 'G6').state, 'unknown');
  assert.equal(g(guards, 'G6').evidence.code, 'IP042');
});

test('G6：跨度未声明 → unknown IP042', () => {
  const guards = runGuards(ep(), retry({ maxSpanMs: 0 }));
  assert.equal(g(guards, 'G6').state, 'unknown');
});

test('G6：窗口短于跨度 → fail IP010', () => {
  const e = ep();
  e.idempotency.windowMs = 2000;
  const guards = runGuards(e, retry({ maxSpanMs: 30000 }));
  assert.equal(g(guards, 'G6').state, 'fail');
  assert.equal(g(guards, 'G6').evidence.code, 'IP010');
});

test('effectSteps / exclusiveSteps 只挑对应语句', () => {
  const e = ep();
  assert.equal(effectSteps(e).length, 1);
  assert.equal(exclusiveSteps(e).length, 1);
  const noUnique = ep();
  noUnique.idempotency.unique = false;
  noUnique.steps = [{ op: 'insert', table: 'dedupe', key: '$key', unique: false }];
  assert.equal(exclusiveSteps(noUnique).length, 0);
});

test('extraChecks：单维度键补一条 IP005', () => {
  const e = ep();
  e.idempotency.key.expr = 'tenant';
  const guards = runGuards(e, retry());
  const extras = extraChecks(e, retry(), guards);
  assert.ok(extras.some((x) => x.code === 'IP005'));
});

test('extraChecks：retry.on 含 4xx 补一条 IP011', () => {
  const extras = extraChecks(ep(), retry({ on: ['4xx'] }));
  assert.ok(extras.some((x) => x.code === 'IP011'));
});

test('extraChecks：正例不产出任何补充检查', () => {
  const guards = runGuards(ep(), retry());
  assert.deepEqual(extraChecks(ep(), retry(), guards), []);
});
