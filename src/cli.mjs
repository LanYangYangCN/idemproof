// CLI。约定：
//   - 推断型命令（analyze）的退出码 = 裁决：0 干净 / 1 有问题 / 3 弃权
//   - 描述型命令（replay / interleave / rules / guards）一律退出码 0
//   - 用法错误、文件读不到、JSON 坏了 → 2（这是「工具没跑起来」，不是「被检查的东西有问题」）

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyze } from './analyze.mjs';
import { crosscheck } from './crosscheck.mjs';
import { renderAnalysis, renderReplay, renderInterleave, renderRules, renderGuards } from './report.mjs';
import { exitCodeFor } from './verdict.mjs';
import { SpecError } from './parse.mjs';

const USAGE = `idemproof — 判定一次重试会不会产生第二次副作用

用法
  idemproof analyze <spec.json> [--json] [--guards]
  idemproof replay <spec.json> [序号]
  idemproof interleave <spec.json> [序号]
  idemproof crosscheck <spec.json>
  idemproof rules
  idemproof guards <spec.json> [序号]

退出码
  0  干净（或只有提示）        1  有错误或警告
  2  工具没跑起来（用法/文件/JSON）   3  弃权（信息不足，不落进「干净」）`;

function fail(message) {
  process.stderr.write(`${message}\n`);
  return 2;
}

function readSpec(file) {
  const abs = resolve(file);
  if (!existsSync(abs)) {
    return { error: `文件不存在：${abs}` };
  }
  const text = readFileSync(abs, 'utf8');
  try {
    return { raw: JSON.parse(text), path: abs };
  } catch (err) {
    return { error: `不是合法 JSON：${err.message}` };
  }
}

function pickEndpoint(analysis, n) {
  if (n === undefined) return analysis.results[0] ?? null;
  const idx = Number(n);
  if (!Number.isInteger(idx) || idx < 1 || idx > analysis.results.length) return null;
  return analysis.results[idx - 1];
}

// JSON 输出要干净：AST 是内部结构，不进对外契约。
function toJSON(analysis) {
  return {
    service: analysis.spec.service,
    retry: analysis.spec.retry,
    summary: analysis.summary,
    endpoints: analysis.results.map((r) => ({
      method: r.endpoint.method,
      path: r.endpoint.path,
      bound: r.verdict.bound,
      stuck: r.verdict.stuck,
      measured: r.replay.totalEffects,
      interleaved: r.concurrency.ok ? r.concurrency.maxEffects : null,
      interleaveSchedules: r.concurrency.schedules,
      guards: r.guards.map((g) => ({ id: g.id, state: g.state, detail: g.detail })),
      findings: r.verdict.findings.map((f) => ({ code: f.code, severity: f.severity, message: f.message })),
      contradictions: r.verdict.contradictions,
      attempts: r.replay.attempts.map((a) => ({ no: a.no, key: a.key, status: a.status, deduped: a.deduped, effects: a.effects })),
    })),
  };
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (cmd === 'rules') {
    process.stdout.write(`${renderRules()}\n`);
    return 0;
  }

  // 先认命令再看参数：否则 `idemproof frobnicate` 会被报成「缺少 spec 文件」，
  // 屏幕上说的原因不是真原因（铁律 16）。
  const KNOWN = ['analyze', 'replay', 'interleave', 'guards', 'crosscheck'];
  if (!KNOWN.includes(cmd)) {
    return fail(`不认识的命令：${cmd}\n\n${USAGE}`);
  }

  const positional = rest.filter((a) => !a.startsWith('--'));
  const flags = new Set(rest.filter((a) => a.startsWith('--')));
  const file = positional[0];
  if (!file) return fail(`缺少 spec 文件\n\n${USAGE}`);

  const got = readSpec(file);
  if (got.error) return fail(got.error);

  let analysis;
  try {
    analysis = analyze(got.raw);
  } catch (err) {
    if (err instanceof SpecError) {
      process.stderr.write(`规格有 ${err.problems.length} 处问题：\n`);
      for (const p of err.problems) process.stderr.write(`  ${p.path}: ${p.message}\n`);
      return 2;
    }
    throw err;
  }

  if (cmd === 'analyze') {
    if (flags.has('--json')) {
      process.stdout.write(`${JSON.stringify(toJSON(analysis), null, 2)}\n`);
    } else {
      process.stdout.write(`${renderAnalysis(analysis)}\n`);
      if (flags.has('--guards')) {
        for (const r of analysis.results) process.stdout.write(`\n${renderGuards(r)}\n`);
      }
    }
    return exitCodeFor(analysis.worst ? analysis.worst.verdict : { bound: 'unknown', errors: [], warnings: [] });
  }

  if (cmd === 'replay') {
    const r = pickEndpoint(analysis, positional[1]);
    if (!r) return fail(`端点序号超出范围（共 ${analysis.results.length} 个）`);
    process.stdout.write(`${renderReplay(r)}\n`);
    return 0;
  }

  if (cmd === 'interleave') {
    const r = pickEndpoint(analysis, positional[1]);
    if (!r) return fail(`端点序号超出范围（共 ${analysis.results.length} 个）`);
    process.stdout.write(`${renderInterleave(r)}\n`);
    return 0;
  }

  if (cmd === 'guards') {
    const r = pickEndpoint(analysis, positional[1]);
    if (!r) return fail(`端点序号超出范围（共 ${analysis.results.length} 个）`);
    process.stdout.write(`${renderGuards(r)}\n`);
    return 0;
  }

  if (cmd === 'crosscheck') {
    const rows = crosscheck(got.raw);
    const bad = rows.filter((r) => !r.consistent);
    const lines = [`静态 ↔ 实测 对账（${rows.length} 个端点）`, ''];
    for (const r of rows) {
      lines.push(`${r.consistent ? 'ok  ' : 'FAIL'}  ${r.endpoint}  静态=${r.staticBound}  实测=${r.measured}  并发=${r.interleaved ?? '未跑'}`);
    }
    lines.push('');
    lines.push(bad.length === 0 ? '两边一致' : `${bad.length} 处互相否定`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return bad.length === 0 ? 0 : 1;
  }

  // KNOWN 白名单已经拦住了所有其他取值。走到这里说明白名单和分支不同步 ——
  // 这是一个内部错误，必须炸掉而不是静默返回一个「看起来正常」的退出码。
  throw new Error(`内部错误：命令 ${cmd} 通过了白名单但没有对应分支`);
}