// 规则表。每条规则都必须有一个「真的能让它触发」的见证：夹具文件或变异编号。
// scripts/check-rules-sync.mjs 会把每个夹具实跑一遍，断言这个 code 真的出现在输出里。
//
// 分组是给人看的坐标：001–005 键 / 006–008 顺序 / 009–011 时间与放大 / 040–049 证据。
// 用显式区间而不是「十位数字」：IP010 / IP011 的十位是 1，按十位分会掉进空桶（见铁律 109）。
//
// outcome 是这条规则的**后果类别**，不是严重度。四类后果互不替代：
//   duplicate —— 副作用会执行两次以上
//   stuck     —— 副作用没重复，但重试永远拿不到成功
//   lost      —— 不同意图被误判成重复，操作被吞掉
//   amplify   —— 不该重试的被反复重放
// 把 stuck 塞进 duplicate、或把 lost 说成 duplicate，屏幕上就会出现两句话互相否定。

export const RULES = [
  {
    code: 'IP001',
    severity: 'error',
    outcome: 'duplicate',
    title: '非幂等方法没有幂等键',
    when: 'POST/PATCH 的 handler 里有 effect 步骤，但端点没有 idempotency 配置',
    consequence: '客户端重试 = 第二次执行，次数上界等于重试次数',
    witness: { kind: 'fixture', file: 'examples/no-key.json' },
  },
  {
    code: 'IP002',
    severity: 'error',
    outcome: 'duplicate',
    title: '键表达式引用易变输入',
    when: '键表达式里出现 requestId / traceId / attempt / now() / random() / uuid() 这类每次尝试都会变的输入',
    consequence: '每次重试算出一个新键，去重表里堆着一堆没人复用的记录',
    witness: { kind: 'fixture', file: 'examples/volatile-key.json' },
  },
  {
    code: 'IP003',
    severity: 'error',
    outcome: 'lost',
    title: '键退化为常量',
    when: '键表达式的自由变量集为空（纯字面量拼接）',
    consequence: '所有请求共用一个键：第二个不同意图的请求被当成重复，直接返回第一个的结果',
    witness: { kind: 'fixture', file: 'examples/constant-key.json' },
  },
  {
    code: 'IP004',
    severity: 'error',
    outcome: 'duplicate',
    title: '重试策略每次重新生成键',
    when: 'retry.keyPolicy = "regenerated"',
    consequence: '键稳定这一条在策略层就被否定了，去重表形同虚设',
    witness: { kind: 'fixture', file: 'examples/regenerated-key.json' },
  },
  {
    code: 'IP005',
    severity: 'warning',
    outcome: 'lost',
    title: '键只有单个维度',
    when: '键的自由变量恰好 1 个',
    consequence: '同一主体的两次不同操作会共用一个键，第二次被误判成重复',
    witness: { kind: 'fixture', file: 'examples/single-dimension.json' },
  },
  {
    code: 'IP006',
    severity: 'error',
    outcome: 'duplicate',
    title: '排他语句在副作用之后',
    when: '去重表上的 unique insert 或 lock 出现在第一个 effect 之后',
    consequence: '并发窗口内两个请求都通过检查，各执行一次副作用',
    witness: { kind: 'fixture', file: 'examples/claim-late.json' },
  },
  {
    code: 'IP007',
    severity: 'error',
    outcome: 'duplicate',
    title: '去重表无唯一约束（先查后写）',
    when: '去重表上既没有 unique insert 也没有 lock',
    consequence: '两个并发请求同时读到「不存在」，然后各写一次',
    witness: { kind: 'fixture', file: 'examples/check-then-act.json' },
  },
  {
    code: 'IP008',
    severity: 'warning',
    outcome: 'unverifiable',
    title: '方法语义可重复但 handler 有副作用',
    when: 'GET/HEAD/PUT/DELETE 的 handler 里有 effect 步骤，且没有去重配置',
    consequence: '方法语义只保证「重复执行的结果一样」，不保证「副作用只发生一次」：追加型实现（append / charge / send）会重复',
    witness: { kind: 'fixture', file: 'examples/put-append.json' },
  },
  {
    code: 'IP009',
    severity: 'error',
    outcome: 'stuck',
    title: '失败响应被写进去重表',
    when: 'idempotency.cachesErrors = true',
    consequence: '重试命中缓存的失败，永远拿不到成功（次数没超，但请求卡死）',
    witness: { kind: 'fixture', file: 'examples/caches-500.json' },
  },
  {
    code: 'IP010',
    severity: 'error',
    outcome: 'duplicate',
    title: '去重窗口短于重试最大跨度',
    when: 'idempotency.windowMs < retry.maxSpanMs',
    consequence: '最后一跳落在窗口外，去重记录已过期，副作用再执行一次',
    witness: { kind: 'fixture', file: 'examples/short-window.json' },
  },
  {
    code: 'IP011',
    severity: 'warning',
    outcome: 'amplify',
    title: '重试条件包含 4xx',
    when: 'retry.on 里有 "4xx"',
    consequence: '认证失败、参数错误这类不可恢复的响应被反复重放，放大下游压力',
    witness: { kind: 'fixture', file: 'examples/retry-4xx.json' },
  },
  {
    code: 'IP040',
    severity: 'info',
    outcome: 'abstain',
    title: '键表达式无法解析',
    when: '键表达式语法错误（未闭合字符串、未知字符、多余记号）',
    consequence: '弃权：不知道键依赖什么，就不能说它稳定',
    witness: { kind: 'fixture', file: 'examples/bad-expr.json' },
  },
  {
    code: 'IP041',
    severity: 'info',
    outcome: 'abstain',
    title: '端点缺 steps',
    when: '端点没有 steps 数组，或数组为空',
    consequence: '弃权：无法验证声明的 claim 与实现是否一致',
    witness: { kind: 'fixture', file: 'examples/no-steps.json' },
  },
  {
    code: 'IP042',
    severity: 'info',
    outcome: 'abstain',
    title: '去重窗口或重试跨度未声明',
    when: 'windowMs 或 maxSpanMs 缺失，而重试次数大于 1',
    consequence: '弃权：无法判「最后一跳是否落在窗口内」',
    witness: { kind: 'fixture', file: 'examples/no-window.json' },
  },
  {
    code: 'IP043',
    severity: 'info',
    outcome: 'abstain',
    title: '交错空间超过上限',
    when: '两个同键请求的交错数超过 4096',
    consequence: '弃权：并发这一面没有跑完，不能说「并发下也只有一次」',
    witness: { kind: 'fixture', file: 'examples/deep-steps.json' },
  },
];

export const GROUPS = [
  { name: '键', from: 1, to: 5 },
  { name: '顺序', from: 6, to: 8 },
  { name: '时间与放大', from: 9, to: 11 },
  { name: '证据', from: 40, to: 49 },
];

export function ruleByCode(code) {
  return RULES.find((r) => r.code === code) ?? null;
}

export function outcomeOf(code) {
  const r = ruleByCode(code);
  return r ? r.outcome : 'unknown';
}
