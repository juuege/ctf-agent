# 让 AI 掌握项目架构：从"氛围学习"到代码知识图谱

> 面向珏哥的架构梳理研究报告。先把你要的词搞清楚，再教你这个领域的专业名词，最后告诉你顶级专家是怎么做的。

---

## 一句话结论

你印象里的 "vibe learning"，对应的不是 vibe coding（用大白话让 AI 写代码），而是 **Karpathy 在 2026 年 4 月提出的 LLM Wiki 方式**：让大模型当"知识编译器"，把一整个现成代码库持续编译、维护成一张**结构化、相互链接、可查询的知识网络**——AI 据此掌握整体架构，人类打开一个 HTML 就能观察业务流程。工程上最成熟的实现是 **Graphify**，学术源头是**程序理解 + 软件架构恢复 + GraphRAG**。

---

## 一、先纠正一个概念：vibe learning ≠ vibe coding

这两个词都被 Karpathy 带火，但方向相反，搞混了会走弯路。

| | **Vibe Coding（氛围编程）** | **Vibe Learning（氛围学习，你记的词）** |
|---|---|---|
| 一句话 | 用大白话让 AI **写出**新代码 | 用大白话让 AI **读懂**已有代码库 |
| 对象 | 从无到有，生成代码 | 从有到透，理解存量项目 |
| 输入 | 你的意图描述 | 一整个现成代码仓库 |
| 产物 | 能跑的程序 | 一张 AI 能查、人能看的"架构地图" |
| 典型代表 | Cursor、Claude Code 写代码 | Graphify、Karpathy LLM Wiki、Aider repo map |

Karpathy 在 2026 年 4 月发的那条推文（标题三个词 "LLM Knowledge Bases"，浏览量超 1500 万）主张的是后者：**别再每次提问都用 RAG 从原始文件里检索片段，让 LLM 把文件编译成一个结构化、相互链接的知识维基，然后在这个维基上查询对话。** 这套东西就叫 LLM Wiki，也就是你说的 vibe learning 的学术名字。

大白话：vibe coding 是"你说话，AI 写代码"；vibe learning 是"你说话，AI 把整个项目嚼碎成一张知识网，以后问它任何架构问题，它查网回答，而不是重新读一遍所有文件"。

---

## 二、这个领域到底在解决什么问题

### 2.1 痛点：AI 看不懂大仓库

让 GPT-4 这类模型"写个斐波那契"很容易，因为任务自包含。但真实代码不是纯净的——一个类 `Foo` 里改个日志调用，你得同时看懂 `BarLog` 子系统怎么被调用。一旦跨文件、跨模块，AI 就陷入"上下文困境"：整个仓库塞不进上下文窗口，整文件发送又浪费 token。

### 2.2 解法：把代码"提炼"成一张地图

Aider（终端 AI 结对编程工具）首创的 **repo map（仓库图谱）** 思路是：每次请求时，向模型发一份**简洁的整仓库地图**——列出所有文件、每个文件定义的符号（类/函数/变量）、可调用对象的签名。函数体、类实现被刻意省略。大白话：给 AI 一张"目录+菜单"，而不是把整本菜谱塞给它。

后来演进到 **tree-sitter**（一种把源代码解析成抽象语法树的工具）抽取符号，用**图排序算法**（把每个源文件当节点、依赖关系当边，挑出"全仓库最重要的符号"）按 token 预算裁剪地图。

### 2.3 进一步：从"地图"到"知识图谱"

repo map 只是层级树，看得到符号和签名，但看不到**跨文件的语义关系**（比如"这个类和那个设计模式有关"）。**代码知识图谱（Code Knowledge Graph，CKG）** 在此之上建图：节点是符号/模块，边是调用、导入、语义相似、设计意图。AI 查这张图回答架构问题，token 消耗从"读全部文件"降到"读子图"——Graphify 实测能省 71 倍。

---

## 三、专业名词表（每个都配大白话）

这是你最需要的部分。读完这张表，你就能看懂这个领域的论文和项目 README。

### 程序理解与架构恢复

