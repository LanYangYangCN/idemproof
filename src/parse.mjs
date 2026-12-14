// 规格解析与严格校验。
//
// 一条纪律：未知字段一律报错，不静默忽略。
// 「我配了 `cachesError`（少个 s），工具没报错也没生效」比直接崩掉难查十倍。
// 所以这里对每一层都做 closed-world 校验：多一个键就是错。

const METHODS = ['GET', 'HEAD', 'OPTIONS', 'TRACE', 'PUT', 'DELETE', 'POST', 'PATCH'];
const OPS = ['insert', 'read', 'effect', 'lock', 'return', 'throw'];
const CLAIMS = ['insert-first', 'check-then-act', 'none'];
const KEY_POLICIES = ['stable', 'regenerated'];

const TOP_FIELDS = ['service', 'retry', 'endpoints', 'note'];
const RETRY_FIELDS = ['attempts', 'on', 'maxSpanMs', 'keyPolicy'];
const ENDPOINT_FIELDS = ['method', 'path', 'effects', 'idempotency', 'steps'];
const IDEM_FIELDS = ['key', 'store', 'unique', 'claim', 'windowMs', 'cachesErrors'];
const KEY_FIELDS = ['expr'];
const STEP_FIELDS = {
  insert: ['op', 'table', 'key', 'unique'],
  read: ['op', 'table', 'key'],
  effect: ['op', 'name', 'rows'],
  lock: ['op', 'table', 'key'],
  return: ['op', 'status'],
  throw: ['op', 'status', 'reason'],
};

export class SpecError extends Error {
  constructor(problems) {
    super(problems.map((p) => `${p.path}: ${p.message}`).join('\n'));
    this.name = 'SpecError';
    this.problems = problems;
  }
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function unknownKeys(obj, allowed, path, problems) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) {
      problems.push({ path: `${path}.${k}`, message: `未知字段（允许：${allowed.join(', ')}）` });
    }
  }
}

function requireType(obj, field, type, path, problems, { optional = false } = {}) {
  const v = obj[field];
  if (v === undefined) {
    if (!optional) problems.push({ path: `${path}.${field}`, message: '缺少必需字段' });
    return undefined;
  }
  if (type === 'array' ? !Array.isArray(v) : typeof v !== type) {
    problems.push({ path: `${path}.${field}`, message: `应为 ${type}，实际是 ${Array.isArray(v) ? 'array' : typeof v}` });
    return undefined;
  }
  return v;
}

function validateRetry(retry, problems) {
  const path = 'retry';
  if (!isObject(retry)) {
    problems.push({ path, message: '应为对象' });
    return null;
  }
  unknownKeys(retry, RETRY_FIELDS, path, problems);
  const attempts = requireType(retry, 'attempts', 'number', path, problems);
  if (attempts !== undefined && (!Number.isInteger(attempts) || attempts < 1)) {
    problems.push({ path: `${path}.attempts`, message: '应为 >= 1 的整数' });
  }
  const on = requireType(retry, 'on', 'array', path, problems);
  if (on) {
    for (const [i, item] of on.entries()) {
      if (typeof item !== 'string') {
        problems.push({ path: `${path}.on[${i}]`, message: '应为字符串（timeout / 5xx / 4xx / network）' });
      }
    }
  }
  const maxSpanMs = requireType(retry, 'maxSpanMs', 'number', path, problems, { optional: true });
  if (maxSpanMs !== undefined && !(maxSpanMs > 0)) {
    problems.push({ path: `${path}.maxSpanMs`, message: '应大于 0' });
  }
  const keyPolicy = requireType(retry, 'keyPolicy', 'string', path, problems, { optional: true });
  if (keyPolicy !== undefined && !KEY_POLICIES.includes(keyPolicy)) {
    problems.push({ path: `${path}.keyPolicy`, message: `应为 ${KEY_POLICIES.join(' | ')}` });
  }
  return {
    attempts: attempts ?? 1,
    on: on ?? ['timeout', '5xx'],
    maxSpanMs: maxSpanMs ?? 0,
    keyPolicy: keyPolicy ?? 'stable',
  };
}

function validateIdempotency(idem, path, problems) {
  if (!isObject(idem)) {
    problems.push({ path, message: '应为对象' });
    return null;
  }
  unknownKeys(idem, IDEM_FIELDS, path, problems);
  const key = idem.key;
  if (!isObject(key)) {
    problems.push({ path: `${path}.key`, message: '应为对象（含 expr）' });
  } else {
    unknownKeys(key, KEY_FIELDS, `${path}.key`, problems);
    requireType(key, 'expr', 'string', `${path}.key`, problems);
  }
  requireType(idem, 'store', 'string', path, problems, { optional: true });
  const unique = requireType(idem, 'unique', 'boolean', path, problems, { optional: true });
  const claim = requireType(idem, 'claim', 'string', path, problems, { optional: true });
  if (claim !== undefined && !CLAIMS.includes(claim)) {
    problems.push({ path: `${path}.claim`, message: `应为 ${CLAIMS.join(' | ')}` });
  }
  const windowMs = requireType(idem, 'windowMs', 'number', path, problems, { optional: true });
  if (windowMs !== undefined && !(windowMs > 0)) {
    problems.push({ path: `${path}.windowMs`, message: '应大于 0' });
  }
  const cachesErrors = requireType(idem, 'cachesErrors', 'boolean', path, problems, { optional: true });
  return {
    key: isObject(key) && typeof key.expr === 'string' ? { expr: key.expr } : null,
    store: idem.store ?? 'dedupe',
    unique: unique ?? false,
    claim: claim ?? 'none',
    windowMs: windowMs ?? 0,
    cachesErrors: cachesErrors ?? false,
  };
}

