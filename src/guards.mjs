// 守卫：把「副作用最多一次」拆成六个独立条件，每个条件都有自己的失败模式。
//
// 拆开的理由不是好看，而是它们**会互相掩盖**：
//   - 键稳定但没有排他 → 并发双执行（串行测不出来）
//   - 排他先行但键每次重生 → 去重表里躺着一堆没人复用的键
//   - 三者齐全但窗口比退避短 → 最后一跳必然二次执行
// 所以每个守卫都要单独给状态（pass / fail / unknown），不能合成一个布尔。

import { parse as parseExpr, freeVars, volatileRefs, ExprError } from './keyexpr.mjs';

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE']);
export const IDEMPOTENT_METHODS = new Set([...SAFE_METHODS, 'PUT', 'DELETE']);

export const GUARD_IDS = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6'];
export const GUARD_TITLES = {
  G1: '去重存在',
  G2: '键稳定',
  G3: '键区分',
  G4: '排他先行',
  G5: '失败不缓存',
  G6: '窗口覆盖',
};

export function effectSteps(endpoint) {
  return (endpoint.steps ?? []).filter((s) => s.op === 'effect');
}

export function exclusiveSteps(endpoint) {
  const store = endpoint.idempotency ? endpoint.idempotency.store : null;
  return (endpoint.steps ?? []).filter(
    (s) => (s.op === 'insert' && s.unique && s.table === store) || (s.op === 'lock' && s.table === store),
  );
}

// 守卫结论：{ id, state: 'pass'|'fail'|'unknown', detail, evidence? }
function guard(id, state, detail, evidence = null) {
  return { id, state, detail, evidence };
}

