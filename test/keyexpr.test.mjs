import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize,
  parse,
  freeVars,
  volatileRefs,
  evaluate,
  envForAttempt,
  ExprError,
  VOLATILE,
} from '../src/keyexpr.mjs';

test('tokenize 认得字符串、标识符、路径、调用', () => {
  const t = tokenize("tenant + ':' + body.clientKey");
  assert.deepEqual(
    t.map((x) => x.type),
    ['ident', 'plus', 'string', 'plus', 'ident', 'dot', 'ident'],
  );
});

test('tokenize 拒绝不认识的字符并给出位置', () => {
  assert.throws(
    () => tokenize('tenant % 1'),
    (err) => {
      assert.ok(err instanceof ExprError);
      assert.equal(err.pos, 7);
      assert.match(err.message, /不认识的字符/);
      return true;
    },
  );
});

test('tokenize 处理反斜杠转义', () => {
  const t = tokenize("'a\\'b'");
  assert.equal(t[0].type, 'string');
  assert.equal(t[0].value, "a'b");
});

test('tokenize 对未闭合字符串报错', () => {
  assert.throws(() => tokenize("'abc"), /没有闭合/);
});

test('parse 把拼接拆成 terms', () => {
  const ast = parse("a + ':' + b");
  assert.equal(ast.kind, 'concat');
  assert.equal(ast.terms.length, 3);
  assert.equal(ast.terms[1].kind, 'string');
});

test('parse 接受零参调用，拒绝带参调用', () => {
  const ast = parse('uuid()');
  assert.equal(ast.kind, 'call');
  assert.equal(ast.name, 'uuid');
  assert.throws(() => parse('uuid(1)'), /只支持零参数调用/);
});

test('parse 对空表达式和悬空加号报错', () => {
  assert.throws(() => parse(''), /表达式为空/);
  assert.throws(() => parse('a +'), /在期望一个值的地方结束了/);
  assert.throws(() => parse('a + b c'), /多余的记号/);
});

test('parse 的路径必须是 ident.ident', () => {
  assert.throws(() => parse('body.1'), /`.` 后面必须跟标识符/);
});

test('freeVars 收顶层名字，不收字面量', () => {
  const ast = parse("tenant + ':' + body.clientKey");
  assert.deepEqual([...freeVars(ast)].sort(), ['body.clientKey', 'tenant']);
});

test('freeVars 把调用名也收进来', () => {
  const ast = parse("tenant + ':' + uuid()");
  assert.deepEqual([...freeVars(ast)].sort(), ['tenant', 'uuid']);
});

test('freeVars 对纯字面量返回空集', () => {
  assert.equal(freeVars(parse("'orders'")).size, 0);
});

test('volatileRefs 把调用和变量分开报', () => {
  const ast = parse("tenant + ':' + requestId + uuid()");
  const v = volatileRefs(ast);
  assert.deepEqual(v.calls, ['uuid']);
  assert.deepEqual(v.vars, ['requestId']);
});

test('volatileRefs 不把 body 字段当易变（字段名不可判定）', () => {
  const ast = parse("tenant + ':' + body.timestamp");
  const v = volatileRefs(ast);
  assert.deepEqual(v.calls, []);
  assert.deepEqual(v.vars, []);
});

test('VOLATILE 的变量表里有 attempt 和 requestId', () => {
  assert.ok(VOLATILE.vars.has('attempt'));
  assert.ok(VOLATILE.vars.has('requestId'));
  assert.ok(VOLATILE.calls.has('now'));
});

test('evaluate 拼接字符串字面量与路径', () => {
  const ast = parse("tenant + ':' + body.clientKey");
  assert.equal(evaluate(ast, { tenant: 'acme', body: { clientKey: 'ck-1' } }), 'acme:ck-1');
});

test('evaluate 对缺失变量返回空串而不是 undefined', () => {
  const ast = parse("missing + 'x'");
  assert.equal(evaluate(ast, {}), 'x');
});

test('evaluate 对嵌套缺失返回空串', () => {
  const ast = parse('body.clientKey');
  assert.equal(evaluate(ast, {}), '');
  assert.equal(evaluate(ast, { body: null }), '');
});

test('evaluate 调用走 env.__calls', () => {
  const ast = parse('now()');
  assert.equal(evaluate(ast, { __calls: { now: () => 42 } }), '42');
  assert.equal(evaluate(ast, {}), '');
});

test('envForAttempt 让每次尝试的易变输入都不同', () => {
  const a = envForAttempt({ tenant: 'acme' }, 1);
  const b = envForAttempt({ tenant: 'acme' }, 2);
  assert.notEqual(a.requestId, b.requestId);
  assert.notEqual(a.__calls.now(), b.__calls.now());
  assert.equal(a.attempt, 1);
  assert.equal(b.attempt, 2);
  assert.equal(a.tenant, 'acme');
});

test('envForAttempt 下稳定键求值相同、易变键求值不同', () => {
  const stable = parse("tenant + ':' + body.clientKey");
  const volatile = parse("tenant + ':' + requestId");
  const base = { tenant: 'acme', body: { clientKey: 'ck-1' } };
  assert.equal(evaluate(stable, envForAttempt(base, 1)), evaluate(stable, envForAttempt(base, 2)));
  assert.notEqual(evaluate(volatile, envForAttempt(base, 1)), evaluate(volatile, envForAttempt(base, 2)));
});
