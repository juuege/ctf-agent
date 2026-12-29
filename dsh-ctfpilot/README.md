# dsh-ctfpilot

CTF 自动解题智能体，部署在 DSH（DeepSeek Harness）桌面端。

用户点"开始解题"→ 系统自动拉题、读题、起环境、解题、提交 flag、记录战绩。

**产品核心价值 = LLM 推理解难题。** fast path 是 LLM 的探测工具——LLM 先识别题型，再用 fast path 预写脚本快速探测漏洞方向，探测出方向后 LLM 再推理利用。

详细产品定位见 [docs/PRODUCT.md](docs/PRODUCT.md)。

---

## 项目目录

```
dsh-ctfpilot/
├── lib/
│   ├── index.js          Host 侧桥（DSH 插件注册、slash 命令、会话编排、解题守卫）
│   └── solve-context.js  可恢复观察外置与流式解题观察
├── engine/               Python 引擎（纯标准库，离线运行）
│   ├── ctfpilot.py       CLI 主入口（God Node，23 出边）
│   ├── core/
│   │   ├── ctf2api.py    CTF2 开放平台 REST 客户端
│   │   ├── router.py     triage 分类
│   │   ├── flagcheck.py  FlagChecker 校验
│   │   ├── sandbox.py    沙箱执行
│   │   └── llm.py        LLM 路由
│   ├── fastpath/
│   │   ├── detectors.py  离线探测器（base64/XOR/PNG/RSA 等）
│   │   └── web_oracle.py Web 响应预言机（3 轮收敛）
│   ├── deep/
│   │   └── loop.py       深通道假设循环
│   ├── memory/
│   │   └── trajstore.py   SQLite 轨迹库（God Node，5 被依赖）
│   ├── knowledge.py      案例索引与召回打分
│   ├── learn/            writeup 解析入库
│   ├── refinery.py       目录检索与未解题成果档案
│   ├── ablation.py       消融测试与精炼
│   ├── rsi.py            递归自演化
│   ├── redrill.py        闭卷红队演练
│   └── taxonomy.json     题型体系（数据驱动）
├── client.js             浏览器面板（6 标签页）
├── cordis.patch.yml     DSH 插件挂载声明（人格块由 scripts/gen-cordis.mjs 从 prompts/ 再生）
├── package.json         插件清单
├── prompts/             全部 agent 提示词（解耦后的唯一真源）
│   ├── personas/        人格：ctf-quick / ctf-deep / redrill / refine-gen / refine-eval / evolve-gen
│   ├── solve/           解题注入：route 指令 ×6 + strategy
│   ├── drill/           未解题成果档案请求
│   ├── redrill/         闭卷演练请求
│   ├── refine/          题库精炼：gen / ablate / eval
│   ├── evolve/          万物演进：gen / bench / eval
│   └── tools/           工具安装请求
├── scripts/
│   └── gen-cordis.mjs   从 prompts/personas/ 再生 cordis.patch.yml 人格块
├── workflows/           解题工作流脚本（ctf-solve-pipeline）
├── tests/               面板回归测试（run_tests.cjs）
└── docs/
    ├── PRODUCT.md              产品定位文档（改代码前必读）
    ├── AGENT-CONTROL.md        Agent 控制面维护说明
    ├── KNOWLEDGE-OPS.md        知识库运维手册
    ├── DETAIL.zh.md            版本变更明细（0.6.0→0.7.0）
    └── RESEARCH-architecture-learning.md  架构梳理研究
    ├── RECALL.md                 知识召回逻辑与 flag 打码红线
    └── STORES.md               存储合约（四层模型）
```

---

## 导出（用户交付面）

- **面板导出 CSV**：知识库界面「导出 CSV」——当前筛选结果导出为 Excel 可直接打开的 CSV（UTF-8 BOM）；
- **看板导出 HTML**：`python ctfpilot.py dashboard --out CTFPilot-看板.html`——交互式 HTML 看板（战绩 / 经验卡 / 探测器），浏览器直接打开；
- **数据 JSON**：`catalog` / `lesson-detail` / `learning-status` 输出 JSON，脚本可二次导出；
- **题解**：writeup 为 Markdown 文件，`learn-writeup` 解析入库。

---

## 提示词解耦（prompts/）

所有 agent 面向的协议文本都在 `prompts/<用途>/<名称>-v<N>.md`（`{{占位符}}` 由代码渲染）：

- **改人格**：编辑 `prompts/personas/<name>-v1.md` → 跑 `node scripts/gen-cordis.mjs` 再生 `cordis.patch.yml`（DSH 人格块是声明式挂载，yml 为生成物）→ 重启 DSH；
- **改协议**：编辑对应 `.md` → 重启 DSH（lib 运行时读文件，无需构建）；
- **变体实验**：文件名带版本号（`-v2.md`），改 `lib/index.js` 里的 renderPrompt 路径即可 A/B。

---

## 快速开始

### 安装

