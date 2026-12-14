#!/usr/bin/env node
// 规则表 ↔ 发射点 ↔ 见证 的双向对账。
//
// 一条「声明了但永远不会触发」的规则比没有规则更糟：读者会以为它在守着什么。
// 所以这里不查文档，只查可执行的事实：
//   1. 编号唯一、升序、按分组连续；
//   2. 规则表里的每个编号，在 src/ 里真的有一个发射点；
//   3. src/ 里出现的每个 IPxxx，都在规则表里（没有幽灵编号）；
//   4. 每条规则声明的见证，真的能让它触发（跑夹具、读 findings）；
//   5. 弃权码集合与 04x 分组是同一个集合（两份声明不许互相否定）；
//   6. outcome 的每个取值都有中文标签（渲染层不会打出英文）。

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { RULES, GROUPS, outcomeOf } from '../src/rules.mjs';
import { EXIT_CODES, ABSTAIN_CODES, SEVERITY_LABEL, BOUND_LABEL, OUTCOME_LABEL } from '../src/verdict.mjs';
import { displayWidth } from '../src/text.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const BIN = join(ROOT, 'bin/idemproof.mjs');
const checks = [];

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    checks.push({ name, ok: false, detail: err.message });
  }
}

const allSrcFiles = readdirSync(SRC).filter((f) => f.endsWith('.mjs'));
const srcFiles = allSrcFiles.filter((f) => f !== 'index.mjs');
const srcText = new Map(allSrcFiles.map((f) => [f, readFileSync(join(SRC, f), 'utf8')]));
// 发射点只在「不是规则表本身」的文件里找：rules.mjs 里每条规则都有 code，
// 把它算进去等于自己给自己作证。
const emitText = [...srcText.entries()]
  .filter(([f]) => f !== 'rules.mjs')
  .map(([, t]) => t)
  .join('\n');

await check('规则编号唯一且严格升序', () => {
  const codes = RULES.map((r) => r.code);
  assert(new Set(codes).size === codes.length, '有重复编号');
  assert(/^IP\d{3}$/.test(codes[0]), `编号格式不对：${codes[0]}`);
  for (let i = 1; i < codes.length; i += 1) {
    assert(codes[i] > codes[i - 1], `不是升序：${codes[i - 1]} 之后是 ${codes[i]}`);
  }
  return `${RULES.length} 条`;
});

// 分组用显式区间，不用「十位数字」：IP010 / IP011 的十位是 1，
// 按十位分会掉进「键」那个空桶（铁律 109）。
await check('编号按分组连续', () => {
  const nums = RULES.map((r) => Number(r.code.slice(2)));
  const stray = nums.filter((n) => !GROUPS.some((g) => n >= g.from && n <= g.to));
  assert(stray.length === 0, `编号落在所有分组之外：${stray.map((n) => `IP${String(n).padStart(3, '0')}`).join(',')}`);
  for (const g of GROUPS) {
    const mine = nums.filter((n) => n >= g.from && n <= g.to).sort((a, b) => a - b);
    assert(mine.length > 0, `${g.name}（${g.from}–${g.to}）一条规则都没有`);
    mine.forEach((n, i) => assert(n === g.from + i, `${g.name} 编号不连续：${n} 之前缺一条`));
  }
  return GROUPS.map((g) => `${g.name} ${nums.filter((n) => n >= g.from && n <= g.to).length}`).join(' · ');
});

await check('每条规则在 src/ 里有发射点', () => {
  const missing = RULES.filter((r) => !emitText.includes(`'${r.code}'`)).map((r) => r.code);
  assert(missing.length === 0, `没有发射点：${missing.join(',')}`);
  return `${RULES.length}/${RULES.length}`;
});

await check('src/ 里没有规则表之外的编号', () => {
  const known = new Set(RULES.map((r) => r.code));
  const found = new Set(emitText.match(/IP\d{3}/g) ?? []);
  const ghosts = [...found].filter((c) => !known.has(c));
  assert(ghosts.length === 0, `幽灵编号：${ghosts.join(',')}`);
  return `${found.size} 个编号全部有定义`;
});

