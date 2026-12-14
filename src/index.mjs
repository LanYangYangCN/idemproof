// 对外 API 契约面。sync 会逐个核对这里的每个名字真的从那个模块导出，
// 也会核对 src/ 下每个模块都被这里引用（没有孤儿模块 / 孤儿导出）。

export { parseSpec, SpecError, ENUMS } from './parse.mjs';
export { parse as parseKeyExpr, tokenize, freeVars, volatileRefs, evaluate, envForAttempt, ExprError, VOLATILE } from './keyexpr.mjs';
export { runGuards, extraChecks, effectSteps, exclusiveSteps, GUARD_IDS, GUARD_TITLES, SAFE_METHODS, IDEMPOTENT_METHODS } from './guards.mjs';
export { deliver, runAttempt, shouldRetry, emptyState, attemptTime, DEFAULT_ENV, KEY_PLACEHOLDER } from './execute.mjs';
export { explore, interleavings, interleaveCount, INTERLEAVE_LIMIT } from './concurrent.mjs';
export { judge, collectFindings, exitCodeFor, statusLabel, EXIT_CODES, ABSTAIN_CODES, SEVERITY_LABEL, BOUND_LABEL, OUTCOME_LABEL } from './verdict.mjs';
export { RULES, GROUPS, ruleByCode, outcomeOf } from './rules.mjs';
export { analyze } from './analyze.mjs';
export { crosscheck } from './crosscheck.mjs';
export { renderAnalysis, renderReplay, renderInterleave, renderRules, renderGuards } from './report.mjs';
export { displayWidth, padRight, truncate, table } from './text.mjs';
export { main } from './cli.mjs';
