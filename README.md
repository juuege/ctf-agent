# ctf-agent

CTF agent projects: CTFPilot dual-channel solving engine, shipped as the DSH plugin `dsh-ctfpilot`.

## Structure

```text
ctf-agent/
├── README.md
├── AGENTS.md                     agent 工作约定（环境工作流 / 关键约束）
└── ctfpilot/
    ├── README.md                 CTFPilot 使用说明（旧版 CLI 入口）
    ├── CTFPilot-v0.1/           旧版独立项目根（arena / lab / skill / references；插件版在其上演进）
    ├── writeups/                 题解复盘（2026-11）
    ├── 一键打包CTFPilot.bat       打包脚本
    ├── CTFPilot-技能看板.html     静态技能看板
    └── dsh-plugin/               DSH 插件（当前交付形态）
        ├── lib/                  Host 桥（命令注册、解题守卫、会话编排）
        ├── client.js             浏览器面板（6 标签页）
        ├── engine/               Python 引擎（纯标准库，随包分发）
        ├── docs/                 产品/控制面/运维/明细文档
        ├── workflows/            解题工作流脚本
        └── tests/                面板回归测试
```

## Projects

### CTFPilot（DSH 插件 dsh-ctfpilot）

本机离线运行的双通道 CTF 解题智能体：快通道用确定性检测器秒解编码链、古典密码、XOR 与压缩解包；模型探索通道基于历史经验与参考资料补位信号、取证与逆向题。部署在 DSH（DeepSeek Harness）桌面端：用户点"开始解题"→ 自动拉题、读题、起环境、解题、提交 flag、记录战绩。

- 插件入口：`ctfpilot/dsh-plugin/`（README、package.json、cordis.patch.yml）
- 使用说明：[`ctfpilot/README.md`](ctfpilot/README.md) → [`ctfpilot/dsh-plugin/README.md`](ctfpilot/dsh-plugin/README.md)
- 引擎：`ctfpilot/dsh-plugin/engine/`（`ctfpilot.py` CLI，23 个子命令）

## 文档

全部随仓库分发（`ctfpilot/dsh-plugin/docs/`）：

| 文档 | 内容 |
|---|---|
| `PRODUCT.md` | 产品定位：任何 agent 改代码前的必读锚点 |
| `AGENT-CONTROL.md` | Agent 控制面：预算/守卫/消融协议维护说明 |
| `KNOWLEDGE-OPS.md` | 知识库运维：learn/rebuild/eval 手册 |
| `DETAIL.zh.md` | 版本变更明细（0.6.0→0.7.0） |
| `RESEARCH-architecture-learning.md` | 架构梳理研究（LLM Wiki / vibe learning 方法论）
| RECALL.md | 知识召回逻辑与 flag 打码红线 | |

## 导出（用户交付面）

- **面板导出**：知识库界面「导出 CSV」——当前筛选结果导出为 Excel 可直接打开的 CSV（UTF-8 BOM）；
- **看板导出**：`python ctfpilot.py dashboard --out CTFPilot-看板.html`——交互式 HTML 看板（战绩/经验卡/探测器），浏览器直接打开；
- **数据导出**：`catalog` / `lesson-detail` / `learning-status` 输出 JSON，脚本可自由二次导出；
- **题解导出**：writeup 为 Markdown 文件，`learn-writeup` 解析入库。

## Usage

```bash
git clone https://github.com/juuege/ctf-agent.git
```

Sensitive data (tokens, sqlite ledgers) stays out of version control; each machine keeps its own local ledger.