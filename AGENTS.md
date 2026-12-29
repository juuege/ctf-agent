# AGENTS.md

## 项目

dsh-ctfpilot：CTF 自动解题智能体（DSH 插件）。Python 引擎 + JS Host 桥。
产品核心价值 = LLM 推理解难题。fast path 是 LLM 的探测工具，不是替代品。

## 环境工作流（改错地方 = 白改）

| 环境 | 引擎位置 | 角色 |
|---|---|---|
| 开发 | workspace `engine/`（`cordis.patch.yml` engineDir 留空自动探测，或 `CTFPILOT_HOME` 指向） | 改代码 + 本地 SQLite 账本 |
| 生产 | 插件随包 `engine/`（自动探测） | GitHub 上传，新机器零配置 |

工作流：改 workspace → 测试 → 同步随包 engine → 上传 GitHub。
**不写机器绝对路径**：engineDir 留空；换机器/换目录靠自动探测，不靠改 profile。

## 关键约束

- DSH 单会话单 agent：不能创建新会话、不能并行多 agent
- DSH 命令 `input.hint` 必须非空（空 = 启动 crash）
- LLM 推理解难题是核心价值，不能替换成确定性探测
- 现有解题流程（ctf2-solve-start 等）不可破坏

## 文档（均随仓库分发在 `ctfpilot/dsh-plugin/docs/`）

- 产品定位：`docs/PRODUCT.md`
- Agent 控制面：`docs/AGENT-CONTROL.md`
- 知识库运维：`docs/KNOWLEDGE-OPS.md`
- 架构梳理研究：`docs/RESEARCH-architecture-learning.md`
- 知识召回逻辑与红线：`docs/RECALL.md`
- 存储合约（四层模型）：`docs/STORES.md`