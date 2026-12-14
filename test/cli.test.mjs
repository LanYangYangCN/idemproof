import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin/idemproof.mjs');
const ex = (name) => join(ROOT, 'examples', name);

// 清掉 NODE_TEST_CONTEXT：否则被测进程会以为自己也是测试运行器（铁律 33）。
function run(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
}

test('analyze 正例：退出码 0，屏幕上说「通过（最多一次）」', () => {
  const p = run(['analyze', ex('ok-keyed-post.json')]);
  assert.equal(p.status, 0);
  assert.match(p.stdout, /^结论 {2}通过（最多一次）$/m);
  assert.match(p.stdout, /^退出码 0$/m);
});

test('analyze 缺键：退出码 1，并报 IP001', () => {
  const p = run(['analyze', ex('no-key.json')]);
  assert.equal(p.status, 1);
  assert.match(p.stdout, /IP001/);
  assert.match(p.stdout, /可能重复/);
});

test('analyze 弃权：退出码 3，并报 IP040', () => {
  const p = run(['analyze', ex('bad-expr.json')]);
  assert.equal(p.status, 3);
  assert.match(p.stdout, /IP040/);
  assert.match(p.stdout, /^退出码 3$/m);
});

test('analyze --json 是合法 JSON，且带 bound/measured/interleaved', () => {
  const p = run(['analyze', ex('claim-late.json'), '--json']);
  assert.equal(p.status, 1);
  const d = JSON.parse(p.stdout);
  assert.equal(d.service, 'ledger');
  assert.equal(d.endpoints.length, 1);
  const e = d.endpoints[0];
  assert.equal(e.bound, 'many');
  assert.equal(e.measured, 1);
  assert.equal(e.interleaved, 2);
  assert.ok(Array.isArray(e.guards) && e.guards.length === 6);
  assert.ok(e.findings.some((f) => f.code === 'IP006'));
});

test('analyze --guards 追加六守卫明细', () => {
  const p = run(['analyze', ex('ok-keyed-post.json'), '--guards']);
  assert.equal(p.status, 0);
  assert.match(p.stdout, /守卫 POST \/orders/);
  assert.match(p.stdout, /G6 窗口覆盖/);
});

test('rules：退出码 0，15 条规则全部打印', () => {
  const p = run(['rules']);
  assert.equal(p.status, 0);
  for (const code of ['IP001', 'IP005', 'IP006', 'IP010', 'IP011', 'IP040', 'IP043']) {
    assert.ok(p.stdout.includes(code), `缺少 ${code}`);
  }
  const rows = p.stdout.split('\n').filter((l) => /^IP\d{3}/.test(l));
  assert.equal(rows.length, 15);
});

test('replay：退出码 0，列出每次尝试', () => {
  const p = run(['replay', ex('volatile-key.json')]);
  assert.equal(p.status, 0);
  assert.match(p.stdout, /^重放 POST \/orders$/m);
  assert.match(p.stdout, /副作用合计 3 次/);
});

test('replay 序号越界：退出码 2', () => {
  const p = run(['replay', ex('ok-keyed-post.json'), '9']);
  assert.equal(p.status, 2);
  assert.match(p.stderr, /超出范围/);
});

test('interleave：退出码 0，并说明这是描述型命令', () => {
  const p = run(['interleave', ex('claim-late.json')]);
  assert.equal(p.status, 0);
  assert.match(p.stdout, /最大副作用 2 次/);
  assert.match(p.stdout, /描述型命令/);
});

test('guards：退出码 0，六行齐全', () => {
  const p = run(['guards', ex('caches-500.json')]);
  assert.equal(p.status, 0);
  const rows = p.stdout.split('\n').filter((l) => /^G\d /.test(l));
  assert.equal(rows.length, 6);
  assert.match(p.stdout, /G5 失败不缓存 FAIL/);
});

test('crosscheck：两边一致时退出码 0', () => {
  const p = run(['crosscheck', ex('ok-keyed-post.json')]);
  assert.equal(p.status, 0);
  assert.match(p.stdout, /两边一致/);
});

test('文件不存在：退出码 2，stderr 说清路径', () => {
  const p = run(['analyze', join(ROOT, 'examples', 'nope.json')]);
  assert.equal(p.status, 2);
  assert.match(p.stderr, /文件不存在/);
});

test('坏 JSON：退出码 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idemproof-'));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{ "service": ', 'utf8');
  const p = run(['analyze', bad]);
  assert.equal(p.status, 2);
  assert.match(p.stderr, /不是合法 JSON/);
});

test('规格错误：退出码 2，并逐条列出字段路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idemproof-'));
  const bad = join(dir, 'spec.json');
  writeFileSync(
    bad,
    JSON.stringify({ service: 'x', retry: { attempts: 0, on: [] }, endpoints: [] }),
    'utf8',
  );
  const p = run(['analyze', bad]);
  assert.equal(p.status, 2);
  assert.match(p.stderr, /retry\.attempts/);
  assert.match(p.stderr, /\$\.endpoints/);
});

test('未知命令：退出码 2，并打印用法', () => {
  const p = run(['frobnicate']);
  assert.equal(p.status, 2);
  assert.match(p.stderr, /不认识的命令/);
  assert.match(p.stderr, /idemproof analyze/);
});

test('无参数：退出码 0，打印用法', () => {
  const p = run([]);
  assert.equal(p.status, 0);
  assert.match(p.stdout, /idemproof analyze/);
});