- **程序理解（Program Comprehension）**：研究人和工具怎么读懂代码的学科。大白话：搞清楚"这坨代码到底在干嘛"。
- **软件架构恢复（Architecture Recovery）**：从现成代码逆向推导出它的架构（有哪些子系统、组件、它们怎么分层）。大白话：给没有文档的老项目"考古"，把架构挖出来。
- **自上而下策略（Top-down）**：从架构意图出发，逐步细化到代码。大白话：先看蓝图再拼积木。
- **自下而上策略（Bottom-up）**：从代码细节出发，逐步抽象出架构。大白话：先摸积木再画蓝图。
- **交互式策略（Interactive）**：上面两种交替进行。大白话：蓝图和积木来回对照。

### 代码结构与分析

- **AST（Abstract Syntax Tree，抽象语法树）**：把源代码解析成的树状结构，每个节点是语法元素（函数、类、语句）。大白话：代码的"骨架 X 光片"。tree-sitter 就是造这张片的工具。
- **tree-sitter**：一个把源码解析成 AST 的解析器框架，支持几十种语言，速度快、可增量。大白话：万能代码骨架扫描仪。
- **符号（Symbol）**：代码里有名字的实体——函数、类、变量、方法。大白话：代码里的"名词"。
- **调用图（Call Graph）**：记录"谁调用了谁"的图。大白话：函数之间的"谁找谁"关系网。
- **依赖图（Dependency Graph）**：记录模块/文件之间依赖关系的图。大白话：文件之间的"谁靠谁"关系网。
- **耦合（Coupling）**：模块之间互相依赖的程度。耦合越高，改一处崩一片。大白话：模块"黏"得有多紧。
- **内聚（Cohesion）**：一个模块内部功能有多相关。内聚越高，模块越专注。大白话：一个模块"专一"程度。

### 知识图谱与检索

- **知识图谱（Knowledge Graph，KG）**：用"节点+边"表示实体及其关系的结构化网络。大白话：一张"谁和谁是什么关系"的网。
- **代码知识图谱（CKG）**：把代码的符号、调用、依赖、语义关系建成图。大白话：专门给代码画的"关系网"。
- **GraphRAG（Graph Retrieval-Augmented Generation，图检索增强生成）**：微软 2024 年提出的方法，先用 LLM 把文本建成知识图谱，再做社区摘要，查询时从图检索而不是从向量库检索。大白话：检索前先把资料"织成网"，问的时候顺着网找，而不是大海捞针。
- **社区发现（Community Detection）**：把图里联系紧密的节点自动聚成一类（"社区"）。大白话：把"经常来往的一伙人"自动分堆。Graphify 用 **Leiden 算法**（一种基于边密度的聚类算法）做这个，不需要向量数据库。
- **God Node（枢纽节点）**：图中连接度最高的核心概念，其他节点都要经过它。大白话：整个项目的"心脏"，牵一发动全身。
- **置信度（Confidence）**：一条关系边有多可信。Graphify 标三类：`EXTRACTED`（源码里直接找到，1.0）、`INFERRED`（推断的，0-1）、`AMBIGUOUS`（不确定，待人工审）。大白话：这条"关系"是查实了、猜的、还是拿不准。
- **RAG（Retrieval-Augmented Generation，检索增强生成）**：让 LLM 回答前先从外部资料里检索相关片段，再生成答案。大白话：开卷考试，先翻书再答题。
- **向量检索（Vector Retrieval）**：把文本转成向量（数字坐标），按距离找相似的。大白话：把每段话变成"坐标点"，找离问题最近的几个点。

### AI 协作与上下文

- **上下文工程（Context Engineering）**：精心设计"给模型看什么"的工程。大白话：管理 AI 的"视野"，让它看到该看的、别看到噪声。
- **Token 预算（Token Budget）**：一次能喂给模型的 token 上限。大白话：AI 的"记忆容量"，超了就忘。
- **repo map（仓库图谱）**：Aider 式整仓库符号地图，省 token 的层级树。大白话：整个项目的"目录+菜单"。
- **知识编译器（Knowledge Compiler）**：Karpathy 给 LLM 的新角色——持续把原始材料编译成结构化维基。大白话：让 AI 当"图书管理员"，资料进来就编好目录、贴好标签、串好关系。
- **LLM Wiki**：Karpathy 2026.04 提出的范式，LLM 当知识编译器，维护一个可积累的结构化维基，取代"用完即弃"的 RAG。大白话：一个会自己长、自动互链的知识库。
- **数字孪生（Digital Twin）**：在数字空间复刻一个实体系统的镜像。Graphify 作者的长期愿景叫 Penpax，把代码、文档、邮件、会议记录全连成一张持续更新的图。大白话：给项目造一个"数字分身"。

