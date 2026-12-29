# 存储合约（STORES）

> 四层模型：账本 / 工件 / 投影 / 答案。谁写什么、怎么重建、怎么验证，都在这里。
> 改存储结构前必读；违反写入权威 = 破坏数据面。

## 一、四层

| 层 | 内容 | 物理位置 | 写入权威 | 可重建 |
|---|---|---|---|---|
| **账本 Ledger** | challenges（题名/分类/目录/状态）、attempts（每次解题事件）、ctf2_sessions | `memory/ledger.db` | 只追加：引擎解题、人工裁决 | 否（事件源） |
| **工件 Artifacts** | writeups（题解原文）、证据、附件 | `writeups/`（题解）+ 题目附件（ctf-feed 池，账本记 provenance） | learn-writeup / 人工归档 | 否（内容真身） |
| **投影 Projections** | cases.jsonl（writeup 派生卡）、lessons（技术卡） | `skills/knowledge/cases.jsonl` + `memory/knowledge.db` | **只能重建**：`rebuild-knowledge` 从工件+账本生成 | 是（幂等） |
| **答案 Answers** | flag 原值 | `memory/ledger.db` 的 `answers` 表 | 引擎解出 / 平台确认 / 人工裁决 | 否（敏感面） |

## 二、写入权威（硬规则）

- 账本：引擎 `log_attempt` / `new_challenge` / `finish_challenge` 追加；裁决走 `adjudicate*`（保留原值审计块）；
- 工件：`learn-writeup` 写 writeup 文件；**投影层禁止手改**（cases.jsonl / lessons 只能由 rebuild 生成）；
- 投影：`rebuild-knowledge` 唯一写方；重建 = 读 writeups + 账本 solved，产出 cases + lessons（幂等：两次重建 diff 为空）；
- 答案：写入门 = 引擎解出（solved=1 时落 answers）、平台 verify、人工确认；**读边界一律 `redact_flags`**（见 RECALL.md）。

## 三、派生链与读路径（重做 / 精炼都走这里）

```
工件 writeups ──rebuild-knowledge──▶ cases.jsonl + lessons（投影）
账本 challenges/attempts ──▶ 名册 / 失败画像 / 裁决审计
账本 answers ──▶ 平台 verify 物理复核（消融/演进）
```

| 流程 | 读账本 | 读工件 | 读投影 | 写 |
|---|---|---|---|---|
| 解题 recall/solve | — | — | lessons（打码） | attempts、answers |
| 题库重做 redrill | 名册+分组 | 干净副本 | fold 过滤召回 | redrill 记录 |
| 未解题档案 drill | 未解名册 | 原题目录 | recall | writeup、drill report |
| 知识精炼 refine | 已解名册 | writeup 材料 | — | staging 候选 |
| 消融 ablate | 冻结题集 | 干净副本 | 变体库 KB | 变体轨迹库 |
| 知识效用 eval | — | writeup（评测集） | — | 报告 |

## 四、验证（改存储后必跑）

1. 迁移计数守恒：ledger/knowledge 行数 == 迁移前（脚本断言）；
2. 重建幂等：`rebuild-knowledge` 两次，第二次输出 `cohort MATCH`（eval-latest fingerprint 不变）；
3. 召回红线：`recall` 输出无真实 flag 值（RECALL.md 验证命令）；
4. selftest 全绿（账本/投影接口由 `memory/trajstore.py` 门面兼容旧调用面）。