export function runGuards(endpoint, retry) {
  const guards = [];
  const effects = effectSteps(endpoint);
  const hasEffect = effects.length > 0;
  const idem = endpoint.idempotency;

  // G1 去重存在
  const stepsKnown = Array.isArray(endpoint.steps) && endpoint.steps.length > 0;
  if (!stepsKnown) {
    guards.push(guard('G1', 'unknown', '端点没有 steps，无法确认有没有副作用', { code: 'IP041' }));
  } else if (!hasEffect) {
    guards.push(guard('G1', 'pass', '端点没有 effect 步骤，没有可重复的副作用'));
  } else if (!idem) {
    if (IDEMPOTENT_METHODS.has(endpoint.method)) {
      // 方法语义只说「重复执行的结果一样」，没说「副作用只发生一次」。
      // 追加型实现（append / charge / send）在串行重试下就会重复，
      // 而 spec 里看不出 effect 是覆盖型还是追加型 —— 只能弃权，让人去看代码。
      guards.push(
        guard('G1', 'unknown', `${endpoint.method} 按方法语义可重复，但 handler 有 ${effects.length} 处副作用：无法确认是覆盖型还是追加型`, {
          code: 'IP008',
        }),
      );
    } else {
      guards.push(
        guard('G1', 'fail', `${endpoint.method} 有 ${effects.length} 处副作用，但没有任何去重键`, {
          code: 'IP001',
          at: effects[0] ? endpoint.steps.indexOf(effects[0]) + 1 : null,
        }),
      );
    }
  } else {
    guards.push(guard('G1', 'pass', `有去重键（store=${idem.store}）`));
  }

  // G2 键稳定
  if (!idem) {
    guards.push(guard('G2', 'unknown', '没有去重键，稳定性无从谈起'));
  } else if (retry.keyPolicy === 'regenerated') {
    guards.push(guard('G2', 'fail', '重试策略声明每次重新生成键，去重表里的键不会被复用', { code: 'IP004' }));
  } else if (!idem.key) {
    guards.push(guard('G2', 'unknown', '键表达式缺失'));
  } else {
    try {
      const ast = parseExpr(idem.key.expr);
      const vol = volatileRefs(ast);
      const bad = [...vol.calls, ...vol.vars];
      if (bad.length > 0) {
        guards.push(
          guard('G2', 'fail', `键引用了每次尝试都会变的输入：${bad.join(', ')}`, {
            code: 'IP002',
            refs: bad,
            expr: idem.key.expr,
          }),
        );
      } else {
        guards.push(guard('G2', 'pass', `键只依赖稳定输入：${[...freeVars(ast)].join(', ') || '（常量）'}`));
      }
    } catch (err) {
      if (err instanceof ExprError) {
        guards.push(guard('G2', 'unknown', `键表达式解析失败：${err.message}`, { code: 'IP040', expr: idem.key.expr }));
      } else {
        throw err;
      }
    }
  }

  // G3 键区分
  if (!idem || !idem.key) {
    guards.push(guard('G3', 'unknown', '没有可分析的键表达式'));
  } else {
    try {
      const ast = parseExpr(idem.key.expr);
      const vars = [...freeVars(ast)];
      if (vars.length === 0) {
        guards.push(guard('G3', 'fail', '键是常量：所有请求共用同一个键，第二个请求会被当成重复', { code: 'IP003', expr: idem.key.expr }));
      } else if (vars.length === 1) {
        guards.push(guard('G3', 'pass', `键只有 1 个维度（${vars[0]}），见 IP005`, { single: vars[0] }));
      } else {
        guards.push(guard('G3', 'pass', `键有 ${vars.length} 个维度：${vars.join(', ')}`));
      }
    } catch {
      guards.push(guard('G3', 'unknown', '键表达式解析失败，无法判维度'));
    }
  }

  // G4 排他先行
  if (!stepsKnown) {
    guards.push(guard('G4', 'unknown', '端点没有 steps，无排他语句可判'));
  } else if (!idem) {
    guards.push(guard('G4', 'unknown', '没有去重表，无排他语句可判'));
  } else if (!hasEffect) {
    guards.push(guard('G4', 'pass', '没有副作用，无需排他'));
  } else {
    const steps = endpoint.steps ?? [];
    const firstEffectAt = steps.findIndex((s) => s.op === 'effect');
    const exclusives = exclusiveSteps(endpoint);
    const exclusiveAt = exclusives.length > 0 ? steps.indexOf(exclusives[0]) : -1;
    if (exclusiveAt === -1) {
      guards.push(
        guard('G4', 'fail', `去重表 ${idem.store} 上没有唯一约束也没有锁，两个并发请求都会通过检查`, {
          code: 'IP007',
          at: firstEffectAt + 1,
        }),
      );
    } else if (exclusiveAt > firstEffectAt) {
      guards.push(
        guard('G4', 'fail', `排他语句在第 ${exclusiveAt + 1} 步，副作用在第 ${firstEffectAt + 1} 步 —— 排他晚了`, {
          code: 'IP006',
          exclusiveAt: exclusiveAt + 1,
          effectAt: firstEffectAt + 1,
        }),
      );
    } else {
      guards.push(guard('G4', 'pass', `第 ${exclusiveAt + 1} 步建立排他，早于第 ${firstEffectAt + 1} 步的副作用`));
    }
  }

  // G5 失败不缓存
  if (!idem) {
    guards.push(guard('G5', 'unknown', '没有去重表，失败结果无处可缓存'));
  } else if (idem.cachesErrors) {
    guards.push(guard('G5', 'fail', '失败响应会被写进去重表：重试命中缓存，永远拿不到成功', { code: 'IP009' }));
  } else {
    guards.push(guard('G5', 'pass', '失败响应不进缓存'));
  }

  // G6 窗口覆盖
  if (!idem) {
    guards.push(guard('G6', 'unknown', '没有去重窗口'));
  } else if (retry.attempts === 1) {
    guards.push(guard('G6', 'pass', '只投递一次，没有重试跨度需要覆盖'));
  } else if (!idem.windowMs) {
    guards.push(guard('G6', 'unknown', '去重窗口未声明，无法判重试是否落在窗口内', { code: 'IP042' }));
  } else if (!retry.maxSpanMs) {
    guards.push(guard('G6', 'unknown', '重试最大跨度未声明，无法判窗口是否覆盖', { code: 'IP042' }));
  } else if (idem.windowMs < retry.maxSpanMs) {
    guards.push(
      guard('G6', 'fail', `窗口 ${idem.windowMs}ms 短于重试最大跨度 ${retry.maxSpanMs}ms：最后一跳落在窗口外`, {
        code: 'IP010',
        windowMs: idem.windowMs,
        maxSpanMs: retry.maxSpanMs,
      }),
    );
  } else {
    guards.push(guard('G6', 'pass', `窗口 ${idem.windowMs}ms 覆盖重试跨度 ${retry.maxSpanMs}ms`));
  }

  return guards;
}

// 规则表之外的补充检查：它们不进六守卫，但同样是结论的一部分。
export function extraChecks(endpoint, retry, guards = runGuards(endpoint, retry)) {
  const out = [];
  const g3 = guards.find((g) => g.id === 'G3');
  if (g3 && g3.state === 'pass' && g3.evidence && g3.evidence.single) {
    out.push({
      code: 'IP005',
      severity: 'warning',
      message: `键只有单个维度 ${g3.evidence.single}：同一主体的两次不同操作会共用一个键`,
    });
  }
  if (retry.on.includes('4xx')) {
    out.push({ code: 'IP011', severity: 'warning', message: '重试条件包含 4xx：认证失败/参数错误会被反复重放' });
  }
  return out;
}
