// 渲染层。所有「给人看」的字符串都在这里生成，CLI 只负责选。
//
// 一条纪律：屏幕上说的原因必须是真的原因（铁律 16）。
// 所以每个结论下面都跟一行「依据」，说明它是由哪条规则、哪个位置推出来的。

import { SEVERITY_LABEL, BOUND_LABEL, statusLabel, exitCodeFor } from './verdict.mjs';
import { RULES, GROUPS } from './rules.mjs';
import { GUARD_TITLES } from './guards.mjs';
import { table, padRight } from './text.mjs';

const GUARD_MARK = { pass: 'ok', fail: 'FAIL', unknown: '??' };

function guardLine(guards) {
  return guards.map((g) => `${g.id}:${GUARD_MARK[g.state]}`).join('  ');
}

function findingBlock(findings) {
  if (findings.length === 0) return ['  未发现规则命中'];
  const rows = [['规则', '级别', '说明']];
  for (const f of findings) rows.push([f.code, SEVERITY_LABEL[f.severity], f.message]);
  return table(rows).split('\n').map((l) => `  ${l}`);
}

function endpointBlock(result, index) {
  const { endpoint, guards, replay, concurrency, verdict } = result;
  const lines = [];
  lines.push(`${index + 1}. ${endpoint.method} ${endpoint.path}`);
  lines.push(`   上界      ${BOUND_LABEL[verdict.bound]}${verdict.stuck ? '（重试会卡死）' : ''}`);
  const attemptWord = replay.attempts.length === 1 ? '只投递一次' : `重试 ${replay.attempts.length - 1} 次`;
  lines.push(`   实测      ${replay.totalEffects} 次副作用（${attemptWord}）`);
  if (concurrency.ok) {
    lines.push(`   并发      ${concurrency.maxEffects} 次（交错 ${concurrency.schedules} 种${concurrency.worst ? `，最坏 ${concurrency.worst}` : ''}）`);
  } else {
    lines.push(`   并发      未跑：${concurrency.reason}`);
  }
  lines.push(`   守卫      ${guardLine(guards)}`);
  for (const c of verdict.contradictions) lines.push(`   对账      ${c}`);
  lines.push('');
  lines.push(...findingBlock(verdict.findings));
  return lines;
}

export function renderAnalysis(analysis) {
  const lines = [];
  const { spec, results, summary } = analysis;
  lines.push(`idemproof · ${spec.service} · ${summary.endpoints} 个端点`);
  lines.push('');
  const worst = analysis.worst;
  const status = worst ? statusLabel(worst.verdict) : '无端点';
  lines.push(`结论  ${status}（${BOUND_LABEL[worst ? worst.verdict.bound : 'unknown']}）`);
  lines.push(
    `分布  ${summary.many} 个可能重复 · ${summary.unknown} 个无法判定 · ${summary.once} 个最多一次` +
      (summary.stuck > 0 ? ` · ${summary.stuck} 个会卡死` : ''),
  );
  lines.push(`规则  ${summary.findings} 条命中 · ${summary.contradictions} 处静态与实测不一致`);
  lines.push('');
  lines.push('─'.repeat(64));
  for (const [i, r] of results.entries()) {
    lines.push('');
    lines.push(...endpointBlock(r, i));
  }
  lines.push('');
  lines.push('─'.repeat(64));
  lines.push(`退出码 ${exitCodeFor(worst ? worst.verdict : { bound: 'unknown', errors: [], warnings: [] })}`);
  return lines.join('\n');
}

export function renderReplay(result) {
  const lines = [];
  const { endpoint, replay } = result;
  lines.push(`重放 ${endpoint.method} ${endpoint.path}`);
  lines.push('');
  const rows = [['尝试', '键', '结果', '本次副作用', '去重命中']];
  for (const a of replay.attempts) {
    const outcome = a.kind === 'throw' ? `抛出 ${a.reason || a.status}` : `HTTP ${a.status}`;
    rows.push([String(a.no), a.key || '（无键）', outcome, String(a.effects), a.deduped ? '是' : '否']);
  }
  lines.push(table(rows));
  lines.push('');
  lines.push(`副作用合计 ${replay.totalEffects} 次`);
  for (const e of replay.effectLog) {
    lines.push(`  · 第 ${e.attempt} 次尝试 / 第 ${e.at} 步：${e.name} × ${e.rows}`);
  }
  return lines.join('\n');
}

export function renderInterleave(result) {
  const { endpoint, concurrency } = result;
  const lines = [];
  lines.push(`交错 ${endpoint.method} ${endpoint.path}`);
  lines.push('');
  if (!concurrency.ok) {
    lines.push(`未跑：${concurrency.reason}`);
    lines.push('退出码 0（这是描述型命令，不继承推断型退出码）');
    return lines.join('\n');
  }
  lines.push(`交错 ${concurrency.schedules} 种，最大副作用 ${concurrency.maxEffects} 次`);
  if (concurrency.worst) {
    lines.push(`最坏顺序 ${concurrency.worst}（a/b 各代表一个同键请求）`);
  }
  lines.push('退出码 0（这是描述型命令，不继承推断型退出码）');
  return lines.join('\n');
}

export function renderRules() {
  const lines = [];
  lines.push(`idemproof 规则表 · ${RULES.length} 条`);
  lines.push('');
  for (const g of GROUPS) {
    const mine = RULES.filter((r) => {
      const n = Number(r.code.slice(2));
      return n >= g.from && n <= g.to;
    });
    lines.push(`【${g.name}】${mine.length} 条`);
    const rows = [['规则', '级别', '标题']];
    for (const r of mine) rows.push([r.code, SEVERITY_LABEL[r.severity], r.title]);
    lines.push(table(rows));
    lines.push('');
  }
  return lines.join('\n').replace(/\n+$/, '');
}

export function renderGuards(result) {
  const lines = [];
  lines.push(`守卫 ${result.endpoint.method} ${result.endpoint.path}`);
  lines.push('');
  for (const g of result.guards) {
    lines.push(`${g.id} ${padRight(GUARD_TITLES[g.id], 10)} ${padRight(GUARD_MARK[g.state], 5)} ${g.detail}`);
  }
  return lines.join('\n');
}
