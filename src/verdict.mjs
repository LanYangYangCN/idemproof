// 裁决：把六守卫 + 补充检查 + 实测次数压成一个三值结论。
//
// 三值必须是显式的：
//   many    —— 已经知道会重复（有一条 outcome=duplicate 的 error）
//   once    —— 六个条件全过（且实测次数 <= 1、并发交错也 <= 1）
//   unknown —— 信息不足（弃权，退出码 3，绝不落进 once）
//
// stuck / lost / amplify 是**另外三个维度**，不是 bound 的另外三个取值：
//   stuck   —— 次数没超，但重试永远拿不到成功
//   lost    —— 次数没超，但不同意图被合并（操作被吞掉）
//   amplify —— 次数没超，但不可恢复的错误被反复重放
// 把它们任何一个塞进 bound，屏幕上都会出现两句话互相否定。

import { outcomeOf, ruleByCode } from './rules.mjs';

export const EXIT_CODES = {
  clean: 0,
  notes: 0,
  warning: 1,
  error: 1,
  abstained: 3,
  usage: 2,
};

export const ABSTAIN_CODES = new Set(['IP040', 'IP041', 'IP042', 'IP043']);

export const SEVERITY_LABEL = {
  error: '错误',
  warning: '警告',
  info: '提示',
};

export const BOUND_LABEL = {
  once: '最多一次',
  many: '可能重复',
  unknown: '无法判定',
};

export const OUTCOME_LABEL = {
  duplicate: '重复',
  stuck: '卡死',
  lost: '吞掉',
  amplify: '放大',
  unverifiable: '待确认',
  abstain: '弃权',
  unknown: '未知',
};

export function collectFindings(guards, extras) {
  const findings = [];
  for (const g of guards) {
    if (g.state === 'pass') continue;
    if (!g.evidence || !g.evidence.code) continue;
    const code = g.evidence.code;
    const rule = ruleByCode(code);
    findings.push({
      code,
      guard: g.id,
      severity: rule ? rule.severity : 'error',
      outcome: outcomeOf(code),
      message: g.detail,
      evidence: g.evidence,
    });
  }
  for (const x of extras) {
    findings.push({
      code: x.code,
      guard: null,
      severity: x.severity,
      outcome: outcomeOf(x.code),
      message: x.message,
      evidence: null,
    });
  }
  return findings;
}

export function judge(guards, extras, replay, concurrency) {
  const findings = collectFindings(guards, extras);
  const pick = (outcome) => findings.filter((f) => f.outcome === outcome);

  const dupErrors = pick('duplicate').filter((f) => f.severity === 'error');
  const abstains = findings.filter((f) => ABSTAIN_CODES.has(f.code));
  const unverifiable = pick('unverifiable');
  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity === 'warning');
  const stuck = pick('stuck').length > 0;
  const lost = pick('lost').length > 0;
  const amplify = pick('amplify').length > 0;

  // 确定性失败优先于弃权：已经知道会重复时，剩下的「不知道」不改变结论。
  // unverifiable（方法语义说可重复、实现却有副作用）同样落进弃权：
  // 不能因为「方法名听起来安全」就判它最多一次。
  let bound;
  if (dupErrors.length > 0) bound = 'many';
  else if (abstains.length > 0 || unverifiable.length > 0) bound = 'unknown';
  else bound = 'once';

  // 静态与实测对账。只有「静态说最多一次、实测却 >= 2」才是真矛盾 ——
  // 这时不能挑一边信，必须降级为 unknown 并在屏幕上说清两边各说了什么。
  const contradictions = [];
  const measured = replay ? replay.totalEffects : null;
  if (measured !== null) {
    if (bound === 'once' && measured > 1) {
      contradictions.push(`静态判定「最多一次」，但执行器数出 ${measured} 次`);
    }
    if (bound === 'many' && measured <= 1 && !stuck) {
      contradictions.push(`静态判定「可能重复」，但本次执行只数出 ${measured} 次（重试路径未覆盖，不是反驳）`);
    }
  }
  if (concurrency && concurrency.ok && bound === 'once' && concurrency.maxEffects > 1) {
    contradictions.push(`静态判定「最多一次」，但并发交错数出 ${concurrency.maxEffects} 次`);
  }
  if (contradictions.some((c) => c.startsWith('静态判定「最多一次」'))) bound = 'unknown';

  return {
    bound,
    stuck,
    lost,
    amplify,
    findings,
    abstains,
    errors,
    warnings,
    contradictions,
    measured,
    interleaved: concurrency && concurrency.ok ? concurrency.maxEffects : null,
  };
}

export function exitCodeFor(verdict) {
  if (verdict.bound === 'unknown') return EXIT_CODES.abstained;
  if (verdict.errors.length > 0) return EXIT_CODES.error;
  if (verdict.warnings.length > 0) return EXIT_CODES.warning;
  return EXIT_CODES.clean;
}

export function statusLabel(verdict) {
  if (verdict.bound === 'unknown') return '弃权';
  if (verdict.errors.length > 0) return '不通过';
  if (verdict.warnings.length > 0) return '有警告';
  return '通过';
}
