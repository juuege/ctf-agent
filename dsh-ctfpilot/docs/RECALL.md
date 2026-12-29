# 知识召回（recall）——逻辑与红线

> 本文回答：召回到底按什么逻辑召回、会召回什么、为什么不会召回 flag 答案。
> （docs/KNOWLEDGE-OPS.md 管 learn/rebuild 的运维；本文只管召回面。）

## 一、召回什么（数据面）

| 数据源 | 内容 | 是否含 flag |
|---|---|---|
| `lessons`（knowledge.db） | 技术卡：technique / when_to_use / snippet / tags / hit_count | snippet 可能含 writeup 原文 → **召回时打码** |
| `cases.jsonl` | writeup 派生案例卡：signals / chain / pitfalls / transferable / variants / failure / gain / limits / carrier / attempts | 任何字段都可能带 flag → **召回时打码** |
| `attempts` | 失败画像（recall_negative 用） | detail 可能含候选 → **召回时打码** |

**召回边界 = 打码边界**：`knowledge.redact_flags()` 在所有召回出口把
`flag{...}` / `ctf{...}` / `DASCTF{...}` / `ctfshow{...}` 的值替换为
`flag{[REDACTED]}`（保留题型形状提示，答案不离开召回面）。

## 二、召回逻辑（打分面）

### lessons 召回（`recall_lessons` / `recall_lessons_multi` / `_recall_impl`）
1. 过滤：`category IN (...)` 且（snippet 或 tags 非空）——裸 auto 解题记录（"worked on …" 无 snippet）不进召回；
2. 打分：有 query tokens 时 = `|query_tokens ∩ tokenize(when_to_use + snippet + tags)|`（信号词重叠），无 query 时按时间倒序；
3. 去重：同一 technique 只取最新一条；
4. 取 top_k（默认 3），并 `hit_count+1`（取用即计数，固化环据此触发）。

### cases 召回（`knowledge.rank_cases`，rebuild 后入库）
1. 打分 = `信号词重叠 + 分类加成(3.0)`，并列按创建时间倒序；
2. 返回 top_k 张卡，**字段级打码**。

### 增强召回（`--negative` / `--cross-domain` / `--progressive-round`）
- **负向召回** `recall_negative`：同分类下 attempts 失败（success=0 且有 error_class）的技术卡，防重复踩死路；
- **跨域召回** `recall_cross_domain`：主域为空时按 fallback_map（web↔forensics↔reverse、crypto→reverse…）从相关分类取卡；
- **渐进召回** `recall_progressive`：round 1 按时间倒序给宽提示；round 2+ 按 query tokens 收窄（Host 在 ctf2-solve-start 注入 Round 1 召回文本）。

## 三、召回红线（为什么不会召回 flag 答案）

- 召回文本只进**解题上下文**（agent 提示词），不落账本、不提交平台；
- 所有出口统一 `redact_flags`：即使 writeup 原文里写了 `flag{...}`，召回面只见 `flag{[REDACTED]}`；
- flag 的**唯一权威来源**是本轮真实工具输出（引擎探测 / 平台 verify），不是历史卡；
- 平台确认正解走 `propose_submit`，本地确认走「已解出」按钮——都不依赖召回内容。

## 四、验证

```bash
python ctfpilot.py recall --category misc --query "工控 流量"
# 输出里不应出现任何真实 flag 值（形如 flag{[REDACTED]}）
python ctfpilot.py recall --category misc --negative --cross-domain --progressive-round 2
```