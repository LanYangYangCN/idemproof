import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, collectFindings, exitCodeFor, statusLabel, ABSTAIN_CODES, EXIT_CODES, BOUND_LABEL, OUTCOME_LABEL } from '../src/verdict.mjs';

const pass = (id) => ({ id, state: 'pass', detail: '', evidence: null });
const fail = (id, code) => ({ id, state: 'fail', detail: 'x', evidence: { code } });
const unknown = (id, code = null) => ({ id, state: 'unknown', detail: 'x', evidence: code ? { code } : null });

const allPass = () => ['G1', 'G2', 'G3', 'G4', 'G5', 'G6'].map(pass);
const replay = (n) => ({ attempts: [{ no: 1, key: 'k', status: 200, deduped: false, effects: n }], totalEffects: n, effectLog: [], finalStatus: 200, finalKind: 'return', stuck: false });
const conc = (n) => ({ ok: true, reason: '', maxEffects: n, schedules: 20, worst: 'aabb' });

test('六个守卫全 pass + 实测 1 次 → once', () => {
  const v = judge(allPass(), [], replay(1), conc(1));
  assert.equal(v.bound, 'once');
  assert.equal(v.errors.length, 0);
  assert.equal(exitCodeFor(v), 0);
});

test('IP001（duplicate + error）→ many', () => {
  const v = judge([fail('G1', 'IP001'), ...allPass().slice(1)], [], replay(3), conc(2));
  assert.equal(v.bound, 'many');
  assert.equal(exitCodeFor(v), 1);
});

test('IP003（lost）→ bound 仍是 once，但 lost=true', () => {
  const v = judge([...allPass().slice(0, 2), fail('G3', 'IP003'), ...allPass().slice(3)], [], replay(1), conc(1));
  assert.equal(v.bound, 'once');
  assert.equal(v.lost, true);
  assert.equal(exitCodeFor(v), 1);
});

test('IP009（stuck）→ bound once + stuck=true，退出码 1', () => {
  const v = judge([...allPass().slice(0, 4), fail('G5', 'IP009'), pass('G6')], [], replay(1), conc(1));
  assert.equal(v.bound, 'once');
  assert.equal(v.stuck, true);
  assert.equal(exitCodeFor(v), 1);
});

test('IP011（amplify）→ bound once，退出码 1', () => {
  const extras = [{ code: 'IP011', severity: 'warning', message: 'x' }];
  const v = judge(allPass(), extras, replay(1), conc(1));
  assert.equal(v.bound, 'once');
  assert.equal(v.amplify, true);
  assert.equal(exitCodeFor(v), 1);
});

test('IP008（unverifiable）→ unknown（方法幂等不等于副作用一次）', () => {
  // 实测次数必须是 1：否则「矛盾降级」也能给出 unknown，
  // 这个用例就分不清是 unverifiable 起的作用还是降级起的作用。
  const v = judge([unknown('G1', 'IP008'), ...allPass().slice(1)], [], replay(1), conc(1));
  assert.equal(v.bound, 'unknown');
  assert.equal(v.contradictions.length, 0);
  assert.equal(exitCodeFor(v), 3);
});

test('IP041（缺 steps）→ unknown', () => {
  const v = judge([unknown('G1', 'IP041'), ...allPass().slice(1)], [], replay(0), conc(1));
  assert.equal(v.bound, 'unknown');
});

test('弃权码集合与 EXIT_CODES.abstained 对齐', () => {
  assert.equal(EXIT_CODES.abstained, 3);
  for (const c of ['IP040', 'IP041', 'IP042', 'IP043']) assert.ok(ABSTAIN_CODES.has(c), c);
  assert.equal(ABSTAIN_CODES.size, 4);
});

test('确定性失败优先于弃权：many 压过 unknown', () => {
  const guards = [fail('G1', 'IP001'), unknown('G2', 'IP040'), ...allPass().slice(2)];
  const v = judge(guards, [], replay(3), conc(2));
  assert.equal(v.bound, 'many');
});

test('静态说 once、实测 2 次 → 降级 unknown 并留下矛盾记录', () => {
  const v = judge(allPass(), [], replay(2), conc(1));
  assert.equal(v.bound, 'unknown');
  assert.equal(v.contradictions.length, 1);
  assert.match(v.contradictions[0], /静态判定「最多一次」，但执行器数出 2 次/);
});

test('静态说 once、并发 2 次 → 降级 unknown', () => {
  const v = judge(allPass(), [], replay(1), conc(2));
  assert.equal(v.bound, 'unknown');
  assert.match(v.contradictions[0], /并发交错数出 2 次/);
});

test('静态说 many、实测 1 次不算矛盾，只记「路径未覆盖」', () => {
  const v = judge([fail('G1', 'IP001'), ...allPass().slice(1)], [], replay(1), conc(1));
  assert.equal(v.bound, 'many');
  assert.equal(v.contradictions.length, 1);
  assert.match(v.contradictions[0], /路径未覆盖/);
});

test('并发没跑（ok=false）时不参与矛盾判定', () => {
  const v = judge(allPass(), [], replay(1), { ok: false, reason: 'x', maxEffects: 0, schedules: 0, worst: null });
  assert.equal(v.bound, 'once');
  assert.equal(v.contradictions.length, 0);
});

test('collectFindings 把 pass 守卫排除在外', () => {
  const f = collectFindings(allPass(), []);
  assert.equal(f.length, 0);
});

test('collectFindings 对没有 code 的 unknown 不产出 finding', () => {
  const f = collectFindings([unknown('G2')], []);
  assert.equal(f.length, 0);
});

test('collectFindings 从规则表取严重度，不靠调用方传', () => {
  const f = collectFindings([fail('G5', 'IP009')], []);
  assert.equal(f[0].severity, 'error');
  assert.equal(f[0].outcome, 'stuck');
});

test('statusLabel 四档文案互不相同', () => {
  const labels = new Set([
    statusLabel({ bound: 'unknown', errors: [], warnings: [] }),
    statusLabel({ bound: 'many', errors: [{}, {}], warnings: [] }),
    statusLabel({ bound: 'once', errors: [], warnings: [{}] }),
    statusLabel({ bound: 'once', errors: [], warnings: [] }),
  ]);
  assert.equal(labels.size, 4);
});

test('BOUND_LABEL / OUTCOME_LABEL 覆盖所有取值', () => {
  assert.deepEqual(Object.keys(BOUND_LABEL).sort(), ['many', 'once', 'unknown']);
  for (const k of ['duplicate', 'stuck', 'lost', 'amplify', 'unverifiable', 'abstain']) {
    assert.ok(OUTCOME_LABEL[k], `${k} 没有中文标签`);
  }
});