### 架构表达与可视化

- **C4 模型**：一种分层的架构图表示法，从外到内四层：Context（系统上下文）、Container（容器/可部署单元）、Component（组件）、Code（代码）。大白话：从"整个系统长啥样"一层层放大到"某段代码"。
- **架构决策记录（ADR，Architecture Decision Record）**：记录"为什么这么设计"的决策文档。大白话：给每个设计选择留一张"为什么"的便签。
- **WHY 注释（ADR 注释）**：Graphify 专门从 `# WHY:` `# NOTE:` `# HACK:` 注释里抽取设计动机。大白话：代码里"作者当时这么写是有原因的"，把这些原因挖出来。

---

## 四、顶级专家与代表项目

### 4.1 Karpathy —— LLM Wiki 思想源头

2026 年 4 月发推主张：LLM 不该当"用完即弃的检索器"，该当"知识编译器"。把原始材料持续编译成结构化、相互链接的 Markdown 维基，在维基上查询对话。解决传统 RAG"知识不积累、每次重复发现"的痛点。传播最广的个人分享之一。

### 4.2 Aider —— repo map 工程范式

首创"随请求发送整仓库地图"。演进：universal ctags（早期，需手工装）→ tree-sitter（现行，pip 自动装）。核心实现 `repomap.py`，`--map-tokens` 控制预算（默认 1024），用图排序挑重要符号。验证过：GPT-4 仅凭地图元数据就能写出黑盒测试用例。

### 4.3 Graphify（safishamsi/graphify）—— 当前最完整的 CKG 工具

把任意文件夹（代码/文档/PDF/图片/音视频）压成可查询知识图谱。三步流水线：

1. **AST 提取（无 LLM）**：tree-sitter 解析代码，抽类/函数/导入/调用图/docstring。
2. **语义提取（调 LLM）**：对文档/图片/PDF 调 Claude，抽概念、关系、设计动机。
3. **图构建+聚类**：合并结果，用 Leiden 算法（基于边密度，无需向量库）聚类。

产出三件套：
- `graph.json`：持久化图谱本体（NetworkX JSON），节点带 source_file/source_location/community，边带 relation/confidence。
- `GRAPH_REPORT.md`：结构化报告，含 God Nodes、Surprising Connections（意外连接+为什么）、Suggested Questions、Design Rationale（从 `# WHY:` 注释挖设计动机）。
- `graph.html`：可交互图谱（vis.js），浏览器直接打开，点节点、搜索、按社区过滤。

查询三命令：`query`（语义查询，`--budget` 限 token、`--dfs` 走深度优先路径）、`path`（找两节点间路径）、`explain`（解释单节点上下文）。增量：`--update`（SHA256 缓存，只处理变更文件）、`--watch`（后台监控）、git hooks（每次 commit 自动重建）。还能 `--wiki` 导出 Markdown 维基、`--neo4j` 推图数据库、起 MCP Server 让 AI 原生访问。

诚实置信度是它的招牌：每条边标 EXTRACTED/INFERRED/AMBIGUOUS，你知道哪些是查实、哪些是推断、哪些待审。

### 4.4 微软 GraphRAG —— 学术源头

2024 年 4 月论文《From Local to Global: A GraphRAG Approach to Query-Focused Summarization》。索引阶段用 LLM 把文本建成知识图谱 + 社区摘要，查询阶段从图检索。解决了传统 RAG 在"全局性问题"（比如"这个数据集整体讲了什么"）上的不足。北大浙大蚂蚁后来出了综述《Graph Retrieval-Augmented Generation: A Survey》。

### 4.5 其他值得知道的项目

