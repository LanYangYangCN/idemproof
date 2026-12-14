// 键表达式：一个只够用的解析器 + 求值器。
//
// 为什么不用 eval：待分析的 spec 是外部输入，eval 会把「分析工具」变成「执行器」。
// 为什么不用现成 parser：零依赖是硬约束，而且这里只需要 `+` 拼接、字符串字面量、
// 标识符、以及 now()/random()/nonce()/uuid() 四个零参调用。
//
// 关键语义：freeVars() 返回的是**静态**信息（这个键依赖哪些输入），
// evaluate() 返回的是**动态**信息（这一次尝试算出来的键是什么）。
// 两者由不同函数产出、由不同测试覆盖 —— 静态判据不能靠动态结果自证。

const VOLATILE_CALLS = new Set(['now', 'random', 'nonce', 'uuid', 'newId']);
const VOLATILE_VARS = new Set(['requestId', 'traceId', 'attempt', 'spanId', 'retryIndex']);

export const VOLATILE = { calls: VOLATILE_CALLS, vars: VOLATILE_VARS };

export class ExprError extends Error {
  constructor(message, pos) {
    super(message);
    this.name = 'ExprError';
    this.pos = pos;
  }
}

const IDENT_START = /[A-Za-z_$]/;
const IDENT_BODY = /[A-Za-z0-9_$]/;

export function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let out = '';
      while (j < src.length && src[j] !== quote) {
        if (src[j] === '\\' && j + 1 < src.length) {
          out += src[j + 1];
          j += 2;
          continue;
        }
        out += src[j];
        j += 1;
      }
      if (j >= src.length) throw new ExprError('字符串没有闭合', i);
      tokens.push({ type: 'string', value: out, pos: i });
      i = j + 1;
      continue;
    }
    if (ch === '+') {
      tokens.push({ type: 'plus', value: '+', pos: i });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(', pos: i });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ')', pos: i });
      i += 1;
      continue;
    }
    if (ch === '.') {
      tokens.push({ type: 'dot', value: '.', pos: i });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ',', pos: i });
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[0-9]/.test(src[j])) j += 1;
      tokens.push({ type: 'number', value: src.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if (IDENT_START.test(ch)) {
      let j = i + 1;
      while (j < src.length && IDENT_BODY.test(src[j])) j += 1;
      tokens.push({ type: 'ident', value: src.slice(i, j), pos: i });
      i = j;
      continue;
    }
    throw new ExprError(`不认识的字符 ${JSON.stringify(ch)}`, i);
  }
  return tokens;
}

// 文法：
//   expr   := term ('+' term)*
//   term   := string | path | call
//   path   := ident ('.' ident)*
//   call   := ident '(' ')'
export function parse(src) {
  if (typeof src !== 'string' || src.trim() === '') {
    throw new ExprError('表达式为空', 0);
  }
  const tokens = tokenize(src);
  let pos = 0;

  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseTerm() {
    const t = peek();
    if (!t) throw new ExprError('表达式在期望一个值的地方结束了', src.length);
    if (t.type === 'string') {
      next();
      return { kind: 'string', value: t.value };
    }
    if (t.type === 'number') {
      next();
      return { kind: 'string', value: t.value };
    }
    if (t.type === 'ident') {
      next();
      let name = t.value;
      let path = [t.value];
      while (peek() && peek().type === 'dot') {
        next();
        const part = next();
        if (!part || part.type !== 'ident') throw new ExprError('`.` 后面必须跟标识符', t.pos);
        path.push(part.value);
        name += `.${part.value}`;
      }
      if (peek() && peek().type === 'lparen') {
        next();
        const close = next();
        if (!close || close.type !== 'rparen') {
          throw new ExprError(`${name}() 只支持零参数调用`, t.pos);
        }
        return { kind: 'call', name, args: [] };
      }
      return { kind: 'path', name, parts: path };
    }
    throw new ExprError(`这里不该出现 ${t.type}`, t.pos);
  }

  const first = parseTerm();
  const terms = [first];
  while (peek() && peek().type === 'plus') {
    next();
    terms.push(parseTerm());
  }
  if (pos < tokens.length) {
    throw new ExprError(`多余的记号 ${JSON.stringify(tokens[pos].value)}`, tokens[pos].pos);
  }
  return terms.length === 1 ? first : { kind: 'concat', terms };
}

export function freeVars(ast, into = new Set()) {
  if (ast.kind === 'path') into.add(ast.name);
  else if (ast.kind === 'call') into.add(ast.name);
  else if (ast.kind === 'concat') for (const t of ast.terms) freeVars(t, into);
  return into;
}

export function volatileRefs(ast) {
  const calls = [];
  const vars = [];
  const walk = (node) => {
    if (node.kind === 'call') {
      if (VOLATILE_CALLS.has(node.name)) calls.push(node.name);
    } else if (node.kind === 'path') {
      // `body.timestamp` 这类字段**不算**：字段名不可判定，靠猜会误报。
      // 只认明确的每次尝试都会变的顶层输入。
      if (VOLATILE_VARS.has(node.name)) vars.push(node.name);
    } else if (node.kind === 'concat') {
      for (const t of node.terms) walk(t);
    }
  };
  walk(ast);
  return { calls, vars };
}

// 求值用的环境：易变输入由调用方每次尝试重新给值。
export function evaluate(ast, env) {
  switch (ast.kind) {
    case 'string':
      return ast.value;
    case 'path': {
      const [head, ...rest] = ast.parts;
      let value = env[head];
      for (const part of rest) {
        if (value === null || value === undefined) return '';
        value = value[part];
      }
      return value === null || value === undefined ? '' : String(value);
    }
    case 'call': {
      const fn = env.__calls && env.__calls[ast.name];
      if (typeof fn !== 'function') return '';
      return String(fn());
    }
    case 'concat':
      return ast.terms.map((t) => evaluate(t, env)).join('');
    default:
      return '';
  }
}

// 一次尝试的环境。attempt 从 1 开始；易变输入按尝试号派生，
// 这样「键稳不稳定」在动态侧就是「两次求值相不相等」。
export function envForAttempt(base, attempt) {
  return {
    ...base,
    attempt,
    requestId: `req-${attempt}`,
    traceId: `trace-${attempt}`,
    spanId: `span-${attempt}`,
    retryIndex: attempt - 1,
    __calls: {
      now: () => 1700000000000 + attempt * 1000,
      random: () => `rnd-${attempt}`,
      nonce: () => `nonce-${attempt}`,
      uuid: () => `00000000-0000-4000-8000-00000000000${attempt}`,
      newId: () => `id-${attempt}`,
    },
  };
}
