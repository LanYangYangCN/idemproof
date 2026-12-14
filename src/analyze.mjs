// 编排：解析 → 六守卫 → 重试执行 → 并发交错 → 三值裁决。
//
// 顺序是有意的：先静态推（便宜、可解释），再动态跑（贵、可证伪），
// 最后把两边放在一起看有没有互相否定。反过来先跑再推，会不自觉地
// 让静态侧去凑动态结果（那就成了自证）。

import { parseSpec } from './parse.mjs';
import { runGuards, extraChecks } from './guards.mjs';
import { deliver, DEFAULT_ENV } from './execute.mjs';
import { explore } from './concurrent.mjs';
import { judge } from './verdict.mjs';
import { parse as parseExpr } from './keyexpr.mjs';

export function analyze(rawSpec, { env = DEFAULT_ENV } = {}) {
  const spec = parseSpec(rawSpec);
  const results = spec.endpoints.map((endpoint) => {
    if (endpoint.idempotency && endpoint.idempotency.key) {
      try {
        endpoint.__keyAst = parseExpr(endpoint.idempotency.key.expr);
      } catch {
        endpoint.__keyAst = null;
      }
    }
    const guards = runGuards(endpoint, spec.retry);
    const extras = extraChecks(endpoint, spec.retry, guards);
    const replay = deliver(spec, endpoint, env);
    const firstKey = replay.attempts.length > 0 ? replay.attempts[0].key : '';
    const concurrency = explore(spec, endpoint, firstKey);
    // 交错没跑完也是一个结论：并发这一面没验证，不能说「并发下也只有一次」。
    // 但「没有去重键」时本来就没有同键并发这回事，不该记成弃权。
    if (!concurrency.ok && endpoint.idempotency && Array.isArray(endpoint.steps) && endpoint.steps.length > 0) {
      extras.push({ code: 'IP043', severity: 'info', message: concurrency.reason });
    }
    const verdict = judge(guards, extras, replay, concurrency);
    return { endpoint, guards, extras, replay, concurrency, verdict };
  });

  const worst = results.reduce((acc, r) => {
    const rank = { many: 3, unknown: 2, once: 1 };
    if (rank[r.verdict.bound] > rank[acc.verdict.bound]) return r;
    if (rank[r.verdict.bound] === rank[acc.verdict.bound] && r.verdict.errors.length > acc.verdict.errors.length) return r;
    return acc;
  }, results[0]);

  return {
    spec,
    results,
    worst: worst ?? null,
    summary: {
      endpoints: results.length,
      many: results.filter((r) => r.verdict.bound === 'many').length,
      unknown: results.filter((r) => r.verdict.bound === 'unknown').length,
      once: results.filter((r) => r.verdict.bound === 'once').length,
      stuck: results.filter((r) => r.verdict.stuck).length,
      findings: results.reduce((a, r) => a + r.verdict.findings.length, 0),
      contradictions: results.reduce((a, r) => a + r.verdict.contradictions.length, 0),
    },
  };
}

export { DEFAULT_ENV };
