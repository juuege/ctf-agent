# 知识库运维手册（KNOWLEDGE-OPS）—— AI 可执行的扩展与治理 SOP

> 本手册面向两类读者：**人类维护者**与**AI 助手**。所有操作均设计为「改数据文件 + 跑命令」级，
> 引擎与面板代码零改动。AI 助手可直接按本文流程扩展领域、批量补题解、治理知识库质量。
>
> 体系总纲：**领域（domain）→ 题型（category）两级结构**，唯一源文件 `engine/taxonomy.json`。
> 当前内置：`ctf`（12 题型：crypto/web/pwn/reverse/forensics/misc/osint/pentest/mobile/ics/blockchain/ai-ctf）
> 与 `data-sec`（10 细分题型，见下）。后续 AI 安全等新领域照第六节方法新增。

## 0. 全链路速查

| 动作 | 命令（引擎 CLI / 面板） | 说明 |
|---|---|---|
| 看体系全貌 | `ctfpilot.py taxonomy list` / `/ctf-taxonomy` | 领域→题型→别名→路由正则计数 |
| 体系健康自检 | `ctfpilot.py taxonomy audit` / `/ctf-taxonomy audit` | 正则可编译、无 id 冲突、账本无孤儿 category；doctor 也集成本项 |
| 新题该归哪类 | `ctfpilot.py taxonomy suggest --text "<题面>"`（或 `--file <path>`）/ `/ctf-taxonomy suggest <题面>` | 全部路由正则投票 + 各题型 signals 词面匹配 → top 建议与置信度；零命中提示按 §6 六步法新增子类 |
| 错标签修复 | `ctfpilot.py taxonomy reclassify --name <题名> --category <新题型> [--dry-run]` | 把题名匹配的全部账本行（做题行+writeup 学习行）及其 lessons 卡迁到新题型；目标类须已注册；同技术链撞卡自动合并；recall 立即生效 |
| 学习一篇 writeup | `ctfpilot.py learn-writeup <file>` | 落库+建卡+自动触发知识库重建；同 md5 重复学习自动跳过 |
| 领域级召回 | `ctfpilot.py recall --domain data-sec [--query 关键词]` | 聚合该领域全部题型经验卡，信号分排序 |
| 题型级召回 | `ctfpilot.py recall --category <id>` | 支持题型 id、中文别名、`domain/category` 复合形式 |
| 全量重建 case 索引 | `ctfpilot.py rebuild-knowledge writeups` | 幂等；输出各题型 case 数 |
| 召回质量回归门 | `ctfpilot.py eval-retrieval` | 同队列 top1/top3 回归超 5pp 触发 FAIL；查询队列变化触发 INCOMPARABLE/FAIL，不做数值通过 |
| 六维回归门 | `ctfpilot.py eval-suite` / 面板「回归门禁」 | 知识库大改后必跑 |

## 1. 数据流（谁在消费 taxonomy）

```
engine/taxonomy.json ──┬─> writeup_learner.learn-writeup  （writeup 题型判定 + 关键词路由兜底）
                       ├─> trajstore.recall(_multi)        （--domain 聚合召回）
                       ├─> dashboard blob 的 taxonomy 段   （面板下拉两级分组，数据驱动）
                       └─> taxonomy audit / doctor         （健康检查）
writeups/*.md ──> learn-writeup（逐篇落卡）──> lessons 表 + skills/learned/*.json
             └──> rebuild-knowledge（全量）──> skills/knowledge/cases.jsonl（177+ cases）
```

要点：**面板读的是 taxonomy 数据文件，不是代码**——taxonomy.json 加了新领域，面板下拉自动出现新分组。
`writeup_learner.py` 内置的 CAT_MAP/TECH_PATTERNS 仅是 taxonomy.json 缺失/损坏时的降级兜底（audit 会标红 FALLBACK）。

## 2. writeup 模板（结构化字段决定卡质量）

learn-writeup 解析以下字段（A/B 格式皆可，B 格式逐行 `- 字段: 值` 最稳）：