function validateStep(step, path, problems) {
  if (!isObject(step)) {
    problems.push({ path, message: '应为对象' });
    return null;
  }
  const op = step.op;
  if (typeof op !== 'string' || !OPS.includes(op)) {
    problems.push({ path: `${path}.op`, message: `应为 ${OPS.join(' | ')}` });
    return null;
  }
  unknownKeys(step, STEP_FIELDS[op], path, problems);
  if (op === 'insert' || op === 'read' || op === 'lock') {
    requireType(step, 'table', 'string', path, problems);
    requireType(step, 'key', 'string', path, problems);
  }
  if (op === 'insert') requireType(step, 'unique', 'boolean', path, problems, { optional: true });
  if (op === 'effect') {
    requireType(step, 'name', 'string', path, problems);
    const rows = requireType(step, 'rows', 'number', path, problems, { optional: true });
    if (rows !== undefined && (!Number.isInteger(rows) || rows < 1)) {
      problems.push({ path: `${path}.rows`, message: '应为 >= 1 的整数' });
    }
  }
  if (op === 'return' || op === 'throw') {
    const status = requireType(step, 'status', 'number', path, problems);
    if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) {
      problems.push({ path: `${path}.status`, message: '应为 100–599 的整数' });
    }
  }
  if (op === 'throw') requireType(step, 'reason', 'string', path, problems, { optional: true });
  return {
    op,
    table: step.table,
    key: step.key,
    unique: step.unique ?? false,
    name: step.name,
    rows: step.rows ?? 1,
    status: step.status,
    reason: step.reason ?? '',
  };
}

function validateEndpoint(ep, index, problems) {
  const path = `endpoints[${index}]`;
  if (!isObject(ep)) {
    problems.push({ path, message: '应为对象' });
    return null;
  }
  unknownKeys(ep, ENDPOINT_FIELDS, path, problems);
  const method = requireType(ep, 'method', 'string', path, problems);
  if (method !== undefined && !METHODS.includes(method.toUpperCase())) {
    problems.push({ path: `${path}.method`, message: `应为 ${METHODS.join(' | ')}` });
  }
  requireType(ep, 'path', 'string', path, problems);
  const effects = requireType(ep, 'effects', 'array', path, problems);
  if (effects) {
    for (const [i, e] of effects.entries()) {
      if (typeof e !== 'string') problems.push({ path: `${path}.effects[${i}]`, message: '应为字符串' });
    }
  }
  let idem = null;
  if (ep.idempotency !== undefined) idem = validateIdempotency(ep.idempotency, `${path}.idempotency`, problems);
  let steps = null;
  if (ep.steps !== undefined) {
    if (!Array.isArray(ep.steps)) {
      problems.push({ path: `${path}.steps`, message: '应为数组' });
    } else {
      steps = ep.steps.map((s, i) => validateStep(s, `${path}.steps[${i}]`, problems)).filter(Boolean);
    }
  }
  return {
    method: typeof method === 'string' ? method.toUpperCase() : 'POST',
    path: typeof ep.path === 'string' ? ep.path : '/',
    effects: effects ?? [],
    idempotency: idem,
    steps,
  };
}

export function parseSpec(raw) {
  const problems = [];
  if (!isObject(raw)) {
    throw new SpecError([{ path: '$', message: '顶层应为对象' }]);
  }
  unknownKeys(raw, TOP_FIELDS, '$', problems);
  requireType(raw, 'service', 'string', '$', problems, { optional: true });
  const retry = validateRetry(raw.retry, problems);
  const endpoints = requireType(raw, 'endpoints', 'array', '$', problems);
  if (endpoints && endpoints.length === 0) {
    problems.push({ path: '$.endpoints', message: '一个端点都没有 —— 没有可判的对象' });
  }
  const parsedEndpoints = Array.isArray(endpoints)
    ? endpoints.map((ep, i) => validateEndpoint(ep, i, problems)).filter(Boolean)
    : [];
  if (problems.length > 0) throw new SpecError(problems);
  return {
    service: raw.service ?? 'unnamed',
    retry,
    endpoints: parsedEndpoints,
  };
}

export const ENUMS = { METHODS, OPS, CLAIMS, KEY_POLICIES, STEP_FIELDS };
