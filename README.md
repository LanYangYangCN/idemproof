# idemproof

判一件事：**客户端重试一次，副作用会不会执行第二次。**

输入是一份 JSON 规格（端点实现 + 重试策略），输出是三值结论，每条结论都带见证。

| 结论 | 含义 | 退出码 |
| --- | --- | --- |
| `最多一次` | 六个条件全部通过，且串行重试与并发交错都只跑出 1 次 | 0 |
| `可能重复` | 至少一条确定性规则被违反，执行器能数出 ≥ 2 次 | 1 |
| `无法判定` | 信息不足 —— 弃权，**绝不落进「最多一次」** | 3 |

零依赖，Node ≥ 20，离线可跑。

---

## 为什么需要它

自动重试几乎是框架的默认行为：axios-retry、Polly、Spring Retry、gRPC 的 retry policy。
它们解决的是「网络抖了再试一次」，不是「再试一次会不会多扣一笔钱」。

重试安全不是一条规则，是**六个互相独立的条件的合取**。缺任何一个都会重复，而且
它们会互相掩盖 —— 串行测试全绿的系统，在并发下双执行；键稳定的系统，在窗口过期后
二次扣款。现有工具都停在运行时：中间件（[IdempotentAPI](https://github.com/ikyriak/IdempotentAPI)，331★）、
本地账本（[oncegate](https://github.com/sg9215/oncegate)）、pytest 动态测试
（[AgentReplayGuard](https://github.com/HangChi/AgentReplayGuard)）、可运行 starter
（[driftq-side-effects-starter](https://github.com/driftq-org/driftq-side-effects-starter)）。

没有一个工具在**部署前**回答：「这份 spec 会不会重复？如果会，是哪一步、哪一条语句？」

`idemproof` 做这件事。它不跑你的服务，只读你的规格，然后用两种独立的方式给出同一个数：
静态推守卫，动态跑执行器。

## 快速开始

```console
$ node bin/idemproof.mjs analyze examples/ok-keyed-post.json
idemproof · checkout · 1 个端点

结论  通过（最多一次）
分布  0 个可能重复 · 0 个无法判定 · 1 个最多一次
规则  0 条命中 · 0 处静态与实测不一致

────────────────────────────────────────────────────────────────

1. POST /orders
   上界      最多一次
   实测      1 次副作用（只投递一次）
   并发      1 次（交错 20 种，最坏 aaabbb）
   守卫      G1:ok  G2:ok  G3:ok  G4:ok  G5:ok  G6:ok

  未发现规则命中

────────────────────────────────────────────────────────────────
退出码 0
```

去掉幂等键，同一个端点立刻变成「可能重复」，并且能数出三次扣款：

```console
$ node bin/idemproof.mjs analyze examples/no-key.json
idemproof · billing · 1 个端点

结论  不通过（可能重复）
分布  1 个可能重复 · 0 个无法判定 · 0 个最多一次
规则  1 条命中 · 0 处静态与实测不一致

────────────────────────────────────────────────────────────────

1. POST /pay
   上界      可能重复
   实测      3 次副作用（重试 2 次）
   并发      未跑：没有去重键，无法构造同键并发
   守卫      G1:FAIL  G2:??  G3:??  G4:??  G5:??  G6:??

  规则   级别  说明
  IP001  错误  POST 有 1 处副作用，但没有任何去重键

────────────────────────────────────────────────────────────────
退出码 1
```

「不重复」和「安全」是两件事。常量键不会重复执行，但它会把不同意图合并成一个：

```console
$ node bin/idemproof.mjs analyze examples/constant-key.json
idemproof · checkout · 1 个端点

结论  不通过（最多一次）
分布  0 个可能重复 · 0 个无法判定 · 1 个最多一次
规则  1 条命中 · 0 处静态与实测不一致

────────────────────────────────────────────────────────────────

1. POST /orders
   上界      最多一次
   实测      1 次副作用（重试 1 次）
   并发      1 次（交错 20 种，最坏 aaabbb）
   守卫      G1:ok  G2:ok  G3:FAIL  G4:ok  G5:ok  G6:ok

  规则   级别  说明
  IP003  错误  键是常量：所有请求共用同一个键，第二个请求…

────────────────────────────────────────────────────────────────
退出码 1
```

缓存失败响应是另一类问题：副作用只发生一次，但重试永远拿不到成功：

```console
$ node bin/idemproof.mjs analyze examples/caches-500.json
idemproof · billing · 1 个端点

结论  不通过（最多一次）
分布  0 个可能重复 · 0 个无法判定 · 1 个最多一次 · 1 个会卡死
规则  1 条命中 · 0 处静态与实测不一致

────────────────────────────────────────────────────────────────

1. POST /charges
   上界      最多一次（重试会卡死）
   实测      1 次副作用（重试 2 次）
   并发      1 次（交错 20 种，最坏 aaabbb）
   守卫      G1:ok  G2:ok  G3:ok  G4:ok  G5:FAIL  G6:ok

  规则   级别  说明
  IP009  错误  失败响应会被写进去重表：重试命中缓存，永远…

────────────────────────────────────────────────────────────────
退出码 1
```

信息不足时弃权，而不是猜：

```console
$ node bin/idemproof.mjs analyze examples/bad-expr.json
idemproof · checkout · 1 个端点

结论  弃权（无法判定）
分布  0 个可能重复 · 1 个无法判定 · 0 个最多一次
规则  1 条命中 · 0 处静态与实测不一致

────────────────────────────────────────────────────────────────

1. POST /orders
   上界      无法判定
   实测      1 次副作用（只投递一次）
   并发      1 次（交错 20 种，最坏 aaabbb）
   守卫      G1:ok  G2:??  G3:??  G4:ok  G5:ok  G6:ok

  规则   级别  说明
  IP040  提示  键表达式解析失败：表达式在期望一个值的地方…

────────────────────────────────────────────────────────────────
退出码 3
```

### 看每一次尝试

`replay` 把重试的每一跳摊开，键、结果、本次副作用、是否命中去重：

```console
$ node bin/idemproof.mjs replay examples/volatile-key.json
重放 POST /orders

尝试  键          结果          本次副作用  去重命中
1     acme:req-1  抛出 timeout  1           否
2     acme:req-2  抛出 timeout  1           否
3     acme:req-3  抛出 timeout  1           否

副作用合计 3 次
  · 第 1 次尝试 / 第 2 步：orders.insert × 1
  · 第 2 次尝试 / 第 2 步：orders.insert × 1
  · 第 3 次尝试 / 第 2 步：orders.insert × 1
```

键里带 `requestId`，每次重试算出来的键都不一样 —— 去重表里躺着三条互不相干的记录，
一条也拦不住。这是最贵的那个 bug，因为代码看起来「明明加了幂等键」。

### 看并发

串行重试安全，不代表并发安全。`interleave` 枚举两个同键请求的所有执行顺序：

```console
$ node bin/idemproof.mjs interleave examples/claim-late.json
交错 POST /transfers

交错 20 种，最大副作用 2 次
最坏顺序 aaabbb（a/b 各代表一个同键请求）
退出码 0（这是描述型命令，不继承推断型退出码）
```

### 静态与实测对账

```console
$ node bin/idemproof.mjs crosscheck examples/claim-late.json
静态 ↔ 实测 对账（1 个端点）

ok    POST /transfers  静态=many  实测=1  并发=2

两边一致
```

静态说「可能重复」，串行只跑出 1 次（首次就成功，重试路径没走到），并发跑出 2 次。
这三行放在一起才说得通 —— 只贴其中一行都会误导。

### 九个场景一条命令

```console
$ node examples/demo.mjs
idemproof demo · 9 个场景

#  场景                                结论                实测  并发  规则
1  正例：稳定键 + 唯一约束 + 排他先行  通过（最多一次）    1 次  1 次  —
2  POST 有副作用却没有幂等键           不通过（可能重复）  3 次  未跑  IP001
3  键里带 requestId，每次重试都是新键  不通过（可能重复）  3 次  1 次  IP002
4  键是常量，不同意图被合并            不通过（最多一次）  1 次  1 次  IP003
5  先记账再占位，并发窗口内双执行      不通过（可能重复）  1 次  2 次  IP006
6  先查后写且无唯一约束                不通过（可能重复）  1 次  2 次  IP007
7  失败响应被写进去重表                不通过（最多一次）  1 次  1 次  IP009
8  去重窗口短于重试跨度                不通过（可能重复）  3 次  1 次  IP010
9  键表达式解析不了                    弃权（无法判定）    1 次  1 次  IP040

汇总：1 通过 / 0 有警告 / 7 不通过 / 1 弃权
退出码 0（演示不判问题）
```

## 输入格式

一份 spec 描述三件事：重试策略、端点的去重配置、handler 的语句序列。

```json
{
  "service": "checkout",
  "retry": {
    "attempts": 3,
    "on": ["timeout", "5xx"],
    "maxSpanMs": 30000,
    "keyPolicy": "stable"
  },
  "endpoints": [
    {
      "method": "POST",
      "path": "/orders",
      "effects": ["orders.insert"],
      "idempotency": {
        "key": { "expr": "tenant + ':' + body.clientKey" },
        "store": "dedupe",
        "unique": true,
        "claim": "insert-first",
        "windowMs": 86400000,
        "cachesErrors": false
      },
      "steps": [
        { "op": "insert", "table": "dedupe", "key": "$key", "unique": true },
        { "op": "effect", "name": "orders.insert", "rows": 1 },
        { "op": "return", "status": 201 }
      ]
    }
  ]
}
```

`steps` 是 handler 的骨架，只有六个 op：

| op | 含义 | 是否计入副作用 |
| --- | --- | --- |
| `insert` | 往表里写一行（`unique` 时冲突即终止） | 否（去重表是守卫，不是效果） |
| `read` | 读表，命中即复用首次结果 | 否 |
| `effect` | 产生副作用（扣款、发信、写业务表） | **是**（按 `rows` 计） |
| `lock` | 取行锁 | 否 |
| `return` / `throw` | 结束本次尝试 | 否 |

`$key` 是占位符，执行时替换成本次尝试算出来的幂等键。

### 键表达式

只支持 `+` 拼接、字符串字面量、标识符、零参调用。不用 `eval` —— spec 是外部输入，
把分析工具变成执行器是最坏的一种「方便」。

```
tenant + ':' + body.clientKey
tenant + ':' + uuid()
'orders'
```

易变输入是**枚举**出来的，不靠猜：

- 调用：`now()` `random()` `nonce()` `uuid()` `newId()`
- 变量：`requestId` `traceId` `attempt` `spanId` `retryIndex`

`body.timestamp` 这类字段**不算**易变 —— 字段名不可判定，靠猜会误报。这条限制写在
`src/keyexpr.mjs` 的注释里，也写在下面的「局限」里。

### 严格校验

未知字段一律报错，不静默忽略。`cachesError`（少个 s）不会被当成 `cachesErrors`：

```
$ node bin/idemproof.mjs analyze spec.json
规格有 1 处问题：
  endpoints[0].idempotency.cachesError: 未知字段（允许：key, store, unique, claim, windowMs, cachesErrors）
退出码 2
```

## 六个守卫

「副作用最多一次」被拆成六个独立条件。拆开的理由不是好看，而是它们**会互相掩盖**。

| 守卫 | 判什么 | 失败后果 | 规则 |
| --- | --- | --- | --- |
| G1 去重存在 | 有副作用的方法有没有去重键 | 重试 = 第二次执行 | IP001 / IP008 |
| G2 键稳定 | 键是否引用每次尝试都会变的输入 | 每次重试都是新键 | IP002 / IP004 |
| G3 键区分 | 键的自由变量是不是常量 | 不同意图被合并 | IP003 |
| G4 排他先行 | 唯一约束/锁是否早于第一个副作用 | 并发窗口内双执行 | IP006 / IP007 |
| G5 失败不缓存 | 失败结果会不会写进去重表 | 重试永远拿不到成功 | IP009 |
| G6 窗口覆盖 | 去重窗口是否盖住重试跨度 | 最后一跳二次执行 | IP010 |

每个守卫的状态是三值的：`ok` / `FAIL` / `??`。`??` 表示**不知道**，不是「没问题」。

## 15 条规则

分四组：001–005 键、006–008 顺序、009–011 时间与放大、040–049 证据。

| 规则 | 级别 | 后果 | 标题 |
| --- | --- | --- | --- |
| IP001 | 错误 | 重复 | 非幂等方法没有幂等键 |
| IP002 | 错误 | 重复 | 键表达式引用易变输入 |
| IP003 | 错误 | 吞掉 | 键退化为常量 |
| IP004 | 错误 | 重复 | 重试策略每次重新生成键 |
| IP005 | 警告 | 吞掉 | 键只有单个维度 |
| IP006 | 错误 | 重复 | 排他语句在副作用之后 |
| IP007 | 错误 | 重复 | 去重表无唯一约束（先查后写） |
| IP008 | 警告 | 待确认 | 方法语义可重复但 handler 有副作用 |
| IP009 | 错误 | 卡死 | 失败响应被写进去重表 |
| IP010 | 错误 | 重复 | 去重窗口短于重试最大跨度 |
| IP011 | 警告 | 放大 | 重试条件包含 4xx |
| IP040 | 提示 | 弃权 | 键表达式无法解析 |
| IP041 | 提示 | 弃权 | 端点缺 steps |
| IP042 | 提示 | 弃权 | 去重窗口或重试跨度未声明 |
| IP043 | 提示 | 弃权 | 交错空间超过上限 |

`npm run sync` 会拿每条规则声明的 `witness` 去**实跑**，断言这个编号真的出现在输出里。
一条「声明了但永远不会触发」的规则比没有规则更糟。

## 三值裁决与四个后果维度

`bound` 只有三个值，而且优先级是固定的：

1. 有一条 `outcome=duplicate` 的错误 → `many`（**确定性失败压过弃权**：已经知道会重复了，
   剩下的「不知道」不改变结论）
2. 否则有弃权码、或有 `unverifiable` → `unknown`
3. 否则 `once`

`stuck` / `lost` / `amplify` 是**另外三个维度**，不是 `bound` 的另外三个取值：

- `stuck` —— 次数没超，但重试永远拿不到成功（IP009）
- `lost` —— 次数没超，但不同意图被合并，操作被吞掉（IP003 / IP005）
- `amplify` —— 次数没超，但不可恢复的错误被反复重放（IP011）

把它们任何一个塞进 `bound`，屏幕上就会出现两句话互相否定 —— 「最多一次」和
「重试会卡死」可以同时为真，但「最多一次」和「可能重复」不行。

## 静态 ↔ 实测 互证

两侧独立：

- **静态**（`guards.mjs`）：只看 spec 的结构，推六个守卫的状态
- **实测**（`execute.mjs`）：真的把 steps 跑 `attempts` 遍，数 `effect` 的行数
- **并发**（`concurrent.mjs`）：枚举两个同键请求的所有交错，数最大副作用

只有「静态说最多一次、实测却 ≥ 2」才算矛盾。这时**不能挑一边信** —— 要么判据漏了
一条路径，要么执行器的语义错了。降级成 `unknown` 并在屏幕上写清两边各说了什么。

反方向（静态说可能重复、这次只跑出 1 次）不是矛盾，是重试路径没走到，记一行
「路径未覆盖，不是反驳」。

## 五道门

```console
$ node --test test/*.test.mjs 2>&1 | grep -E '^# (tests|pass|fail)'
# tests 128
# pass 128
# fail 0
```

```console
$ npm run sync 2>&1 | tail -3

15 项对账全部通过 —— 规则表、发射点、见证三者一致
退出码 0
```

剩下两道门不贴输出 —— 因为贴了会出事：

- `npm run check:readme` **不能**被它自己校验。README 里写一条「跑 check:readme 的输出」，
  这个脚本执行到那一行时会再启动一个自己，无限递归（跑满两分钟才被超时杀掉）。
- `npm run mutate` 要跑 15 轮完整测试，塞进逐字节校验会让这道门从 3 秒变成 3 分钟。

所以这两条命令只在这里写出来，不产生 console 块：

```bash
npm run check:readme   # 期望最后两行：N 条 README 命令逐字节一致 / 退出码 0
npm run mutate         # 期望最后两行：15/15 个变异被抓住，0 个存活 / 退出码 0
```

| 门 | 查什么 | 判据 |
| --- | --- | --- |
| `npm test` | 七个测试文件 | 全绿 |
| `npm run sync` | 规则表 ↔ 发射点 ↔ 见证 | 15 项对账，每条规则实跑触发 |
| `npm run check:readme` | README 里的每条命令 | 逐字节一致，stderr 无堆栈 |
| `npm run mutate` | 15 个变异 | 全部红在**预期的那一条**测试上 |
| `npm run demo` | 九个场景 | 汇总行可复现 |

`mutate` 的判据不是「测试挂了」，而是「挂在了我预期的那一条」。变异存活先怀疑
变异选错 —— 不改变任何可观测行为的变异必然存活。

## 与近邻的差别

| 项目 | 形态 | 与 idemproof 的关系 |
| --- | --- | --- |
| [IdempotentAPI](https://github.com/ikyriak/IdempotentAPI) 331★ | .NET 运行时中间件 | 它**实现**幂等，不**判定**你的配置是否成立 |
| [oncegate](https://github.com/sg9215/oncegate) 0★ | 本地意图账本 | 两阶段 begin/resolve，需要改调用方；不分析既有 spec |
| [AgentReplayGuard](https://github.com/HangChi/AgentReplayGuard) 0★ | pytest 动态测试库 | 要跑真实代码；idemproof 读规格就能判，且给出反例位置 |
| [driftq-side-effects-starter](https://github.com/driftq-org/driftq-side-effects-starter) 0★ | 可运行 starter | 演示一种正确写法，不判你的写法 |
| `retryproof` 同名仓 6 个（0★） | MCP gateway / n8n 测试 | 名字被占，语义也不同（它们测工作流，不判 HTTP 重试语义） |

共同点：都是**运行时**。没有一个在部署前回答「这份 spec 会不会重复」。

`idemproof` 的差异是三条：静态判据 + 可执行反例、三值（`unknown` 不折叠成 `once`）、
静态与实测必须给出同一个数。

## 局限

写在前面，因为它们会改变你对结论的解读：

1. **`steps` 是人写的骨架，不是从代码里抽的。** 它和真实 handler 的一致性靠人保证。
   这是「静态分析」在这里的边界：判的是**你声明的实现**，不是**你实际跑的实现**。
2. **`body.timestamp` 这类字段不判易变。** 字段名不可判定，猜会误报。宁可漏报
   （`unknown`），也不给一个看起来精确的错答案。
3. **交错以语句为粒度。** 一条 `effect` 内部被打断（比如发了半条消息）不在模型里。
4. **时间轴是固定退避序列**（0 / 5s / 15s / 35s）。它只用来判「第 N 跳是否超出窗口」，
   不参与结论推导；`maxSpanMs` 是你声明的总跨度，静态判据用的是它。
5. **只判 HTTP 语义。** 消息队列的 at-least-once、CDC 的重复投递不在范围内。

## 目录

```
bin/idemproof.mjs      CLI 入口（一行，只调 main）
src/parse.mjs          规格解析 + closed-world 校验
src/keyexpr.mjs        键表达式：tokenize / parse / freeVars / volatileRefs / evaluate
src/guards.mjs         六个守卫 + 补充检查
src/execute.mjs        执行器：真的跑 attempts 遍，数副作用
src/concurrent.mjs     并发交错枚举
src/verdict.mjs        三值裁决 + 退出码
src/rules.mjs          15 条规则（带 witness）
src/analyze.mjs        编排
src/crosscheck.mjs     静态 ↔ 实测对账
src/report.mjs         渲染
src/text.mjs           中文列宽
src/index.mjs          对外契约面
examples/              16 个规格 + demo.mjs
scripts/               四道门（sync / readme / mutate）
test/                  七个测试文件
```

架构与判据推导见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 许可

MIT
