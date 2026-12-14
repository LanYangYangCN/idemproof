// 可执行语义：真的把 steps 跑两遍，数副作用次数。
//
// 这一侧只回答「跑出来是几次」，不回答「为什么」。为什么由 guards.mjs 静态推。
// 两边必须给出同一个数，否则是判据本身错了 —— 由 crosscheck.mjs 抓。
//
// 状态模型故意做得极简（内存表 + 唯一约束），因为要判的是**次数**，
// 不是数据库行为。表里存的是去重记录，不是业务数据。

import { envForAttempt, evaluate, parse as parseExpr } from './keyexpr.mjs';

export const KEY_PLACEHOLDER = '$key';

// 求值用的默认输入。键表达式里出现的 body/path/tenant 从这里取值；
// 想换一套输入就传 baseEnv，但同一份 spec 必须用同一套，否则两次结果不可比。
export const DEFAULT_ENV = {
  tenant: 'acme',
  user: 'u1',
  body: { clientKey: 'ck-1', amount: 100, currency: 'usd', orderId: 'o-1' },
  path: { id: '42' },
  header: { requestId: 'h-1', traceId: 't-1' },
};

function emptyState() {
  return { tables: new Map(), effects: [], log: [] };
}

function tableOf(state, name) {
  if (!state.tables.has(name)) state.tables.set(name, new Map());
  return state.tables.get(name);
}

export function shouldRetry(retry, outcome) {
  // throw 也可以携带状态码（网关超时被实现成异常是最常见的写法）。
  // 只看 reason 字符串会把 `throw 500` 判成不可重试 —— 这是一个真的漏判。
  if (typeof outcome.status === 'number') {
    if (outcome.status >= 500 && retry.on.includes('5xx')) return true;
    if (outcome.status >= 400 && outcome.status < 500 && retry.on.includes('4xx')) return true;
  }
  if (outcome.kind === 'throw') {
    const reason = outcome.reason || 'timeout';
    if (retry.on.includes(reason)) return true;
    if (retry.on.includes('timeout') && /timeout|deadline/i.test(reason)) return true;
    if (retry.on.includes('network') && /network|econn|reset/i.test(reason)) return true;
    return false;
  }
  return false;
}

// 单次尝试。返回 { kind, status, reason, deduped, effects, log }
export function runAttempt(state, endpoint, keyValue, attemptNo) {
  const log = [];
  let effects = 0;
  const outcome = { kind: 'return', status: 200, reason: '', deduped: false, effects: 0, log };

  const steps = endpoint.steps ?? [];
  for (const [i, step] of steps.entries()) {
    const at = i + 1;
    if (step.op === 'insert' || step.op === 'read' || step.op === 'lock') {
      const table = tableOf(state, step.table);
      const key = step.key === KEY_PLACEHOLDER ? keyValue : step.key;
      if (step.op === 'read') {
        const hit = table.get(key);
        log.push({ at, op: 'read', table: step.table, key, hit: Boolean(hit) });
        if (hit) {
          // 命中已完成的记录：直接复用首次结果，不再执行后面的语句。
          outcome.kind = 'return';
          outcome.status = hit.status ?? 200;
          outcome.deduped = true;
          return outcome;
        }
        continue;
      }
      if (step.op === 'lock') {
        log.push({ at, op: 'lock', table: step.table, key });
        continue;
      }
      const hit = table.get(key);
      if (hit && step.unique) {
        log.push({ at, op: 'insert', table: step.table, key, conflict: true });
        outcome.kind = 'return';
        // 记录里没有最终状态 = 同键请求正在处理中。这时返回 200 是撒谎，
        // 真实系统会给 409（或者挂起等待）。用 409 让屏幕上的结果说得通。
        outcome.status = hit.status ?? 409;
        outcome.deduped = true;
        return outcome;
      }
      if (!hit) table.set(key, { status: null, at: attemptNo, effects: 0 });
      log.push({ at, op: 'insert', table: step.table, key, conflict: false });
      continue;
    }
    if (step.op === 'effect') {
      effects += step.rows;
      state.effects.push({ name: step.name, rows: step.rows, attempt: attemptNo, at });
      log.push({ at, op: 'effect', name: step.name, rows: step.rows });
      continue;
    }
    if (step.op === 'return') {
      outcome.kind = 'return';
      outcome.status = step.status;
      outcome.effects = effects;
      // 把最终状态回填到本次插入的记录上，供后续尝试复用。
      for (const s of steps) {
        if (s.op === 'insert') {
          const t = tableOf(state, s.table);
          const k = s.key === KEY_PLACEHOLDER ? keyValue : s.key;
          const rec = t.get(k);
          if (rec && rec.status === null) {
            rec.status = step.status;
            rec.effects = effects;
          }
        }
      }
      return outcome;
    }
    if (step.op === 'throw') {
      outcome.kind = 'throw';
      outcome.status = step.status;
      outcome.reason = step.reason;
      outcome.effects = effects;
      return outcome;
    }
  }
  outcome.effects = effects;
  return outcome;
}

