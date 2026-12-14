#!/usr/bin/env node
// 变异测试：改坏一行源码，断言测试**真的红在预期的那一条**。
//
// 三条纪律（都是踩过坑才写下来的）：
//   1. 先断言基线全绿 —— 基线本来就红的话，后面每个变异都会被算成「抓住」；
//   2. 存活要补断言，不删变异 —— 删掉变异等于把「没测到」说成「测过了」；
//   3. 会改写源码的脚本必须加互斥锁 + 启动快照 + 退出逐字节比对。
//      光靠 finally 不够：进程被 Ctrl-C 或者自己抛未捕获异常时 finally 不一定跑到。

import { readFileSync, writeFileSync, existsSync, unlinkSync, openSync, closeSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK = join(ROOT, 'scripts', '.mutate.lock');
const SRC = join(ROOT, 'src');

const MUTATIONS = [
  {
    id: 'M01',
    file: 'src/keyexpr.mjs',
    find: "const VOLATILE_VARS = new Set(['requestId', 'traceId', 'attempt', 'spanId', 'retryIndex']);",
    replace: "const VOLATILE_VARS = new Set(['traceId', 'attempt', 'spanId', 'retryIndex']);",
    expect: 'volatileRefs 把调用和变量分开报',
  },
  {
    id: 'M02',
    file: 'src/keyexpr.mjs',
    find: 'return value === null || value === undefined ? \'\' : String(value);',
    replace: 'return String(value);',
    expect: 'evaluate 对缺失变量返回空串而不是 undefined',
  },
  {
    id: 'M03',
    file: 'src/guards.mjs',
    find: "s.op === 'insert' && s.unique && s.table === store",
    replace: "s.op === 'insert' && s.unique",
    expect: 'G4：insert 到别的表不算排他',
  },
  {
    id: 'M04',
    file: 'src/guards.mjs',
    find: "if (!stepsKnown) {\n    guards.push(guard('G1', 'unknown', '端点没有 steps，无法确认有没有副作用', { code: 'IP041' }));",
    replace: "if (false) {\n    guards.push(guard('G1', 'unknown', '端点没有 steps，无法确认有没有副作用', { code: 'IP041' }));",
    expect: 'G1：缺 steps 是 unknown（IP041），不是「没有副作用」',
  },
  {
    id: 'M05',
    file: 'src/guards.mjs',
    find: "} else if (idem.windowMs < retry.maxSpanMs) {",
    replace: "} else if (idem.windowMs > retry.maxSpanMs) {",
    expect: 'G6：窗口短于跨度 → fail IP010',
  },
  {
    id: 'M06',
    file: 'src/execute.mjs',
    find: 'return no <= 1 ? 0 : 5000 * (2 ** (no - 1) - 1);',
    replace: 'return no <= 1 ? 0 : 1000 * (2 ** (no - 1) - 1);',
    expect: 'deliver：窗口在第二跳过期 → 表被清空，副作用再来一次',
  },
  {
    id: 'M07',
    file: 'src/execute.mjs',
    find: 'store.set(keyValue, { status: outcome.status ?? 500, at: no, effects: outcome.effects, cachedError: true });',
    replace: 'if (!store.has(keyValue)) store.set(keyValue, { status: outcome.status ?? 500, at: no, effects: outcome.effects, cachedError: true });',
    expect: 'deliver：cachesErrors 覆盖占位记录，后续跳拿到 500 且 stuck',
  },
  {
    id: 'M08',
    file: 'src/execute.mjs',
    find: 'outcome.status = hit.status ?? 409;',
    replace: 'outcome.status = hit.status ?? 200;',
    expect: 'runAttempt：占位中没有最终状态时返回 409，不返回假的 200',
  },
  {
    id: 'M09',
    file: 'src/execute.mjs',
    find: "if (typeof outcome.status === 'number') {\n    if (outcome.status >= 500 && retry.on.includes('5xx')) return true;",
    replace: "if (false) {\n    if (outcome.status >= 500 && retry.on.includes('5xx')) return true;",
    expect: 'shouldRetry：throw 携带 500 也算 5xx（不能只看 reason 字符串）',
  },
  {
    id: 'M10',
    file: 'src/concurrent.mjs',
    find: 'if (t.has(key) && s.unique) {\n        done[side] = true;\n        return;\n      }',
    replace: 'if (t.has(key) && s.unique) {\n        return;\n      }',
    expect: 'explore：排他先行时并发最大副作用是 1',
  },
  {
    id: 'M11',
    file: 'src/concurrent.mjs',
    find: 'if (!endpoint.idempotency) {',
    replace: 'if (false) {',
    expect: 'explore：没有去重键时不跑（没有「同键」这回事）',
  },
  {
    id: 'M12',
    file: 'src/parse.mjs',
    find: 'if (!allowed.includes(k)) {',
    replace: 'if (false) {',
    expect: '未知顶层字段报错，不静默忽略',
  },
  {
    id: 'M13',
    file: 'src/verdict.mjs',
    find: "if (dupErrors.length > 0) bound = 'many';",
    replace: "if (errors.length > 0) bound = 'many';",
    expect: 'IP003（lost）→ bound 仍是 once，但 lost=true',
  },
  {
    id: 'M14',
    file: 'src/verdict.mjs',
    find: 'if (bound === \'once\' && measured > 1) {',
    replace: 'if (bound === \'once\' && measured >= 1) {',
    expect: 'analyze 正例：退出码 0，屏幕上说「通过（最多一次）」',
  },
  {
    id: 'M15',
    file: 'src/verdict.mjs',
    find: "else if (abstains.length > 0 || unverifiable.length > 0) bound = 'unknown';",
    replace: "else if (abstains.length > 0) bound = 'unknown';",
    expect: 'IP008（unverifiable）→ unknown（方法幂等不等于副作用一次）',
  },
];

function sha(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

// ── 互斥锁 ────────────────────────────────────────────────────────
if (existsSync(LOCK)) {
  const pid = Number(readFileSync(LOCK, 'utf8').trim());
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch {
    alive = false;
  }
  if (alive) {
    console.error(`另一个 mutate 正在跑（pid ${pid}），退出`);
    process.exit(1);
  }
  console.error(`清掉上一次留下的锁（pid ${pid} 已经不在了）`);
  unlinkSync(LOCK);
}
closeSync(openSync(LOCK, 'w'));
writeFileSync(LOCK, String(process.pid));

// ── 启动快照 + 退出逐字节比对 ─────────────────────────────────────
const FILES = readdirSync(SRC).filter((f) => f.endsWith('.mjs')).map((f) => join(SRC, f));
const SNAPSHOT = new Map(FILES.map((f) => [f, readFileSync(f)]));
const SNAPSHOT_HASH = new Map(FILES.map((f) => [f, sha(f)]));

function restoreAll() {
  const dirty = [];
  for (const [f, buf] of SNAPSHOT) {
    if (!readFileSync(f).equals(buf)) {
      writeFileSync(f, buf);
      dirty.push(f);
    }
  }
  return dirty;
}

let exiting = false;
process.on('exit', (code) => {
  if (exiting) return;
  exiting = true;
  const dirty = restoreAll();
  if (dirty.length > 0) {
    console.error(`\n退出时发现被改动的文件，已恢复：${dirty.map((f) => f.replace(`${ROOT}/`, '')).join(', ')}`);
  }
  if (existsSync(LOCK)) unlinkSync(LOCK);
  const drift = FILES.filter((f) => sha(f) !== SNAPSHOT_HASH.get(f));
  if (drift.length > 0) {
    console.error(`逐字节比对失败：${drift.join(', ')}`);
    process.exitCode = 1;
  }
  if (code === undefined) process.exitCode = 0;
});

function runTests() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--test', ...readdirSync(join(ROOT, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => join(ROOT, 'test', f))], {
    encoding: 'utf8',
    cwd: ROOT,
    env,
  });
}