| 字段 | 落库效果 | 必写 |
|---|---|---|
| `题型:` | 路由到 taxonomy 题型。接受题型 id（`desensitization`）、中文别名（`脱敏`）、复合形式（`data-sec/分类分级`） | ★ |
| `识别信号:` | when_to_use → recall 的信号匹配文本 | ★ |
| `核心技术链:` | 结构化 technique 卡（按顿号拆成多卡） | ★ |
| `失败原因:` | 错误路径证据，写进 lesson snippet | 推荐 |
| `可迁移模式:` | 跨题复用的方法论 | 推荐 |
| `陷阱类型:` / `变体预测:` / `适用限制:` / `未测试:` / `结果:` / `flag:` | 四维标 tag / 判定 solved | 可选 |

不写 `题型` 时引擎按 taxonomy 的 patterns 关键词投票（category_inferred=True 会在 audit/看板标注——人工复核优先看这类）

## 3. 当前 data-sec 领域的 10 个细分题型

| 题型 id | 中文名 | 代表卡 |
|---|---|---|
| classification-grading | 数据分类分级 | 分类分级四步法 |
| sensitive-discovery | 敏感数据识别与发现 | 三层识别法（正则→校验位→上下文） |
| desensitization | 数据脱敏与去标识化 | 弱脱敏可还原性分析 |
| crypto-keymgmt | 数据加密与密钥管理 | 国密改造与密钥生命周期 |
| data-leak-dlp | 数据泄露防护（DLP） | DLP 告警规则设计与降噪 |
| api-datasec | 接口与 API 数据安全 | 越权/过度暴露三查 |
| db-storage-sec | 数据库与存储安全 | 拖库三路径排查 |
| log-audit-trace | 日志审计与溯源 | 时间线还原与水印溯源 / 审计告警规则设计 |
| compliance-privacy | 数据合规与隐私保护 | 个保法数安法义务映射 |
| data-flow-sharing | 数据流转与共享安全 | 隐私计算选型 |

## 4. AI 常态化任务 A：批量补未解出题的题解（search→learn SOP）

账本里未解出的题目是持续的学习素材。标准流程：

1. **取清单**：`sqlite3 memory/trajectories.sqlite` 查同名最新行中 `kind='solve' AND solved=0`，
   剔除明显的目录名噪音项（`attachment/raw/src/dist/question` 等）与纯 README 仓库容器；按 attempts 降序排优先级（引擎挣扎越狠学习价值越大）。
2. **按赛分组搜索**：`<比赛名> <年份> writeup`（两路并发），优先抓：
   - 队伍博客 / 个人站（mengxiblog.top、xz.aliyun.com、cnblogs.com 等可直抓）
   - CTF-Archives / 官方仓库（GitHub raw 可拉）
   - CSDN 时常反爬（521），换源即可，不硬刚
3. **逐题写卡**：每题一张 writeup md 存 `engine/writeups/<赛事>__<题名>.md`，按第 2 节模板填结构化字段，
   `结果:` 标 `SOLVED (人工复盘学习，来源 <url>)`，禁止编造解法——搜不到就记录"无公开题解"跳过。
4. **落库**：`ctfpilot.py learn-writeup writeups/<file>.md`，看 category 是否命中预期。
5. **收口**：一批做完跑 `rebuild-knowledge writeups` + `recall --domain ctf --query <相关词>` 抽查 + `eval-retrieval`。

首批成果（2026-12-01 本轮）：21 张卡落库（2026/2025 极客少年 11 张 + HGAME pwn 3 张 + 数据安全 10 张，其中 1 张源于既有数据安全赛题）。

## 5. AI 常态化任务 B：知识库质量治理

错标签发现与修复的完整闭环（做新题/读新题解的三个时机都用得上）：

