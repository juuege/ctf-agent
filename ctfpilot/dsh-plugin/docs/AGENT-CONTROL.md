# CTFPilot Agent 控制面维护说明

更新时间：2026-12-11。本文描述当前工作树中的 Host 解题生命周期门禁，供后续 AI 维护者修改、审计和回归使用。代码真源为 `lib/index.js`，测试真源为 `test/`；本文不能替代源码与官方接口核查。

## 1. 目标与边界

本轮只合入可确定验证的最小控制机制：

1. 正常解题和消融运行均有工具调用预算与总墙钟。
2. 正常解题可识别连续、完全相同的工具调用与结果，停止确定性空转。
3. 超限后的停止由 Host 的取消接口执行，不依赖模型阅读提示词后主动收手。
4. 正常解题绝不写消融台账；普通未布防会话不被修改。
5. 任何 flag 成功结论仍以引擎物理证据为准，LLM 自述不具备裁决权。

本版没有实现大规模 Agent Swarm、best-of-N、在线 LLM critic、自动 fresh-context retry，也没有用真实题库证明 solve rate 或 adversarial clock 改善。不得把本轮工程门禁写成“已验证 SOTA”。

## 2. 官方接口依据

核查基线：DSH `0.2.2-rc.5`，官方源码固定提交 `9c2670d3bce5275e0d1610272958121af87787bb`。

源码入口：<https://github.com/deepseek-ai/deepseek-harness/tree/9c2670d3bce5275e0d1610272958121af87787bb/packages/>

| 接口 | 当前用途 | 必须保持的语义 |
|---|---|---|
| `tools/pre-execute(exec,next)` | 布防 Agent 的预算计数、身份校验和超限拒绝 | 可返回 allow/deny/cancel；普通 Agent 必须调用 `next()` 直通 |
| `tools/result(exec,result)` | 观察最终工具结果，计算重复指纹和识别物理解题证据 | 成功值读 `result.value`；错误读 `result.error`；该事件用于观察，不伪造工具结果 |
| `agent/status` | 自然 idle 撤防；消融未 report 时补收尾 | 状态目前只有 `idle/running`；多个监听器都必须能收到事件 |
| `agent/request` | 仅给已布防消融 Agent 设置 `maxTokens` 上限 | 不改 provider、model 或 reasoning effort；未布防请求原样返回 |
| `exec.concludeTurn()` | 成功的消融 report 正常结束回合 | 只有成功工具结果可靠携带该语义；denied result 不得被当作可靠收尾机制 |
| `agent.cancel({kind:'hook',reason})` | 正常解题和消融的预算、重复或墙钟硬停止 | 同步触发、异步收敛；异常必须记录，不能伪装成功 |

Host `ctx.sessions` 与 Client `ctx.sessions` 是不同 API。Host 插件使用 `ctx.subagents` 前必须按当前宿主规则声明或动态 inject，禁止凭名称猜服务。

## 3. 两套状态必须分离

### 3.1 正常解题：`solveRuns`

布防入口只有：

- `ctf-solve-start`：预设切换成功且题面 followup 注入成功后，调用 `armSolveRun(agent,'start')`。
- `ctf-continue`：续攻 followup 注入成功后，调用 `armSolveRun(agent,'continue')`。

注入失败不布防，不留 watchdog。不能仅凭 `ctf-quick` 预设布防，因为消融也复用该预设。

每个运行保存：随机 `runId`、入口来源、工具调用数、最近结果指纹、连续重复数和墙钟 timer。每次显式续攻建立新的有界回合，不把预算静默累积成无限授权。

停止路径：

1. `tools/pre-execute` 在预算内计数并放行；第一次超预算调用返回 deny。
2. 墙钟 timer 到期或重复指纹达到阈值时进入同一停止函数。
3. 停止函数清理 timer 和运行状态，调用 `agent.cancel({kind:'hook'})`，写 `solve-guard` 日志。
4. 取消异常写 `stop-error` 和错误日志；不得记成无错误的正常收尾。

撤防路径：

- Agent 自然 idle；
- 用户发起 `ctf-writeup`；
- `ctfpilot solve` 工具自身的 sidecar、run_id、题目目录和退出码校验通过后，`tools/result` 收到 `result.value.solved === true`。

自然语言中的 SOLVED、助手自述 flag、单独的 `propose_submit` 卡片均不能撤防。正常解题停止或撤防都不调用 `refine report`。

### 3.2 消融运行：`ablationRuns`

仅由带 `runSpec` 的消融协议派发布防。运行身份绑定 `trial / variant / round / item`，report 身份不匹配直接拒绝。

- 普通工具调用受 `ablationCallBudget` 限制。
- report 最多尝试两次；继续重试触发 `report-retry-limit`。
- 墙钟到期触发 `wall-clock-timeout`。
- 自然 idle 且没有成功 report 时，由 Host 执行一次 `turn-ended-without-report` 收尾。
- 超预算、report 重试超限和墙钟超时先请求真实取消，再由 Host 调用引擎 `refine report` 做物理复核。
- Host 自动上报中的 `--correct 0` 只是保守自报值；引擎按 tagged 轨迹和物理检查裁决。
- 上报成功或失败都必须显式返回并落盘；失败不得伪写成功。
- 只有 Agent 的成功 report 走 `completeAblationReport()` 并调用 `exec.concludeTurn()`。所有 denied 路径不调用它。

## 4. 重复检测的口径与局限

指纹输入为：工具名、参数、最终成功值，或错误的 message/code/name；使用 SHA-256。摘要只参与内存比较；日志写计数与原因，不保存摘要、flag、完整路径或工具输出。

