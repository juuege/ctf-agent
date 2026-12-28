# dsh-ctfpilot 产品文档

> 本文档是产品级需求对齐的锚点。任何 agent 改代码前必须读本文档。
> 违反产品定位 = 破坏产品，不管代码多优雅。

---

## 一、产品是什么

dsh-ctfpilot 是一个 **CTF 自动解题智能体**，部署在 DSH（DeepSeek Harness）桌面端。

用户点"开始解题"→ 系统自动拉题、读题、起环境、解题、提交 flag、记录战绩。

## 二、用户是谁

**团队**：多人使用同一套 DSH harness 和编排流程，但各自开独立会话、专注不同题目——防止单人看过多 agent 会话疲劳或跟不上。

**两种使用场景**：
1. **一键全自动**：点一下按钮，系统自动拉题→分区→批量扫描→队列消费→提交→记录，选手只看最终战绩
2. **持续运行**：系统持续解题，选手随时加入新题或停止

## 三、产品解哪些题

**全平台**：
- CTF2 平台练习题和比赛题
- 本地附件题（zip/二进制/图片等）
- 任意 URL 靶机题

## 四、核心价值 = LLM 推理解难题

**这是产品的命根子。** fast path 探测器不是 LLM 的替代品，是 LLM 的**并行加速器**。

### fast path 和 LLM 的关系：并行取快

```
一道题同时跑两条路：
  ├─ fast path：LLM 先识别题型 → 针对性跑预写脚本（base64/XOR/PNG/RSA 等）→ 秒出 flag
  └─ LLM deep path：LLM 假设循环推理 → 解 SSTI/SQLi/复杂 crypto 等难题
  谁先出 flag 谁赢
```

**关键认知**：fast path 不是"简单题走 fast path、难题走 LLM"的串行 fallback。fast path 是和 LLM **同时跑**的加速器——LLM 先识别题型，fast path 根据识别结果跑针对性脚本，两条路并行竞速。

| 题型 | fast path 做什么 | LLM 做什么 | 并行竞速 |
|---|---|---|---|
| base64/XOR/caesar | 预写脚本秒解 | 也在推理 | fast path 赢 |
| SSTI/SQLi/路径穿越 | web-oracle 探测引导方向 | LLM 推理利用 | 可能 LLM 赢 |
| 复杂 crypto/逆向 | RSA 数值扫描等 | LLM 假设循环 | 可能 LLM 赢 |
| 平台交互 | auto-bootstrap 封装 | — | fast path 赢 |

**去掉 LLM = 产品只剩简单题 = 没有产品。** fast path 解不了 SSTI/SQLi/复杂 crypto，这些必须靠 LLM。

## 五、效率优化的正确含义

**不是"去掉 LLM"，是"让 fast path 和 LLM 并行竞速，谁快用谁"。**

| 优化方向 | 怎么做 | 预期 | 破坏产品吗 |
|---|---|---|---|
| fast path 并行竞速 | fast path 和 LLM 同时跑，取先出 flag 的 | 2-10x（简单题秒解） | 不破坏 |
| 平台交互封装 | auto-bootstrap 一次调用 | 15x | 不破坏，v0.8.0 已建 |
| Web 探测收敛 | web-oracle 3 轮 | 10x | 不破坏，v0.8.0 已建 |
| 知识检索精准 | 渐进召回+负向召回 | 3-5x | 不破坏，v0.8.0 已建 |
| 批量处理 | 引擎批量扫描 | 10-40x（摊薄） | 不破坏，纯增量 |

**"万倍"不现实**——LLM 推理速度是物理限制。100-1000 倍是可达的。

## 六、flag 提交：两种比赛模式

| 比赛模式 | flag 提交 | 谁提交 |
|---|---|---|
| **Agent 竞技场** | 引擎自动提交 flag 到平台 | agent 自己提交 |
| **CTF 夺旗赛 / 数据安全夺旗赛** | 人类用 agent 获取 flag 后，上平台手动提交 | 人类自己提交 |

## 七、自动模式解不出时

**队列重试**：解不出的题进队列，等下一轮自动再试。不是停下等人工，不是无限重试。

## 八、环境配额