await check('每条规则的级别与后果都能被渲染层翻译', () => {
  for (const r of RULES) {
    assert(Object.hasOwn(SEVERITY_LABEL, r.severity), `${r.code} 级别 ${r.severity} 没有标签`);
    assert(Object.hasOwn(OUTCOME_LABEL, r.outcome), `${r.code} 后果 ${r.outcome} 没有标签`);
    assert(r.title.trim() !== '', `${r.code} 标题为空`);
    assert(r.when.trim() !== '', `${r.code} 缺少 when`);
    assert(r.consequence.trim() !== '', `${r.code} 缺少 consequence`);
  }
  const titles = RULES.map((r) => r.title);
  assert(new Set(titles).size === titles.length, '有重复标题');
  return `${RULES.length} 条 / ${new Set(RULES.map((r) => r.severity)).size} 档级别 / ${new Set(RULES.map((r) => r.outcome)).size} 类后果`;
});

// 这是最容易分叉的一处：verdict.mjs 手写一个 Set，规则表另写一段编号，
// 两边漂移时屏幕上会出现「结论不完整」但退出码 1，或者反过来。
await check('弃权码集合与规则表的 outcome=abstain 是同一个集合', () => {
  const fromRules = RULES.filter((r) => r.outcome === 'abstain').map((r) => r.code).sort();
  const fromVerdict = [...ABSTAIN_CODES].sort();
  assert(
    fromRules.join(',') === fromVerdict.join(','),
    `规则表说 [${fromRules.join(',')}]，verdict.mjs 说 [${fromVerdict.join(',')}]`,
  );
  return `${fromRules.length} 个弃权码`;
});

await check('每个结论都有退出码，且弃权只可能是 3', () => {
  assert(EXIT_CODES.abstained === 3, `弃权退出码是 ${EXIT_CODES.abstained}`);
  assert(EXIT_CODES.clean === 0 && EXIT_CODES.notes === 0, '干净/只有提示必须是 0');
  assert(EXIT_CODES.warning === 1 && EXIT_CODES.error === 1, '警告/错误必须是 1');
  assert(EXIT_CODES.usage === 2, '用法错误必须是 2');
  assert(Object.keys(BOUND_LABEL).length === 3, 'bound 只能是三个值');
  return Object.entries(EXIT_CODES).map(([k, v]) => `${k}=${v}`).join(' ');
});

const fixtureRules = RULES.filter((r) => r.witness.kind === 'fixture');

await check('夹具见证文件都存在', () => {
  const missing = fixtureRules.filter((r) => !existsSync(join(ROOT, r.witness.file))).map((r) => r.witness.file);
  assert(missing.length === 0, `缺文件：${missing.join(', ')}`);
  return `${fixtureRules.length} 个夹具 / ${new Set(fixtureRules.map((r) => r.witness.file)).size} 个文件`;
});

await check('每条夹具见证都真的让对应规则触发', () => {
  const bad = [];
  const cache = new Map();
  for (const r of fixtureRules) {
    let parsed = cache.get(r.witness.file);
    if (!parsed) {
      const p = spawnSync(process.execPath, [BIN, 'analyze', join(ROOT, r.witness.file), '--json'], {
        encoding: 'utf8',
      });
      try {
        parsed = JSON.parse(p.stdout);
      } catch {
        bad.push(`${r.code}: 输出不是 JSON（${(p.stderr || p.stdout).trim().slice(0, 60)}）`);
        continue;
      }
      cache.set(r.witness.file, parsed);
    }
    const codes = new Set(parsed.endpoints.flatMap((e) => e.findings.map((f) => f.code)));
    if (!codes.has(r.code)) bad.push(`${r.code}: 夹具没触发它，实际 [${[...codes].join(',')}]`);
  }
  assert(bad.length === 0, bad.join('；'));
  return `${fixtureRules.length}/${fixtureRules.length}`;
});

await check('变异见证在 scripts/mutate.mjs 里存在', () => {
  const mutations = RULES.filter((r) => r.witness.kind === 'mutation');
  const mutatePath = join(ROOT, 'scripts/mutate.mjs');
  assert(existsSync(mutatePath), 'scripts/mutate.mjs 不存在');
  const mutate = readFileSync(mutatePath, 'utf8');
  for (const m of mutations) {
    assert(mutate.includes(`id: '${m.witness.id}'`), `${m.code} 的变异 ${m.witness.id} 不在 mutate.mjs 里`);
  }
  return `${mutations.length} 条只靠变异触发`;
});