1. **落库前（发现）**：拿不准归哪类时先跑 `taxonomy suggest --text "<题面或题解摘要>"` —— 引擎对文本跑全部路由正则投票 + signals 词面匹配，给出 top 建议与 confidence（strong/weak）。weak/平分时人工定夺；零命中说明现有题型都不匹配，若确属新知识域按 §6 六步法登记后再落库。
2. **落库中（声明）**：writeup 显式写 `- 题型:`（id/中文别名/`domain/category` 复合均可）。未声明的会走 patterns 推断并标 `category_inferred`（learn 输出会提示）。`
3. **落库后（修复）**：发现历史题归错类（如数据安全题被路由到 forensics/misc），用 `taxonomy reclassify --name <题名> --category <新类> --dry-run` 预览 → 去掉 --dry-run 执行迁移（challenges 做题行 + writeup 学习行 + lessons 卡 + learned json 同步；同技术链已有卡则旧行并入）。若源 writeup md 已丢失（0.4.6 前机制），可从 lessons 卡素材重建 md 后 learn，再用 reclassify 清理旧行。首个实战案例：2025 龙健杯数据安全 1/2/4 三题从 forensics/misc 迁至 api-datasec/data-leak-dlp/sensitive-discovery（2026-12-01）。

其余治理项：

- **毒卡排查**：面板经验卡详情看「被召回 N 次 · 计功 M 次」，M/N 长期为 0 的卡考虑下线或重写；`hit_count=0` 的卡检查 signals 是否路由词面写偏。
- **category_inferred=True 的卡**：跑 `taxonomy suggest` 拿引擎建议后 reclassify，或在 writeup 补 `- 题型:` 重学。
- **新卡信号词面自查**：retrieval 的 signal 打分是「题面 token × 卡 signals/snippet 词面重合」——写卡时 `识别信号:` 用**词面信号串**（`逗号数字数组 + 超界回绕 + 凯撒变体题面话术`），不要写成完整场景长句（长句里大量虚词挤占比）。扩容一批卡后 evaluable 集合变化会得到 `INCOMPARABLE/FAIL`，不是数值 PASS，也不等同于算法回归。先查看 `skills/knowledge/eval-latest.json` 的队列指纹、逐项排名及 added/removed/changed 证据，在固定队列上完成算法 A/B；只有维护者明确确认重对齐后，才可执行 `--save-baseline`。
- **回归门**：任何 rebuild 后 `eval-retrieval` 若在同队列上 FAIL 超 5pp，先怀疑新卡的 signals 写偏（把高频通用词写进 signals 会污染排序）；若是 INCOMPARABLE，先处理队列身份，不得用调分或重置基线掩盖。

## 6. 新增领域/题型的六步法（零代码，AI 可执行）

以"AI 安全领域（ai-sec）"为例——**全程只改两个数据文件**：

1. **登记体系**：`engine/taxonomy.json` 的 `domains` 加一个对象：
   ```json
   "ai-sec": {
     "label": { "zh": "AI 安全", "en": "AI Security" },
     "categories": {
       "prompt-injection": {
         "label": { "zh": "提示注入攻防", "en": "Prompt Injection" },
         "aliases": ["提示词注入", "prompt injection", "越狱"],
         "signals": ["system prompt 泄露", "指令覆盖", "多轮诱导"],
         "patterns": [
           { "re": "提示注入|prompt.?injection|越狱|jailbreak", "tech": "prompt injection testing (direct/indirect, tool-call hijack)" }
         ]
       }
     }
   }
   ```
   patterns 的 re 走 Python regex（IGNORECASE）；signals 供 recall 信号比对与面板悬停；aliases 让 writeup 能用中文声明题型。
2. **自检**：`ctfpilot.py taxonomy audit` —— 正则可编译、id 无冲突即 PASS。
3. **写种子卡**：按第 2 节模板给每个题型写 1-2 张 writeup 到 `engine/writeups/`（`题型: ai-sec/prompt-injection` 或中文别名）。
4. **落库**：逐张 `learn-writeup`；一批完 `rebuild-knowledge writeups`。
5. **验证召回**：`ctfpilot.py recall --domain ai-sec --query "提示注入"`；面板知识库下拉自动出现「AI 安全」分组。
6. **回归**：`eval-retrieval` + `eval-suite`；全绿即交付。

回滚：删 taxonomy.json 条目 + `rebuild-knowledge`（卡仍留存 learned/，主题型不再路由）。

## 7. 校验与门禁（防 AI 改坏）

- `taxonomy audit`：坏正则 / 题型 id 重复 / 账本孤儿 category（学了未注册题型会报）三查，退出码非零即有问题；`/ctf-doctor` 的 taxonomy 段同源。
- `eval-retrieval`：召回质量对基线的回归门（同队列 top1/top3 容忍 5pp）；每次运行落盘 `eval-latest.json`，含队列指纹与 per-item 证据。旧基线无指纹时只作带 LEGACY 警告的数值比较，已知 evaluable 数不同仍直接 INCOMPARABLE/FAIL。
- `verify-commands`（插件测试）内含**零代码扩展门**：临时副本草拟 test 领域 + 一张 writeup → learn → recall 全链路，证明「只改数据文件真的能扩展」——AI 把扩展流程做坏（漏登记 patterns / 孤儿 category）测试会红。

> AI生成