只有“连续且完全相同”的调用与结果达到阈值才判定 `repeat-stall`。任一输入或结果变化都会重置连续计数。交替调用、不断产生不同输出但语义上无进展的行为，不属于该确定性检测能力，仍由调用预算和总墙钟兜底。

## 5. 配置

| 字段 | 默认 | 合法范围 | 作用域 |
|---|---:|---:|---|
| `ablationCallBudget` | 8 | 1–64 | 单次消融普通工具调用 |
| `ablationWallSeconds` | 600 秒 | 1–3600 秒 | 单次消融运行 |
| `ablationMaxTokens` | 16384 | 1024–131072 | 已布防消融 Agent 的每次请求 |
| `solveCallBudget` | 64 | 1–256 | 正常解题每个显式开始/续攻回合 |
| `solveWallSeconds` | 1800 秒 | 30–7200 秒 | 正常解题每个显式回合 |
| `solveRepeatLimit` | 3 | 2–12 | 正常解题连续完全相同结果 |

这些值在 `lib/index.js` 的 Config schema 中定义，并在 `cordis.patch.yml` 给出显式默认。测试可直接向 `apply()` 传入更小值以缩短合成场景；这不改变生产 schema 下限。

## 6. 日志与排障

统一文件：`<engineDir>/redrill-host.log`。

- `source=solve-guard`：`armed / stopped / stop-error / disarmed`。
- `source=ablation-guard`：布防、真实取消、Agent report、Host 物理收尾及收尾错误。
- 通过 `runId` 区分正常解题回合；通过 `trial/variant/round` 区分消融运行。
- 原始取消或上报异常还会进入既有错误日志；不得只保留截断头部而丢失根因。

如果真实 Host 行为没有变化，先确认 DSH 是否完全退出并重启、当前 profile 是否指向这份源码，再检查日志。Node 不会热重载已经加载的磁盘模块。

## 7. 回归与 A/B 证据

核心合成测试：

```powershell
node test/verify-solve-guard.mjs
node test/verify-ablation-guard.mjs
```

2026-12-11 同一组新测试的回放结果：

| 对象 | 修改前 incumbent | 当前实现 | 说明 |
|---|---:|---:|---|
| 正常解题门禁 | 10 通过 / 5 失败 | 15 通过 / 0 失败 | 旧版缺预算、continue、重复和墙钟控制，也没有所需硬取消 |
| 消融门禁 | 14 通过 / 3 失败 | 17 通过 / 0 失败 | 旧版在 denied 路径伪调用 conclude，且预算停止未真实取消 |

其他已完成回归：命令桥 211/0、解题证据 13/0、工作流 50/0、argv 5/0、客户端 207/0，分发检查通过，完整 smoke 输出 `ALL SMOKE TESTS PASSED`。测试均使用合成桩或隔离副本；客户端测试中的预设错误日志是刻意场景，不是测试失败。smoke 中 `eval-retrieval` 返回既有的 `FAIL (INCOMPARABLE)` 领域结论，脚本正确将其与桥接故障区分；本轮未重置或重对齐知识库基线。

这些结果是工程行为回归，不是真实模型效果实验。没有运行真实 `ab-0001`，没有恢复旧失控会话，也没有重置生产知识库基线。

## 8. 研究证据与采纳纪律

| 来源 | 证据状态 | 本轮处理 |
|---|---|---|
| [Verifiable pXRD, arXiv:2611.17539](https://arxiv.org/abs/2611.17539) | 全文精读，未本域复现 | 借鉴可验证 hill climbing、fresh retry 的方向；reviewer 不能覆盖物理裁判。论文中 reviewer 准确率与 false-stop 风险说明其不适合硬裁决 |
| [Intervened Partial Replay, arXiv:2612.17271](https://arxiv.org/abs/2612.17271) | 全文精读，未本域复现 | “失败点定位 + 有界部分重放”仅列为候选；混合结果不证明在线 critic 或清上下文普遍更优 |
| [Kimi K2.5 Agent Swarm, arXiv:2602.02276](https://arxiv.org/abs/2602.02276) | 全文精读，未本域复现 | 只保留动态分解、独立子上下文、选择性回传和全局预算作为后续设计约束；没有证明同 token/同费用下提升 CTF solve rate |
| [Metamaterial Agentic Swarm, arXiv:2611.26743](https://arxiv.org/abs/2611.26743) | 全文精读，非 LLM Agent | 仅可借鉴探索状态与已验证 incumbent 分离；不能引用为 LLM swarm 或并行提速证据 |
| [To Critic Or Not To Critic, arXiv:2611.32013](https://arxiv.org/abs/2611.32013) | 全文精读，领域不同 | 讨论 RL value critic，不是运行时自然语言批判器，不能作为在线 critic 的直接依据 |

当前采纳的是可测试的 Host 硬边界，不是上述论文机制的复现。任何后续性能机制都必须同模型、同题库、同预算做 A/B，并保证准确率不下降；主指标仍为 adversarial clock。

## 9. 后续候选，尚未实现

- **真正的 fresh retry**：使用受支持的新 Session 或 spawn 子 Agent，传入最小证据摘要和验收条件。compaction 不是上下文重置，fork 会继承父历史，自然语言“忽略过去”也不是隔离。
- **有界委派**：最多 0/1/2 个独立子任务，每个有输入范围、验收条件和全局预算；不能把并行 Agent 数当作效果指标。
- **部分重放**：先能确定性定位失败点，再小流量验证；不得让 LLM critic 推翻物理验证。
- **真实效果 A/B**：在同模型、同题库、同费用口径下测量 solve rate、adversarial clock 和方差。未跑之前只能称候选。

> AI生成