- **codebase-memory-mcp**：代码知识图谱 MCP 服务器，毫秒级索引整仓库，17 个 MCP 工具（语义搜索/调用链追踪/架构分析）。
- **CodeGraph / code-review-graph（CRG）/ Symgraph MCP**：同类代码知识图谱工具，面向 AI 探索、符号搜索、关系追踪、耦合分析。
- **obsidian-llm-wiki / obsidian-kb-creator**：基于 Karpathy LLM Wiki 理念，把散乱收藏编译成 Obsidian 结构化知识库。

---

## 五、关键论文清单

| 论文/来源 | 讲什么 | 为什么重要 |
|---|---|---|
| Karpathy, "LLM Knowledge Bases" (2026.04, X 推文) | LLM 当知识编译器，维护可积累维基 | vibe learning 的思想源头 |
| Edge et al., "From Local to Global: A GraphRAG Approach to Query-Focused Summarization" (微软, 2024.04) | GraphRAG：图索引+社区摘要+图检索 | 代码知识图谱的学术范式 |
| 北大/浙大/蚂蚁, "Graph Retrieval-Augmented Generation: A Survey" (2025) | GraphRAG 三阶段综述 | 摸清 GraphRAG 全貌 |
| Guo, Liao, Pamula, "Static Analysis Based Software Architecture Recovery" (2006, LNCS) | 静态分析恢复架构 | 架构恢复的奠基工作 |
| Aider, "Building a better repository map with tree-sitter" (技术文章) | repo map 从 ctags 到 tree-sitter | 工程范式演进 |
| Safi Shamsi, Graphify (GitHub safishamsi/graphify) | AST+LLM+Leiden 的 CKG 流水线 | 当前最完整可落地的 CKG 工具 |

---

## 六、方法论：agent 怎么梳理现成项目

把上面的东西串成一条可操作的流水线，这也是给你的提示词要编排的内容：

```mermaid
graph TD
    A[现成项目仓库] --> B[第一遍: 静态骨架扫描]
    B --> B1[tree-sitter 抽 AST<br/>符号/导入/调用图]
    B --> B2[文件结构树<br/>目录即模块边界]
    B1 --> C[第二遍: 语义理解]
    B2 --> C
    C --> C1[LLM 读 docstring/注释<br/>抽设计意图 WHY]
    C --> C2[LLM 读文档/配置<br/>抽业务概念]
    C1 --> D[第三遍: 建图与聚类]
    C2 --> D
    D --> D1[节点=符号/模块/业务概念]
    D --> D2[边=调用/导入/语义相似<br/>带置信度]
    D --> D3[Leiden 聚类成社区<br/>识别 God Node]
    D1 --> E[落盘四件套]
    D2 --> E
    D3 --> E
    E --> E1[architecture.json<br/>AI 可查的图]
    E --> E2[ARCHITECTURE_REPORT.md<br/>God Node/意外连接/建议问题]
    E --> E3[architecture.html<br/>人类可观察交互图]
    E --> E4[wiki/ 目录<br/>LLM Wiki 可积累]
    E1 --> F[对齐需求]
    E2 --> F
    E3 --> F
    F --> G[人类在 HTML 观察<br/>AI 在 json/wiki 掌握]
```

大白话：三遍走——先扫骨架（代码长啥样），再懂语义（代码想干嘛），后建图聚类（谁和谁一伙）。最后落盘四样：给 AI 查的图、给人看的报告、给人看的 HTML、给 AI 积累用的 wiki。这就是"森林/树/图结构落盘让 AI 掌握整体架构"的落地形态。

---

## 七、给你的提示词设计思路

提示词要让 agent 干四件事，对应你的四个诉求：

1. **人类观察（HTML）**：产出一个交互式 `architecture.html`，树+图+业务流程卡片，人打开就能看。
2. **AI 掌握（图/树落盘）**：产出 `architecture.json`（知识图谱）+ `ARCHITECTURE_REPORT.md`（结构化报告），AI 后续可查。
3. **对齐需求**：产出 `wiki/`（LLM Wiki），把架构决策、业务概念、模块职责写成互链 Markdown，作为需求对齐的共享语言。
4. **可派遣 agent/swarm**：提示词本身要可复制、可拆成多 agent 并行（一个扫骨架、一个懂语义、一个建图、一个写报告）。

具体的提示词在下一个文件里。
