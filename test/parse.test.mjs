import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSpec, SpecError, ENUMS } from '../src/parse.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const load = (name) => JSON.parse(readFileSync(join(ROOT, 'examples', name), 'utf8'));

const minimal = (over = {}) => ({
  service: 'svc',
  retry: { attempts: 1, on: ['timeout'], maxSpanMs: 1000 },
  endpoints: [{ method: 'POST', path: '/x', effects: ['e'], steps: [{ op: 'return', status: 200 }] }],
  ...over,
});

test('最小 spec 能解析，并补上默认值', () => {
  const spec = parseSpec(minimal());
  assert.equal(spec.service, 'svc');
  assert.equal(spec.retry.keyPolicy, 'stable');
  assert.equal(spec.endpoints[0].method, 'POST');
  assert.equal(spec.endpoints[0].idempotency, null);
});

test('方法名统一大写', () => {
  const spec = parseSpec(minimal({ endpoints: [{ method: 'post', path: '/x', effects: [], steps: [] }] }));
  assert.equal(spec.endpoints[0].method, 'POST');
});

test('未知顶层字段报错，不静默忽略', () => {
  assert.throws(() => parseSpec(minimal({ retries: {} })), (err) => {
    assert.ok(err instanceof SpecError);
    assert.match(err.message, /\$\.retries: 未知字段/);
    return true;
  });
});

test('retry 里的拼写错误会被抓住（cachesError 少个 s）', () => {
  const bad = minimal();
  bad.endpoints[0].idempotency = {
    key: { expr: 'tenant' },
    cachesError: true,
  };
  assert.throws(() => parseSpec(bad), /idempotency\.cachesError: 未知字段/);
});

test('step 的未知字段按 op 校验（return 不接受 table）', () => {
  const bad = minimal();
  bad.endpoints[0].steps = [{ op: 'return', status: 200, table: 'x' }];
  assert.throws(() => parseSpec(bad), /steps\[0\]\.table: 未知字段/);
});

test('方法不在枚举里会报错', () => {
  assert.throws(
    () => parseSpec(minimal({ endpoints: [{ method: 'FETCH', path: '/x', effects: [], steps: [] }] })),
    /method: 应为/,
  );
});

test('op 不在枚举里会报错', () => {
  assert.throws(
    () => parseSpec(minimal({ endpoints: [{ method: 'POST', path: '/x', effects: [], steps: [{ op: 'emit' }] }] })),
    /op: 应为/,
  );
});

test('attempts 必须是 >= 1 的整数', () => {
  assert.throws(() => parseSpec(minimal({ retry: { attempts: 0, on: [], maxSpanMs: 1 } })), /attempts: 应为 >= 1/);
  assert.throws(() => parseSpec(minimal({ retry: { attempts: 1.5, on: [], maxSpanMs: 1 } })), /attempts: 应为 >= 1/);
});

test('status 必须落在 100–599', () => {
  const bad = minimal();
  bad.endpoints[0].steps = [{ op: 'return', status: 99 }];
  assert.throws(() => parseSpec(bad), /status: 应为 100–599/);
});

test('effect 的 rows 必须是 >= 1 的整数', () => {
  const bad = minimal();
  bad.endpoints[0].steps = [{ op: 'effect', name: 'x', rows: 0 }];
  assert.throws(() => parseSpec(bad), /rows: 应为 >= 1/);
});

test('claim 不在枚举里会报错', () => {
  const bad = minimal();
  bad.endpoints[0].idempotency = { key: { expr: 'a' }, claim: 'insert_first' };
  assert.throws(() => parseSpec(bad), /claim: 应为/);
});

test('空 endpoints 数组报错（没有可判的对象）', () => {
  assert.throws(() => parseSpec(minimal({ endpoints: [] })), /一个端点都没有/);
});

test('一次报出所有问题，而不是遇到第一个就停', () => {
  try {
    parseSpec({ bogus: 1, retry: { attempts: 'x' }, endpoints: [] });
    assert.fail('应该抛错');
  } catch (err) {
    assert.ok(err instanceof SpecError);
    assert.ok(err.problems.length >= 3, `只报了 ${err.problems.length} 处`);
  }
});

test('ENUMS 的取值与实现里的一致', () => {
  assert.deepEqual(ENUMS.METHODS.slice(0, 4), ['GET', 'HEAD', 'OPTIONS', 'TRACE']);
  assert.ok(ENUMS.OPS.includes('effect'));
  assert.deepEqual(ENUMS.KEY_POLICIES, ['stable', 'regenerated']);
});

test('16 个示例文件全部能解析', () => {
  const names = [
    'ok-keyed-post', 'no-key', 'volatile-key', 'constant-key', 'regenerated-key',
    'single-dimension', 'claim-late', 'check-then-act', 'put-append', 'caches-500',
    'short-window', 'retry-4xx', 'bad-expr', 'no-steps', 'no-window', 'deep-steps',
  ];
  for (const n of names) {
    const spec = parseSpec(load(`${n}.json`));
    assert.equal(spec.endpoints.length, 1, `${n} 应该只有 1 个端点`);
  }
});
