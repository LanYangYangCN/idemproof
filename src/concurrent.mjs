// 并发交错：两个同键请求同时到达，枚举所有可执行顺序，数最大副作用次数。
//
// 串行重试和并发重复是两个不同的漏洞面：
//   - 串行重试靠「去重记录已落盘」拦住；
//   - 并发靠「排他语句先行且原子」拦住。
// check-then-act 在串行下是安全的（第二次读得到记录），在并发下双执行。
// 所以这里必须真的交错，不能只跑两遍。

import { KEY_PLACEHOLDER } from './execute.mjs';

export const INTERLEAVE_LIMIT = 4096;

export function interleaveCount(n, m) {
  // C(n+m, n)，用增量乘避免阶乘溢出。
  const total = n + m;
  let c = 1;
  for (let i = 1; i <= Math.min(n, m); i += 1) {
    c = (c * (total - Math.min(n, m) + i)) / i;
  }
  return Math.round(c);
}

// 生成所有交错下标序列。每个序列是 'a'/'b' 的串，长度 n+m，
// 其中 'a' 恰好 n 个、'b' 恰好 m 个，且各自相对顺序不变。
export function* interleavings(n, m) {
  const path = [];
  function* walk(i, j) {
    if (i === n && j === m) {
      yield path.slice();
      return;
    }
    if (i < n) {
      path.push('a');
      yield* walk(i + 1, j);
      path.pop();
    }
    if (j < m) {
      path.push('b');
      yield* walk(i, j + 1);
      path.pop();
    }
  }
  yield* walk(0, 0);
}

function runSchedule(state, endpoint, keyValue, schedule) {
  const tables = state.tables;
  const effects = [];
  const cursor = { a: 0, b: 0 };
  const done = { a: false, b: false };

  const getTable = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };

  const step = (side) => {
    if (done[side]) return;
    const steps = endpoint.steps ?? [];
    const idx = cursor[side];
    if (idx >= steps.length) {
      done[side] = true;
      return;
    }
    cursor[side] += 1;
    const s = steps[idx];
    if (s.op === 'insert' || s.op === 'read' || s.op === 'lock') {
      const t = getTable(s.table);
      const key = s.key === KEY_PLACEHOLDER ? keyValue : s.key;
      if (s.op === 'read') {
        if (t.has(key)) done[side] = true;
        return;
      }
      if (s.op === 'lock') return;
      if (t.has(key) && s.unique) {
        done[side] = true;
        return;
      }
      if (!t.has(key)) t.set(key, { status: null });
      return;
    }
    if (s.op === 'effect') {
      effects.push({ side, name: s.name, rows: s.rows });
      return;
    }
    if (s.op === 'return' || s.op === 'throw') {
      done[side] = true;
    }
  };

  for (const side of schedule) {
    step(side);
    if (done.a && done.b) break;
  }
  // 某个请求先结束后，剩下的步骤仍要继续（它自己的后续语句还要跑）。
  while (!done.a) step('a');
  while (!done.b) step('b');

  return effects.reduce((a, e) => a + e.rows, 0);
}

export function explore(spec, endpoint, keyValue) {
  const steps = endpoint.steps ?? [];
  if (!endpoint.idempotency) {
    // 没有去重键就没有「同键」这回事：两个请求本来就是两次不同的意图，
    // 各执行一次不是重复。硬跑交错会把正常行为算成重复。
    return { ok: false, reason: '没有去重键，无法构造同键并发', maxEffects: 0, schedules: 0, worst: null };
  }
  if (steps.length === 0) {
    return { ok: false, reason: '端点没有 steps，无法交错', maxEffects: 0, schedules: 0, worst: null };
  }
  const n = steps.length;
  const total = interleaveCount(n, n);
  if (total > INTERLEAVE_LIMIT) {
    return { ok: false, reason: `交错数 ${total} 超过上限 ${INTERLEAVE_LIMIT}`, maxEffects: 0, schedules: 0, worst: null };
  }
  let maxEffects = 0;
  let worst = null;
  let count = 0;
  for (const schedule of interleavings(n, n)) {
    const state = { tables: new Map(), effects: [] };
    const got = runSchedule(state, endpoint, keyValue, schedule);
    count += 1;
    if (got > maxEffects) {
      maxEffects = got;
      worst = schedule.join('');
    }
  }
  return { ok: true, reason: '', maxEffects, schedules: count, worst };
}