await check('rules 命令输出覆盖每一条规则', () => {
  const p = spawnSync(process.execPath, [BIN, 'rules'], { encoding: 'utf8' });
  assert(p.status === 0, `rules 退出码 ${p.status}（应该是 0，它不读 spec 也不判问题）`);
  for (const r of RULES) assert(p.stdout.includes(r.code), `输出里没有 ${r.code}`);
  const rows = p.stdout.split('\n').filter((l) => /^IP\d{3}/.test(l));
  assert(rows.length === RULES.length, `打印了 ${rows.length} 行，规则表有 ${RULES.length} 条`);
  return `${rows.length} 行`;
});

await check('index.mjs 的每个名字都能从对应模块导入', async () => {
  const index = srcText.get('index.mjs');
  const re = /export \{([^}]+)\} from '\.\/([^']+)';/g;
  const declared = [];
  let m;
  while ((m = re.exec(index)) !== null) {
    const names = m[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        // `parse as parseKeyExpr` 里的 parse 才是模块里的名字。
        const [local, alias] = s.split(/\s+as\s+/);
        return { local: local.trim(), exported: (alias ?? local).trim() };
      });
    for (const n of names) declared.push({ name: n.local, exported: n.exported, file: m[2] });
  }
  assert(declared.length > 0, 'index.mjs 里没有 export 行');
  const modules = new Map();
  for (const { file } of declared) {
    if (modules.has(file)) continue;
    modules.set(file, await import(pathToFileURL(join(SRC, file)).href));
  }
  const missing = declared.filter(({ name, file }) => !(name in modules.get(file)));
  assert(missing.length === 0, `模块里没有这些名字：${missing.map((x) => `${x.file}#${x.name}`).join(', ')}`);
  const aliased = declared.filter((d) => d.local !== d.exported).length;
  return `${declared.length} 个名字 / ${modules.size} 个模块${aliased > 0 ? ` / ${aliased} 个别名` : ''}`;
});

await check('src/ 下每个模块都被 index.mjs 引用', () => {
  const index = srcText.get('index.mjs');
  const orphans = srcFiles.filter((f) => !index.includes(`'./${f}'`));
  assert(orphans.length === 0, `没有进 index.mjs：${orphans.join(', ')}`);
  return `${srcFiles.length} 个模块`;
});

await check('src/ 里的 export 都被 index.mjs 收录', () => {
  const index = srcText.get('index.mjs');
  const orphans = [];
  for (const [file, text] of srcText) {
    if (file === 'index.mjs') continue;
    for (const m of text.matchAll(/^export (?:async )?function (\w+)/gm)) {
      if (!index.includes(m[1])) orphans.push(`${file}#${m[1]}`);
    }
    for (const m of text.matchAll(/^export const (\w+)/gm)) {
      if (!index.includes(m[1])) orphans.push(`${file}#${m[1]}`);
    }
  }
  assert(orphans.length === 0, `模块导出但 index 没收录：${orphans.join(', ')}`);
  return '无孤儿导出';
});

await check('outcomeOf 对每条规则都返回它自己声明的 outcome', () => {
  const bad = RULES.filter((r) => outcomeOf(r.code) !== r.outcome).map((r) => r.code);
  assert(bad.length === 0, `查表结果不一致：${bad.join(',')}`);
  assert(outcomeOf('IP999') === 'unknown', '未知编号应该返回 unknown');
  return `${RULES.length} 条一致`;
});

let width = 0;
for (const c of checks) width = Math.max(width, displayWidth(c.name));
const pad = (s) => s + ' '.repeat(Math.max(0, width - displayWidth(s)));

console.log('规则同步对账');
console.log('-'.repeat(width + 44));
for (const c of checks) {
  console.log(`${c.ok ? 'ok  ' : 'FAIL'}  ${pad(c.name)}  ${c.detail}`);
}
const failed = checks.filter((c) => !c.ok);
console.log('');
if (failed.length === 0) {
  console.log(`${checks.length} 项对账全部通过 —— 规则表、发射点、见证三者一致`);
  console.log('退出码 0');
  process.exitCode = 0;
} else {
  console.log(`${failed.length} 项失败：`);
  for (const f of failed) console.log(`  ${f.name}: ${f.detail}`);
  console.log('退出码 1');
  process.exitCode = 1;
}
