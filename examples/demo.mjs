#!/usr/bin/env node
// 八个场景，一条命令看完整条判据链。
// 输出会被 README 逐字节引用（scripts/check-readme-commands.mjs 会重跑比对），
// 所以这里的每一列都必须由 analyze() 的结果算出来，不能手写。

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from '../src/analyze.mjs';
import { statusLabel, BOUND_LABEL } from '../src/verdict.mjs';
import { table, displayWidth } from '../src/text.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const SCENARIOS = [
  { file: 'ok-keyed-post.json', title: '正例：稳定键 + 唯一约束 + 排他先行' },
  { file: 'no-key.json', title: 'POST 有副作用却没有幂等键' },
  { file: 'volatile-key.json', title: '键里带 requestId，每次重试都是新键' },
  { file: 'constant-key.json', title: '键是常量，不同意图被合并' },
  { file: 'claim-late.json', title: '先记账再占位，并发窗口内双执行' },
  { file: 'check-then-act.json', title: '先查后写且无唯一约束' },
  { file: 'caches-500.json', title: '失败响应被写进去重表' },
  { file: 'short-window.json', title: '去重窗口短于重试跨度' },
  { file: 'bad-expr.json', title: '键表达式解析不了' },
];

const rows = [['#', '场景', '结论', '实测', '并发', '规则']];
const tally = { 通过: 0, 有警告: 0, 不通过: 0, 弃权: 0 };

for (const [i, s] of SCENARIOS.entries()) {
  const raw = JSON.parse(readFileSync(join(HERE, s.file), 'utf8'));
  const a = analyze(raw);
  const r = a.results[0];
  const v = r.verdict;
  const status = statusLabel(v);
  tally[status] = (tally[status] ?? 0) + 1;
  const codes = [...new Set(v.findings.map((f) => f.code))].join(',') || '—';
  rows.push([
    String(i + 1),
    s.title,
    `${status}（${BOUND_LABEL[v.bound]}）`,
    `${r.replay.totalEffects} 次`,
    r.concurrency.ok ? `${r.concurrency.maxEffects} 次` : '未跑',
    codes,
  ]);
}

const width = Math.max(...rows.map((r) => displayWidth(r[1])));
const padded = rows.map((r, i) => (i === 0 ? r : [r[0], r[1] + ' '.repeat(width - displayWidth(r[1])), ...r.slice(2)]));

console.log(`idemproof demo · ${SCENARIOS.length} 个场景`);
console.log('');
console.log(table(padded, { max: 40 }));
console.log('');
console.log(
  `汇总：${tally.通过} 通过 / ${tally.有警告} 有警告 / ${tally.不通过} 不通过 / ${tally.弃权} 弃权`,
);
console.log('退出码 0（演示不判问题）');