**硬限制**：平台限制同时运行多少个容器环境，不可突破。引擎侧负责释放环境（解完一题立刻销毁环境释放配额），配额不空转。

## 九、团队战绩归属

**汇总账本**：所有人的战绩汇总到同一账本，看板展示全局进度。按人分账可查看个人贡献。

## 十、架构约束（代码实证，不可违反）

1. **DSH 是单会话单 agent**：`injectAgentMessage` 只注入当前会话（lib/index.js:1357），不能创建新会话
2. **一个 agent 同时只能一个 solve run**：`solveRuns` Map key=agent（lib/index.js:1980）
3. **插件不能并行多 agent**：没有 API 创建新会话或并行 followup
4. **DSH 命令注册要求 input.hint 非空**：空 hint 导致 DSH 启动 crash

## 十一、现有业务流程（不可破坏）

```
用户点 /ctf2-solve-start
  → switchSolvePresetEx 切预设
  → solvePromptText 组题面
  → injectAgentMessage 注入当前会话
  → armSolveRun 建运行态
  → agent 调 ctf2 工具解题
  → propose_submit 自动提交验证
  → record-win 原子落账
```

## 十二、自演化闭环（RSI + 知识精炼）

产品不只是解题工具，还有两条**解题之后的自演化闭环**——解题产生数据，数据喂给自演化，自演化让下一轮解题更强。三者构成"解题—自演化—再解题"螺旋。

### RSI（递归自演化）——改进引擎能力

RSI 改进的是**探测器、技能卡、prompt 等解题能力载体**，解题是它的数据源。

```
解题产生数据（fixations/error热点/分类通过率/raw-echo/技能卡缺口）
  → RSI cycle() 采集信号 → 塑形提案 → 追加 proposals.jsonl
  → 人触发 transition(adopt) → version-chain 双写 + 快照回滚
  → 改进后的探测器/技能卡/prompt 回到下一轮解题
```

**RSI 不改动解题流程**——它读解题数据，写改进提案，人触发采纳。解题流程完全不动。

### 知识精炼——改进知识卡

知识精炼改进的是**知识库里的经验卡（lessons）**，让召回更精准。

```
writeup → refine 全流程（plan→material→submit→ablate→report→eval→verdict→finalize）
  → refine_finalize 把 champion 写进 cases.jsonl + 重建 lessons 影子
  → knowledge.merge_refined() 保证 rebuild-knowledge 不抹掉人工精炼字段
  → 下一轮召回更精准
```

**精炼不改动解题流程**——它读 writeup，写精炼后的知识卡，解题流程完全不动。

### 消融——RSI 和精炼的共用评测底座

所有精炼/演进都是一次 trial：候选 vs 现役同环境跑，物理采集指标判优。判优公理：准确率一票否决 → 快优先 → 评价 fail 一票否决。

### drill——精炼闭环的素材来源

drill（未解题成果档案）是精炼的素材来源：把未解题的补解记录+writeup 喂给精炼，产出更好的知识卡。drill 是练兵，不是实战。

### 自演化闭环和解题的关系

| 闭环 | 改进什么 | 改动解题流程吗 | 数据从哪来 |
|---|---|---|---|
| RSI | 探测器/技能卡/prompt | 不改动 | 解题产生的 fixations/error 热点 |
| 知识精炼 | 经验卡 lessons | 不改动 | writeup + drill 补解记录 |
| 消融 | 评测底座（不改进，只裁判） | 不改动 | 候选 vs 现役同环境跑 |

**三条闭环都不改动解题流程**——它们是解题之后的独立自演化，解题是它们的输入，不是它们的一部分。

## 十三、不可破坏的产品底线

1. **LLM 推理解难题是核心价值**——不能把 LLM 替换成确定性探测，web 题 fast path 解不了
2. **fast path 是并行加速器，不是替代品**——fast path 和 LLM 同时跑，不是串行 fallback
3. **现有解题流程不可破坏**——ctf2-solve-start / ctf-solve-start / ctf-drill-start 是业务流程
4. **DSH 单会话单 agent**——不能创建新会话、不能并行多 agent
5. **DSH 命令 input.hint 非空**——空 hint 导致 DSH 启动 crash