// 指数退避的时间轴（毫秒）：0, 5000, 15000, 35000, 75000 …
// 这个序列只用来判「第 N 跳是否已经超出窗口」，不参与任何结论推导。
export function attemptTime(no) {
  return no <= 1 ? 0 : 5000 * (2 ** (no - 1) - 1);
}

// 带重试的完整投递。keyPolicy 决定第二次尝试用的是不是同一个键。
export function deliver(spec, endpoint, baseEnv = {}) {
  const state = emptyState();
  const attempts = [];
  let stuck = false;

  for (let no = 1; no <= spec.retry.attempts; no += 1) {
    // 窗口过期：记录已经不在了，去重表等于空的。这是真的把表清掉，
    // 不是在判据里硬写一个「会过期」的结论。
    if (endpoint.idempotency && endpoint.idempotency.windowMs > 0) {
      if (attemptTime(no) > endpoint.idempotency.windowMs) {
        state.tables.delete(endpoint.idempotency.store);
      }
    }
    const env = envForAttempt(baseEnv, no);
    let keyValue = '';
    let keyProblem = '';
    if (endpoint.idempotency && endpoint.idempotency.key) {
      try {
        const ast = endpoint.__keyAst ?? parseExpr(endpoint.idempotency.key.expr);
        if (!ast) throw new Error('键表达式未解析');
        // 每次尝试都用**当前**环境求值：表达式稳不稳定由表达式自己决定。
        // 稳定键求出来当然一样；含 requestId 的键自然每次不同（IP002 的实测面）。
        keyValue = evaluate(ast, env);
        // regenerated 是策略层声明：客户端在键后面再挂一个每次尝试都变的随机后缀，
        // 即使表达式本身稳定，去重表也认不出这是同一次意图。
        if (spec.retry.keyPolicy === 'regenerated') {
          keyValue = `${keyValue}#${env.requestId}`;
        }
      } catch (err) {
        keyProblem = err.message;
      }
    }

    const outcome = runAttempt(state, endpoint, keyValue, no);
    attempts.push({ no, key: keyValue, kind: outcome.kind, status: outcome.status, reason: outcome.reason, deduped: outcome.deduped, effects: outcome.effects, keyProblem });

    const retryable = shouldRetry(spec.retry, outcome);
    if (!retryable) break;
    if (no === spec.retry.attempts) break;

    // 失败结果被写进去重表：下一次尝试会命中它，于是永远拿不到成功。
    // 这里必须**覆盖**占位记录 —— 占位时 status 是 null，不覆盖的话
    // 下一次会拿到 409（正在处理中），屏幕上说「卡死」却显示 409，两句话互相否定。
    if (endpoint.idempotency && endpoint.idempotency.cachesErrors) {
      const store = tableOf(state, endpoint.idempotency.store);
      store.set(keyValue, { status: outcome.status ?? 500, at: no, effects: outcome.effects, cachedError: true });
      stuck = true;
    }
  }

  const last = attempts[attempts.length - 1];
  if (last && last.deduped && last.kind === 'return' && last.status >= 400) stuck = true;

  return {
    attempts,
    totalEffects: state.effects.reduce((a, x) => a + x.rows, 0),
    effectLog: state.effects,
    finalStatus: last ? last.status : 0,
    finalKind: last ? last.kind : 'throw',
    stuck,
  };
}

export { emptyState };
