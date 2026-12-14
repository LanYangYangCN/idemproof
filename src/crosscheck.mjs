// 静态 ↔ 实测 对账。
//
// 这是整个项目唯一一个「两个实现必须给出同一个数」的地方：
//   - 静态侧：六守卫推出来的上界（guards.mjs）
//   - 实测侧：真的跑两遍数出来的次数（execute.mjs）
// 两边不一致时，**不能**挑一个信。要么判据漏了一条路径，要么执行器的语义错了。
// 所以这里只负责把差异摆出来，不负责裁决 —— 裁决在 verdict.mjs 里降级成 unknown。

import { analyze } from './analyze.mjs';

export function crosscheck(rawSpec, { env } = {}) {
  const analysis = analyze(rawSpec, env ? { env } : {});
  return analysis.results.map((r) => {
    const measured = r.replay.totalEffects;
    const interleaved = r.concurrency.ok ? r.concurrency.maxEffects : null;
    const staticOnce = r.verdict.bound === 'once';
    // 只有「静态说最多一次、实测却 >= 2」才是真矛盾。
    // 反过来（静态说可能重复、这次只跑出 1 次）是路径没覆盖，不是矛盾。
    const consistent = !(staticOnce && measured > 1) && !(staticOnce && interleaved !== null && interleaved > 1);
    return {
      endpoint: `${r.endpoint.method} ${r.endpoint.path}`,
      staticBound: r.verdict.bound,
      measured,
      interleaved,
      consistent,
      note: consistent ? '' : r.verdict.contradictions.join('；'),
    };
  });
}