```bash
dsh plugin --profile desktop add "file:<插件目录>"
# 完全退出并重启 DSH（node 不热重载磁盘模块）
```

引擎随包分发（`engine/`，纯 Python 标准库，零第三方依赖）。唯一环境要求：Python 3.10+（四层候选自动探测，含随包 vendored 兜底）。

### 使用

1. DSH 桌面端主面板 → "开始解题"标签 → 选题型/模式 → 填题名/网址/题面 → 点开始
2. 系统自动切预设、注入题面、agent 解题
3. 解出 flag → propose_submit 自动提交验证 → record-win 原子落账
4. 看板查看战绩

### 自检

```
/ctf-doctor --json
```

---

## 核心功能

| 功能 | 说明 |
|---|---|
| **自动解题** | LLM 用 fast path 快速探测漏洞方向，再推理利用 |
| **CTF2 平台直连** | auto-bootstrap 一次调用拉题+起环境+读题 |
| **Web 探测收敛** | web-oracle 3 轮收敛替代 35 次盲试 |
| **经验召回** | 渐进召回 + 负向召回 + 跨域召回 |
| **知识精炼** | writeup → 精炼 → 知识库，召回更精准 |
| **RSI 自演化** | 解题数据 → 改进探测器/技能卡/prompt |
| **消融测试** | 候选 vs 现役同环境跑，物理指标判优 |
| **闭卷演练** | k-fold 记忆隔离，防抄题解 |

---

## 架构概览

双栈架构：Python 引擎（确定性解题）+ JS Host 桥（DSH 会话编排）。

```
用户点"开始解题"
  → Host 切预设 + 注入题面到当前会话
  → agent 调 ctf2 工具 → spawn python ctfpilot.py
  → 引擎解题（fast path + deep path 并行竞速）
  → flag 上报 → 平台验证 → 账本落库 → 看板刷新
```

**架构约束**：DSH 单会话单 agent，插件不能创建新会话、不能并行多 agent。

详见 [docs/PRODUCT.md](docs/PRODUCT.md) 和 [docs/AGENT-CONTROL.md](docs/AGENT-CONTROL.md)。

---

## 环境工作流（路径自动探测，换机器零配置）

引擎目录解析顺序（`lib/index.js::resolveEngine`）：

1. `cordis.patch.yml` 的 `engineDir`（留空 = 走自动探测；相对路径按插件目录解析，绝对路径仅本机调试用）
2. 环境变量 `CTFPILOT_HOME`
3. 插件随包 `engine/`（GitHub/npm 安装后的默认位置，随包携带代码 + 知识库数据）
4. 仓库布局 `ctfpilot/`（克隆 ctf-agent 仓库时，engine 根即仓库根）

| 环境 | 引擎位置 | 数据 |
|---|---|---|
| 开发 | workspace `engine/`（cordis.patch.yml engineDir 指向，或 `CTFPILOT_HOME`） | 本地 SQLite 账本 + writeups |
| 生产 | 插件随包 `engine/`（自动探测） | 同一份账本的镜像；新机器从空账本起步 |

工作流：改 workspace → 测试 → 同步随包 `engine/` → 上传 GitHub。
账本/经验库是机器本地的（`*.sqlite` 不进 git），每台机器各自积累；
`dsh plugin add` / npm 安装后无需任何路径配置。

---

## 版本记录

### 0.8.0 基础设施优化（2026-12-24）

- **平台会话句柄**：session handle 存 SQLite，重启不丢
- **auto-bootstrap**：一次调用拉题+起环境+读题，替代 15 次摸索
- **web-oracle**：响应预言机，3 轮收敛替代 35 次盲试
- **增强召回**：负向召回（避免死路）、跨域召回（web→forensics）、渐进召回（两轮收敛）

### 0.7.0 实战台账与知识复盘闭环（2026-12-18）

- 解题与学习时间解耦，已解出后异步复盘
- 四态验收（台账/writeup/lesson/cases）而非口头完成
- 待补战绩队列（write-ahead），引擎恢复后自动补记账

### 0.6.0 可恢复上下文外置（2026-12-18）

- 长输出外置到 observations/，模型只收有界投影
- exec-capture 源头流式捕获，64MiB 上限
- compaction 与续攻共用证据清单

### 0.5.0 题库精炼与消融环境（2026-12-17）

- 三个产物入口：知识精炼、知识效用报告、未解题成果档案
- 全库选题（catalog），服务端 SQLite 检索
- 通用消融 P0：影子库零污染，物理复核 flag

### 0.4.11 消融测试地基（2026-12-01）

- 六预设（quick/deep/redrill/gen/evaluate/create）
- 消融台账 SQLite 四表，判优公理（准确率一票否决→快优先→评价破平）
- 题库精炼三分流（正式卡/备选库/删除）

### 0.4.0 工作台信息架构（2026-11-26）

- 六标签页：开始解题/正在解题/工具管理/知识库/题库精炼/系统演进
- /ctf-doctor 体检，三层日志，错误双通道显形