function failedNames(stdout) {
  return [...stdout.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].trim());
}

// ── 1. 基线必须全绿 ───────────────────────────────────────────────
const baseline = runTests();
const baselineFails = failedNames(baseline.stdout);
if (baseline.status !== 0 || baselineFails.length > 0) {
  console.error('基线不是全绿，先修基线：');
  for (const n of baselineFails) console.error(`  - ${n}`);
  process.exit(1);
}
const baselineCount = Number(/^# tests (\d+)$/m.exec(baseline.stdout)?.[1] ?? 0);
console.log(`基线全绿：${baselineCount} 个用例`);
console.log(`变异 ${MUTATIONS.length} 个`);
console.log('');

// ── 2. 逐个变异 ───────────────────────────────────────────────────
const results = [];
for (const m of MUTATIONS) {
  const path = join(ROOT, m.file);
  const original = readFileSync(path, 'utf8');
  if (!original.includes(m.find)) {
    results.push({ ...m, caught: false, note: '变异锚点没找到（源码变了？）' });
    continue;
  }
  writeFileSync(path, original.replace(m.find, m.replace));
  let out;
  try {
    out = runTests();
  } finally {
    writeFileSync(path, original);
  }
  const fails = failedNames(out.stdout);
  const caught = fails.includes(m.expect);
  results.push({
    ...m,
    caught,
    note: caught ? '' : fails.length === 0 ? '测试仍然全绿（变异存活）' : `红在了别处：${fails.slice(0, 3).join(' / ')}`,
  });
}

// ── 3. 报告 ───────────────────────────────────────────────────────
for (const r of results) {
  const status = r.caught ? '抓住' : '存活';
  console.log(`${status}  ${r.id}  ${r.file.replace('src/', '')}  → ${r.expect}${r.note ? `\n         ${r.note}` : ''}`);
}
const caught = results.filter((r) => r.caught).length;
const alive = results.length - caught;
console.log('');
console.log(`${caught}/${results.length} 个变异被抓住，${alive} 个存活`);

const drift = FILES.filter((f) => sha(f) !== SNAPSHOT_HASH.get(f));
if (drift.length > 0) {
  console.log(`源码漂移：${drift.join(', ')}`);
  process.exitCode = 1;
} else if (alive > 0) {
  console.log('存活不是删掉变异就完事：补一条能区分这行行为的断言，再跑一次。');
  process.exitCode = 1;
} else {
  console.log('退出码 0');
  process.exitCode = 0;
}
