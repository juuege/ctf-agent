# dsh-ctfpilot

[CTFPilot](../README.md) 双通道 CTF 解题引擎的 DSH（deepseek-harness）插件：把引擎的确定性快通道、经验召回与题解学习暴露为一个模型可见的 `ctfpilot` 工具。

引擎纯 Python 标准库、本机离线运行（详见 [CTFPilot README](../README.md)）。插件零运行时依赖（仅 `@deepseek-ai/schemastery`），通过子进程桥接引擎 CLI。

## 安装与部署（2026-11-26 交付级整改）

从 GitHub / npm 安装即开箱可用，**不需要另外 clone CTFPilot 引擎**：

- **引擎随包分发**：`engine/` 目录内含完整引擎（纯 Python 标准库，约 2.5MB，只含代码与基础知识库，不含任何个人账本/日志）。插件解析顺序：`config.engineDir`（可选）→ `CTFPILOT_HOME` → `<plugin>/engine` → 仓库/工作区 sibling 布局。
- **唯一环境要求：Python 3.10+，且通常零安装**。四层候选自动探测（2026-12-01）：`CTFPILOT_PYTHON` / `config.python` → PATH 上的 `python3`·`python3.12/3.11/3.10`·`python`（含拒绝 Microsoft Store 假别名桩）→ Windows `py -3` 启动器 → 官方安装器默认目录（`%LOCALAPPDATA%\Programs\Python\Python3.13~3.9`、`%ProgramFiles%\Python\…`，装了但没进 PATH/没重启 DSH 都能命中）→ 宿主自带 runtime（TeleAgent 桌面版 `~/.local/share/TeleAgent/runtimes/python`、DSH CLI `~/.dsh/dsh-runtimes/*/dependencies/python`，同机共存的用户零安装直接用）。探测失败时错误自带逐候选诊断报告与三条修复路；失败后 15 秒内自动重试，装好 Python 无需重启 DSH。
- **配置不再写死路径**：`cordis.patch.yml` 里 `engineDir` / `python` 默认空串。历史配置带作者机绝对路径也不会拦死面板——会告警一次并回落到自动探测。
- **运行时数据位置**：`<plugin>/engine/memory`（轨迹库）与 `<plugin>/engine/skills`（学习/考核资产）。升级插件前建议备份该目录。
- **自检**：面板「系统演进 → 工装体检」或 `/ctf-doctor --json`，`engine.dir` 字段直接给出最终解析到的引擎目录。

## Host 解题生命周期硬门禁（2026-12-11，当前工作树）

正常解题与消融运行分别由 Host 侧的 `solveRuns` / `ablationRuns` 管理，不以提示词自律代替执行约束：

- **正常解题**：只有 `/ctf-solve-start` 或 `/ctf-continue` 成功注入后才布防；普通会话和共享 `ctf-quick` 预设不会被误布防。默认每回合 64 次工具调用、1800 秒墙钟，连续 3 次相同工具调用与结果即判定重复停滞。超限后调用 `agent.cancel({kind:'hook'})` 硬停止，不写消融台账。
- **正常撤防**：自然 idle、`ctf-writeup`，或 `ctfpilot solve` 返回经物理 sidecar 校验的 `solved=true`。自然语言“已解出”和 `propose_submit` 都不是撤防证据。
- **消融运行**：保留调用预算、总墙钟、请求输出上限、report 身份校验与真实物理复核。预算耗尽或 report 重试超限同样真实取消；只有成功的 report 工具结果使用 `concludeTurn()`，被拒绝的结果不再伪装成正常回合结束。
- **可观测性**：`redrill-host.log` 分别记录 `solve-guard` 与 `ablation-guard`。重复指纹只以 SHA-256 摘要参与内存比较；门禁日志记录计数与原因，不保存摘要、flag、完整路径或工具输出。
- **验证边界**：合成红绿 A/B、命令桥、客户端、工作流与分发回归均在本机隔离环境执行；尚未据此宣称真实题库成功率提升或论文机制的 SOTA 效果。修改需完全重启 DSH 后才会进入真实 Host。

面向 AI 维护者的状态机、官方接口依据、参数范围和后续候选见 [docs/AGENT-CONTROL.md](docs/AGENT-CONTROL.md)。

## 0.7.0 已解出后的实战台账与知识复盘闭环（2026-12-18）

- **解题与学习时间解耦**：「已解出」仍只执行平台确认后的短路径：保存本地状态、幂等写入实战台账、在同会话排入 writeup 复盘回合。按钮请求不同步执行 learn 或全量 rebuild，用户可直接开下一题。
- **实战台账自动串联**：按钮现在复用 `/ctf-record-win`，带原题分类、通道和用户确认值；引擎对相同 `name+flag` 的已解记录返回 `ALREADY-RECORDED`，避免与旧确认卡或重复点击产生双账。引擎暂不可用时沿用 `.pending-wins.jsonl` 待补队列，不谎报已写 SQLite。
- **四态验收而非口头完成**：新增只读 `learning-status --name <题名> [--writeup <路径>]`，分别核验实战台账、物理 writeup、SQLite lessons（recall 面）和 cases.jsonl（deep CASE MEMORY 面）。仅四项齐全时返回 `next_action=ready`；输出不含 flag、writeup 正文或经验正文。
- **状态卡可见**：已解出后客户端通过 `/ctf-learning-status` 做最多 120 秒、3 秒间隔且防重入的只读轮询，显示台账与各复盘阶段；ready 后停止并作废知识看板缓存。读取失败和超时显式显示，不把“已注入”当成“已入库”。
- **修复真实接线错误**：普通 writeup 的 rebuild 目录从引擎根目录修正为 `<engine>/writeups`；drill writeup 也从工作区外的 `writeups-drill` 迁入共享知识源目录。learn 已自动 rebuild 时不重复全量重建，仅 pending 时补跑正确目录。
- **索引缺失可诊断**：只有文件、只有 SQLite lesson、cases 索引缺失、全部完成均可区分。重复 learn 的 duplicate early-return 不会把缺失索引伪报为已恢复；显式 rebuild 可恢复。
- **研究边界**：参考 Reflexion、ExpeL、Agent Workflow Memory、ACE、Voyager 的经验学习与验证门思想，但没有这些论文直接证明“自动 writeup 入库”提高 CTF solve rate。本版只落实异步化、证据链、幂等和可观测性，不做无验证通用规则自动晋升，也不宣称 SOTA。
- **回归**：新增真实隔离引擎 `verify-learning-loop` 覆盖四态、重复记账、recall、索引丢失与恢复；客户端覆盖自动记账、只读状态跟踪与不同步重建。完整结果见本次交付说明与 `docs/AGENT-CONTROL.md`。

## 0.6.3 修复开始解题时题目标题无法命名新会话（2026-12-18）

- **真实版本根因**：当前运行环境为 DSH `0.3.0-rc.4`。其 `sessions.create()` 只保证 Host 目录项，`binding()` 仅对已 retain 的 Client generation 提供保证；旧代码创建后直接读 binding，真实环境可返回 `undefined`，而旧测试桩无条件成功，形成假阳性。
- **官方生命周期修复**：改为 `sessions.using(sid, {source:'controllerOperation', connection:false}, ...)`，在引用存活期内调用 `session.rename(title)` 并自动释放；`connection:false` 不会仅为命名加载历史。旧版无 `using` 时保留直接 binding 的兼容路径。
- **即时标题投影**：当前 DSH 的 `session.rename` 会在成功后立即应用 title projection，并将会话标为用户显式命名，避免后续自动标题覆盖。
- **回归**：测试桩改为“未 retain 即无 binding”，新增 using/source/connection/release 及 retained 状态断言；verify-client 246/0。仅修改 client.js，重载插件 UI 或完全重启 DSH 后生效。

## 0.6.2 自定义 Flag 规则不再遮蔽默认可识别候选（2026-12-18）

- **会话实证**：`session-34887937-b60f-4863-8e3e-b7ed346c17c7` 的最终投影为 `flags=[]`，历史快照曾出现 `log:CTF2{…}`；根因是自定义规则存在时 `scanFlags` 完全关闭默认扫描，而不是 CTF2 前缀不受支持。
- **并集扫描**：自定义 prefix/wrap 作为额外精确 matcher，默认/强语义候选继续运行；所有结果保持原值、按大小写精确去重并按源位置排序。自定义 body/length 仍约束默认回退候选，例如 UUID 模式不会接受非 UUID 正文。
- **目标回归**：`log:CTF2{…}`、`og:CTF2{…}` 均恢复为 `CTF2{…}`；自定义 `log:{…}`、内嵌 CTF2 和普通 `flag{…}` 可并存。覆盖 assistant/message、tool/result、长输出外置、exec-capture 和 checkpoint 冷恢复。
- **旧缓存重放**：`ctfsolve.stateVersion` 升至 4，重载插件后旧会话按新规则重放，不再沿用 `flags=[]` 的旧折叠结果。所有候选仍只是未验证候选，不等于平台接受。
- **测试**：投影 30/0、上下文 23/0；其余命令桥、门禁、工作流与分发回归随本版复跑。

## 0.6.1 修复 overlay 配置缩进并加入真实 YAML 解析门禁（2026-12-18）

- **热修复**：0.6.0 的 `solveInlineChars` / `solvePreviewChars` / `solveMaxCaptureBytes` / `captureTimeoutSeconds` 四项少了 4 个空格，导致 DSH overlay `YAMLParseError`。源码与 desktop profile 的硬链接文件均已修正。
- **验证纠偏**：`verify-dist` 新增真实 `yaml` 解析，确认 0 errors / 0 warnings 且四项配置位于 `insert[0].config`；既有 `!!js` 以不透明自定义标签处理，只解析、不执行表达式。
- **替换关系**：0.6.0 安装包已作废，请使用 0.6.1。profile 当前加载文件已修复，但仍需完全重启 DSH 让 Host 重新读取配置与模块。

## 0.6.0 可恢复上下文外置与流式解题观察（2026-12-18）

针对“长编码/报文被直接交给模型脑测”的结构性问题，本版把**原始证据存储**与**模型可见工作集**分开，而不是仅增加一句“请总结”的提示词：

- **模型接收前硬投影**：显式 `/ctf-solve-start` / `/ctf-continue` 布防后，`tools/post-execute` 会拦截超过 `solveInlineChars`（默认 2048 字符）或含稠密编码的文本结果（包括 text+image 混合结果中的文本）。原文先保存到 `<engineDir>/memory/observations/`，模型只收到观察 ID、路径、SHA-256、字节/行数、完整性、头尾各 192 字符预览及机器扫描候选。普通未布防会话完全直通。
- **可恢复而非销毁**：工具结果保存的是“Host 实际收到的精确文本”和原始 content/invocation 附件；若上游 `pwsh` 已截断，会明确标为 `upstream-clipped`，不得冒充完整进程输出。外置失败时采用 fail-closed：模型只收到错误说明，不回灌长原文。
- **`ctfpilot exec-capture` 源头捕获**：对可预期的大输出，工具以非交互 `pwsh`（Windows）或 `bash` 启动独立命令，stdout/stderr 分文件流式落盘，命令原文单独保存，模型仍只收到有界投影。它不继承持久 shell 状态。默认总捕获上限 64MiB、120 秒；超限、超时、取消均终止本次拥有的进程并标记 `complete=false`，不伪称完整。POSIX 使用独立进程组并在硬停止时立即组级 SIGKILL，Windows 使用 `taskkill /T /F`；OS 级进程逃逸或强制终止调用失败不属于可保证范围。
- **长输入同样外置**：开始/续攻命令的原始输入在首次注入模型前检查；长文不再进入题面，只进入同一证据库并返回引用。该能力覆盖插件入口，不代表能回收此前已经发给模型的历史，也不拦截绕过插件直接粘贴到 DSH 的消息。
- **候选不被摘要吞掉**：Host 在完整接收文本/流式分块上确定性扫描候选，省略中段和跨写入边界的 flag 仍会以“未验证候选”返回；`AAAAflag{x}` 使用强语义前缀二次扫描，避免错把前导字符纳入候选。候选扫描不等于平台验证。
- **compaction 与续攻共用证据清单**：观察卡带 `PINNED RECOVERY RECORD` 和压缩保留指令；compaction 复用解题 persona 时必须保留 id/path/hash/bytes/completeness/candidates 及退出/停止状态。Host checkpoint 另存最近 12 个引用、累计数量和 JSONL 索引，`/ctf-continue` 会重新注入这些元数据，但不复制原文或候选值。
- **不宣称压缩必然提高成绩**：采用“可恢复外置优先、LLM 摘要可选”的路线；真实 solve rate 仍需同模型、同题库、同预算的 A/B。新增 `verify-solve-context.mjs` 覆盖长输出、长输入、候选恢复、跨块捕获、字节上限、续攻和故障隐藏。
- **生效与分发**：`lib/solve-context.js` 已纳入 npm 文件清单，运行观察目录被 `.gitignore` / `engine/.npmignore` 排除。存储使用 canonical root、目录/索引符号链接检查及 POSIX 0700/0600；Windows 继承现有用户配置目录 ACL，不把 POSIX mode 当作 Windows ACL 证明。桌面 profile 引用源码时仍须完全重启 DSH；已有会话中的原始长上下文无法由升级追溯撤回。

## 0.5.0 题库精炼统一产物交付与通用消融环境（2026-12-17，当前工作树）

- **三个产物入口**：`知识精炼`（可信知识卡）、`知识效用报告`（既有 k-fold 闭卷消融报告）、`未解题成果档案`（原题续攻后的解题记录、知识与 writeup）。删除独立练兵台账与手工记练界面；`arena` 底层仍保留给既有引擎内部流程调用。
- **全库选题**：新增 `catalog` 引擎命令和 `/ctf-challenge-catalog`，以 `metrics.LATEST_CTE` 为统一口径在 SQLite 服务端完成关键词、分类、状态、通道、精确题名、排序与分页。单选/多选、跨页选择、选择本页、选择全部筛选结果均不再依赖 dashboard 的最近 200 条；接口不返回 flag 或摘要正文。
- **统一档案**：`ArchiveShelf` 区分三类产物；redrill 每次 `save_state` 同步历史快照，旧 HTML 报告也可发现。drill 新增 `drill plan/report/finish/abort/status/list`，已解上报必须有真实摘要和已落盘 writeup，失败与原件缺失同样留痕。
- **不改变交叉功能目标**：只增加选题范围和历史投影；k-fold、盲副本、闭卷检索、verify/record 证据门、审计与报告状态机保持原实现，未改成双 Agent 对照。
- **通用消融 P0**：refine 建档时冻结一次知识快照，所有变体共享；每变体/轮次使用全新独立轨迹库，运行不再写生产 attempts；干净题目副本拒绝符号链接/联接点，并记录逐文件 SHA-256。`environment.json` 固定 Python、平台、预设、引擎文件与知识快照指纹，结算后仍保留。
- **证据而非单次爬山**：按 `round+item` 配对，报告正确率/耗时/token/步数差与固定种子 bootstrap 区间；少于 5 对明确标为探索信号。保留多候选和 alternate 分支，不自动改生产或自动采纳；evolve 的 apply/ablate/adopt 由全局锁互斥，hold 后必须 release/revert。
- **设计依据**：ADAS（arXiv:2408.08435）、AFlow（arXiv:2410.10762）、Darwin Gödel Machine（arXiv:2505.22954）与 SWE-rebench（arXiv:2505.20411）。这里只吸收其可核验的档案、固定环境、重复评测与污染控制机制，不宣称本插件已达到相关论文的基准成绩。
- **生效**：桌面 profile 直接引用本源码目录，但仍需完全重启 DSH；Node 已加载模块不会热更新。

## 0.4.17 修复桌面端题型中文标签被归一化丢弃（2026-12-17）

- **真实根因**：引擎 `build_dashboard_data` 实际下发 `categories[cid] = { zh, en }`，客户端此前只识别 `{ label: { zh, en } }`，导致真实桌面端的中文名被清空并退回纯英文 ID；预览夹具因误用包装结构而未暴露。
- **兼容修复**：`normalizeBlob` 现同时接受引擎直出 `{ zh, en }` 与旧缓存包装 `{ label: { zh, en } }`，统一归一化后再生成 `英文 ID（中文名）`。
- **回归纠偏**：测试夹具改为引擎真实结构，并保留一个旧包装样本；verify-client 246/0。需完全重启 DSH 或重新加载插件 UI 后生效。

## 0.4.16 题型选择前置及中英双显（2026-12-17）

- **不再隐藏**：删除「题型（可选）」折叠区，题型下拉框直接放入开始解题主表单；默认提示为「请选择题型」。
- **面向用户双显**：选项统一为 `英文 ID（中文名）`，例如 `crypto（密码学）`、`desensitization（数据脱敏与去标识化）`；仍按领域分组，提交值保持 category id。
- **回归**：新增主表单可见、侧栏不再持有题型、无折叠区及中英文选项断言；verify-client 246/0。完全重启 DSH 后生效。

## 0.4.15 题型改为领域分组下拉选择（2026-12-16）

- **交互纠偏**：「题型（可选）」表示可以不指定题型；展开后通过下拉框选择，不再提供自由文本输入。默认选项为「不指定题型」。
- **复用题型体系**：选项直接来自看板下发的 `taxonomy`，按 CTF 夺旗、数据安全等领域分组；界面显示中文题型，提交仍使用对应 category id。旧 Host 缺少 taxonomy 时，以既有题目/统计中的题型兜底。
- **回归**：新增下拉形态、默认项、领域分组及选择写回两项断言；verify-client 246/0，verify-commands 228/0。完全重启 DSH 后生效。

## 0.4.14 题目网址与授权靶机地址合一（2026-12-16）

- **一次填写**：「题目网址（即授权靶机地址）」是唯一网络目标输入项，原「题型与靶机」折叠区改为「题型」；标题 + 网址仍可轻量启动。
- **命令不重复**：新启动和续攻只生成 `--url`；`--target` 保留为旧命令、旧记录的兼容别名，仅旧记录中两个值确实不同才继续传递，避免静默改写历史语义。
- **提示词一致**：Host 对缺失的 `url` / `target` 互补归一化；同值只展示合并字段，两个旧值不同则显式保留「旧记录中的另一授权靶标」。
- **回归**：verify-client 244/0、verify-commands 228/0，分发、语法与差异检查通过。需完全重启 DSH 后生效。

## 0.4.13 未解出续攻前自愈缺失的固定工作区目录（2026-12-16）

- **根因**：工作区列表中仍保留 `CTF-worker` 记录，但实体目录被外部移除后，旧续攻链直接 `sessions.open` / `followup`；DSH 唤醒会话时校验 working-directory，报 `directory does not exist` / `current working directory unavailable`。
- **修复**：点击「未解出」并确认后，先从工作区记录读取固定 `CTF-worker` 的真实路径，调用既有 `/ctf-ensure-workspace` 幂等恢复目录，再聚焦原会话并发送 `/ctf-continue`。不新建或切换会话，不扫描其他目录。
- **失败显形**：目录恢复失败会显示路径与 Host 原始原因，且不发送续攻命令；旧 Host 无工作区列表服务时保留原兼容路径。
- **回归**：新增目录恢复顺序与恢复失败不续攻两项测试；verify-client 243/0，既有命令桥接与分发检查保持通过。需完全重启 DSH 后生效。

## 0.4.12 候选 flag 先行 + 轻量启动与受限高度滚动修复（2026-12-16）

- **真实候选尽快上屏**：`ctfsolve` 同时读取 assistant/message、tool/result 与 `propose_submit` 的 `tool/call`；候选按原值、大小写精确去重，过滤 `flag{...}` / `flag{your_flag}` / `flag{test}` 等占位值。面板通过 800ms 防重入快照轮询展示实际候选值与复制按钮，不再用 `×N` 代替答案，也不伪称逐 token 流式或平台已验证。
- **用户确认后才归档**：「已解出」支持多候选选择、单候选默认与无候选手工输入，并把平台确认的正确值传给 `/ctf-writeup --flag`；缺少 flag 时 Host 拒绝启动 writeup，且不会先取消活动轮。`propose_submit` 仍负责人审记账，不再阻塞候选首次展示。
- **轻量启动与题名卡片**：开始解题新增题目标题、题目网址；题名、网址、题面、附件任有一项即可启动。新会话通过 `sessions.binding(sid).session.rename(title)` 按题名命名，正在解题卡片只保留题名摘要，不展开整段题面。
- **预设与续攻围绕首个候选提速**：快解、深度解析及 `/ctf-continue` 均取消首轮人审卡、台账、长回顾和提前 writeup 前置步骤；发现候选先报告，再继续分析，保留授权范围与安全边界。
- **面板滚动与响应式**：根滚动容器改为有界高度并补齐 `min-height:0`、直接子项 `flex:none`；宽屏双栏、窄屏单列表单、深色输入控件和候选复制区已在真实 client.js 预览中验证。
- **回归**：verify-client 241/0、verify-commands 227/0、分发与语法检查通过；尚未提交或推送 GitHub，修改仍需完全重启 DSH 后进入真实 Host。

## 0.4.11 消融测试地基 + 题库精炼/系统演进两界面重做（2026-12-01）

用户定性两个面板「根本没法用」必须重构，且一切建立在**消融测试（Ablation Testing）**之上：统一运行环境与评价环境，性能**快优先**（端到端耗时、token 消耗、步数、算法与数据结构时空复杂度）、**准确率一票否决**（不得产出错误答案或 bug 功能）。本版本是插件最大一次机制升级：新增引擎 `engine/ablation.py`（1727 行，12/12 自检）、`cordis.patch.yml` 新增三预设（345→567 行）、新 `ablation` 工具与两面板命令族、两标签页整屏重构。

- **运行/评价/生成环境统一（六预设）**：消融被测会话 = `ctf-quick`（order 5）；候选生成 = `ctf-gen`（order 8）；评价官 = `ctf-evaluate`（order 9）；系统演进创造模式 = `ctf-create`（order 10，DSH 官方无「创造模式」预设，为本插件新建）；与既有 `ctf-deep`（6）/`ctf-redrill`（7）合计六预设，`/ctf-preset-audit` 应全部 resolve 通过。
- **引擎消融台账（SQLite 四表 trials/variants/runs/evals）两套全流程**：
  - **题库精炼 refine**：`plan`（选题建档轮数）→ `gen`（ctf-gen 对选题产出多个**最佳描述候选**，思路方向与表达各异）→ `ablate-begin` → `report`（c**物理复核**：flag/步数/耗时/token 与 `CTFPILOT_TRIAL_TAG` 环境变量物理标记的轨迹比对，不信任纯自述）→ `eval-submit`（ctf-evaluate 机器口径）→ `finalize`；
  - **系统演进 evolve**：`plan`（快照 incumbent 版本）→ `submit`（staging 白名单暂存）→ `apply` / `release`（hold 锚点）→ `ablate`（引擎 eval-suite 机器口径回归 + 可选会话口径复测）→ `adopt`（走 RSI version-chain 正式采纳，复用 rsi.py 的 transition/链）/ `revert`。
  - **影子库零污染**：引擎 recall 的检索面是 SQLite `lessons` 表，消融变体注入**影子库**（与生产同 schema 同打分代码，`recall --db` 直读），生产库零写入；轨迹库 attempts 新增 `trial_tag` 物理标记列。
  - **EVOLVE_TARGETS 八目标注册表**（解题主引擎 harness / ctf-quick 会话预设 / 题库精炼 harness / 插件自身 UIUX/数据架构等）——系统演进即对万物 RSI：解题 harness、会话预设、精炼 harness、插件自身，目标集数据驱动可扩。
- **判优公理（引擎代码落地，非提示词纪律）**：① 准确率一票否决（correct_rate<1 或评价 fail → rejected，不进任何库）② 快优先综合分 = 0.35·耗时比 + 0.30·token 比 + 0.20·步数比 + 0.15·复杂度比（复杂度 O(1)=1 … O(n!)=8 查表），champion 须比 incumbent 优 ≥3%（WIN_MARGIN）③ 评价官评分仅 5% 权重破平。归一化以 incumbent 为基线做**比率归一**——初版 min-max 归一会把 1% 真实差异放大成 100% 分差（假门限），已机制级修正。
- **题库精炼落点三分流**：性能最优描述 → 知识库正式卡；**思路方向不同**的落选 → `engine/skills/knowledge/alternates.jsonl` 备选库（可追溯、可复活）；**纯表达不同**的落选 → 直接删除（无信息量）。
- **面板重构（client.js）**：共用工作流组件 **AblationFlow**——目标网格 / **折叠式「额外指示」提示词输入框**（用户额外指令不占主页面）/ 生命周期步骤条 / 变体指标表（耗时·token·步数·复杂度比对 incumbent 的比率）/ 分阶段动作按钮 / 历史档案。两标签各分四子页：**题库精炼 = 知识精炼（默认）/ 交叉重刷 / 批量重刷 / 练兵台账**；**系统演进 = 演进工作台（默认）/ RSI / 研究 / 工装体检**。派发类动作先 `ensureSolveSession` 建专用 worker 会话再注入，成功才跳转。zh/en 各约 80 词条（`abl*` 前缀）。
- **新工具与命令**：Host 工具 `ablation`（模型直查消融状态）；面板命令族 `ctf-refine` / `ctf-evolve`（plan / gen / ablate / bench / eval / verdict / finalize / adopt / revert / abort / status 子动作，全 POST）。
- **测试（全绿）**：verify-client **179/0**（演进工作台默认子屏目标网格与折叠提示词、/ctf-evolve targets+status 双 POST）、verify-commands **191/0**、引擎 `ablation-selftest` **12/12**（台账 CRUD 幂等/否决门/三分流/优势门限/未齐拒绝/schema 守门/影子隔离/物理复核/目标注册表/apply 回滚自愈/备选库/复杂度单调）、workflow 45/0、argv 5/0、dist、smoke ALL PASSED（工具面断言 3→4 与 `ablation` 工具同步）。
- **生效要求**：完全退出 DSH（托盘右键退出）再重启——插件经符号链被 profile 引用，node 不热重载磁盘模块。重启后 `/ctf-preset-audit` 应见 ctf-quick / deep / redrill / gen / evaluate / create 六预设全通。

## 0.4.10 界面给人看，功能给 AI 看：题型体系全面双语分层（2026-12-01）

用户点破交付价值观：**「你要知道自己是个 Agent 项目。界面是给人看的，功能是给 AI 看的，不要数据库里一堆英文，你放到界面还是这样」**（例子：AI 看 api-datasec 更快，人不应该被迫看英文 id）。本版本把题型体系的渲染分层落干净：

- **分层原则（evolve-20261201-03）**：数据层与引擎接口统一用高效 id（`api-datasec`——AI 读得快、路由/过滤/导出/账本都是它，**id 是 AI 的语言**）；界面层一律渲染中文标签（「接口与 API 数据安全」——**中文是人的语言**），英文 id 退到 `title` 悬停对照（要 id 的场景悬停即得）；未注册/孤儿的 id 原样显示——让问题显形，不是掩盖。
- **宿主面板（client.js）5 处直出点全部改造**：台账题型徽章、经验卡头部、题目详情徽章、Arena 行、题型下拉——新增模块级翻译器 `TAX_LABEL_MAP + catDisp()/catTitle()`（随 blob 归一化刷新，语言切换自适应）；台账/经验卡的搜索串双语拼接（搜「接口」与「api-datasec」都能命中）；CSV 导出增加「题型（中文）」列（id 列保留，AI 与人两用）。
- **独立看板（dashboard HTML）15+ 处全部改造**：题型分布统计条、题型筛选按钮、台账表格、题详情、经验卡、hero 装饰徽章（旧的静态英文 chips 动态化为题量 top-5 中文标签）；统计条左栏 56px→108px + 单行省略（中文长名不再折行，全文在悬停）。**修一个真 bug**：blob 的 `taxonomy_view.categories[cid]` 值本身就是双语 label 字典（无嵌套 `.label` 键），模板按嵌套取值导致首轮翻译失效——与宿主 client.js 归一化后的形状对齐修复。
- **AI 通道（CLI/Host 文本）id 主导 + 中文括注**：`[learn] category=api-datasec (domain=data-sec) [接口与 API 数据安全·数据安全]`；`taxonomy suggest` 候选行 `api-datasec domain=data-sec score=3 [接口与 API 数据安全]`；`reclassify` 目标行、`recall` 输出头（`== lessons for api-datasec (query: 越权) [接口与 API 数据安全] ==` 与 domain 级 `== lessons for / (domain=data-sec) [数据安全] ==`）全部带中文括注——AI 消费 id 不变、人阅读附带语义。
- **视觉验收**：Playwright 实开看板三屏目检——hero 徽章/题型分布/筛选按钮/台账题型列全部中文（含 data-sec 全家族「敏感数据识别与发现」「数据泄露防护（DLP）」「接口与 API 数据安全」「日志审计与溯源」「数据库与存储安全」），无折行无错位，JS 零错误。
- **测试**：verify-client 177（+3 界面中文化契约：徽章中文+id 退 title / 已注册不再裸显英文 id / 孤儿 id 原样显形；顺手去重 1 条历史重复断言）；verify-commands 191 无破坏。

## 0.4.9 知识库标签闭环：suggest 分类建议器 + reclassify 标签迁移器 + 龙健杯数据安全三题重归类（2026-12-01）

用户两项指示：①「原有题库中也有数据安全类题目但仅被归到 ctf，如数信杯」②「插件能否满足：做一道新题目或读新题解时，能够发现并优化标签、新增数据安全类的某个子类」。评估结论：**做新题/读新题解时缺"该归哪类"的前置建议，发现错标签后缺"迁移修复"工具，新子类六步法虽有但缺零命中显式提示**——本版本补齐闭环：

- **`taxonomy suggest`（分类建议器，evolve-20261201-02）**：`ctfpilot.py taxonomy suggest --text "<题面/题解描述>"`（或 `--file <path>`）——对文本跑全部路由正则投票（每命中×2 分）+ 各题型 signals 词面匹配（每命中×1 分），输出 top-3 候选、建议子类与 confidence（strong=得分≥2 且领先次名一倍；weak=平分或低分，提示人工复核落库时显式写 `- 题型:`）；**零命中时显式提示**「现有题型都不匹配——若确属新知识域按 KNOWLEDGE-OPS §6 六步法登记 taxonomy.json 后再落库」。Host 命令同步支持：`/ctf-taxonomy suggest <题面文本>`。
- **`taxonomy reclassify`（标签迁移器）**：`ctfpilot.py taxonomy reclassify --name <题名> --category <新题型> [--dry-run]`——把题名匹配的**全部账本行**（challenges 做题行 + writeup: 学习行）及其 lessons 卡迁到新题型：目标类必须已注册（否则拒绝并列出全部可选，防迁移制造新孤儿）；同技术链在新类下已有卡则旧行自动并入去重；learned/*.json 同名卡同步；迁移后 recall 立即生效（直接读账本）；`--dry-run` 先看清单。写操作走引擎 CLI（面板不暴露按钮防误触）。
- **learn-writeup 落库提示增强**：category 推断（writeup 未声明 `- 题型:`）时输出 `[learn][hint]`——audit 会标 inferred、预检/改标签可用 suggest 与 reclassify。
- **历史错归类治理（首个实战案例）**：2025 龙健杯决赛数据安全赛道三题——数据安全1（API 未授权批量遍历泄露取证）forensics→**api-datasec**、数据安全2（SMTP 批量外发凭证取证）forensics→**data-leak-dlp**、数据安全4（乱序文本四类敏感数据识别）misc/forensics→**sensitive-discovery**：三题源 writeup md 已丢失（0.4.6 前机制只落账本卡），从 lessons 卡素材重建三张带正确题型声明的 writeup + learn 进 cases（知识库 188→191 案例，solved 101→103），再 reclassify 迁移 8 条历史账本行（做题行+学习行）+ lessons 卡同步（含 1 处重复卡自动合并）。引擎 suggest 对三题重写 md 的投票（如数据安全4 → sensitive-discovery strong score=7）与人工归类判断互相印证。数信杯（sjaq=数据安全赛区）各题经逐题审阅技术实质为传统 CTF 技术（IDN 仿冒=web、hprof 取证=forensics、LCG/BabyRSA=crypto、IQ 解调=ics），按"技术实质而非赛事主题"的归类标准保留 ctf 域，仅 writeup 文本保留"数信杯/数据安全赛区"词面供 recall 命中。
- **测试**：verify-commands 191（+6：suggest 建议与置信度、零命中六步法提示、reclassify dry-run/迁移/召回生效/未注册拒绝）；全链路验证 cases=191、audit 无孤儿、三类 recall top1 命中。

## 0.4.8 第三届强基杯数据安全专项 12 题复盘落库：实战 SOLVED + 未解出题一手材料复盘（2026-12-01）

用户指示：「数据安全领域的题目——没有把 DSH 对话里的题落库。那些是第三届强基杯的题目，可以去搜题解」。考古确认：2026-11-27 DSH 对话实跑 12 道强基杯题，仅「数据共享越权」解出（已在账本，flag 在案），其余 11 题未解出且因当时插件未修复未进账本；网上无公开 writeup（企业内部赛事、独立实例动态 flag），改用一手材料复盘落库（题面+格式手册+解题现场真实痕迹，不编造解法）：

- **实战 SOLVED 补录（1 题）**：「数据共享越权」writeup 由 0.4.2 时代的无题型版本升级——显式声明 `data-sec/api-datasec` + 结构化字段（识别信号/技术链/陷阱/迁移模式/flag），完整越权链复盘入知识库（展示层过滤≠访问控制、协作空间免审批加入、文件柜审批口令提取、query/body 双通道绑定差异、审批只验 token 不验角色、bundle 多级别严格过滤）。
- **未解出题一手材料复盘（11 题，`结果: NOT SOLVED` 如实标注）**：弱脱敏还原（desensitization：对照样本配对+HongDunK7 戳记逆向+身份证校验位约束链）、损坏的密钥校验页（crypto-keymgmt：GF(2) 容错线性方程=LPN/信息集译码题，Stern OOM 现场教训）、回收窗口（crypto-keymgmt：GF(256) 校验记录恢复四步法+AES-192-CTR）、双生档案（db-storage-sec：Ed25519 验签→纠删码→RPB2→SQLite WAL checksum 链重放，四层验证器逐层定位法）、数据清除（db-storage-sec：残留三查+时钟偏差+清理顺序组合优化）、数据备份副本恢复（db-storage-sec：pcap 手工解析+MySQL 协议+keystream 重用攻击，推进 90% 中断现场）、异地备份恢复网关（db-storage-sec：三阶段 API 闸门+escrow+403 风暴应对）、批量业务数据导出与外发处置（data-leak-dlp：审计九流 DLP 取证拓扑+练习-正式双轨方法论）、业务归档异常后的数据恢复（db-storage-sec：vault 400 变体矩阵教训）、业务接口字段最小披露（api-datasec：判例式函数题开发法）、业务数据访问授权审计（log-audit-trace：三源 JOIN 越权三分类判定骨架）。每卡含识别信号词面串、实际推进记录、卡点根因与可迁移模式。
- **纯数据扩容，引擎/面板零改动**（KNOWLEDGE-OPS 体系按设计运转）：知识库 177→188 案例（solved 101）；data-sec 全题型覆盖拉升（api-datasec 4 / crypto-keymgmt 4 / db-storage-sec 7 / desensitization 3 / log-audit-trace 3 / data-leak-dlp 2）。
- 验证：12 卡全部正确路由（`learn-writeup` 输出 domain=data-sec）；`taxonomy audit` OK 无孤儿；recall 三组抽查（越权审批链/WAL 纠删码/身份证脱敏）全部 top1 命中新卡；`eval-retrieval` PASS 且大幅正向（signal top1 29.3%→38.3% +9.0pp、mrr 0.409→0.489），evaluable 41→47 集合扩容后基线重对齐；verify-commands 185/0 + verify-client 175/0 无破坏。

## 0.4.7 知识库领域化：领域→题型两级数据驱动体系 + 数据安全领域 + 未解出题批量复盘落库（2026-12-01）

用户三项指示：「未解出的题全部搜题解学习落库」「知识库要有数据安全类——跟 CTF 一样细分题型，不是加一个大类」「可运维性要提高，后续 AI 安全/xxx 类要方便 AI 修改优化」：

- **领域→题型两级体系（taxonomy.json 唯一源，数据驱动）**：历史硬编码的 CAT_MAP/TECH_PATTERNS（26 条路由正则）全部迁入 `engine/taxonomy.json`——领域（label 双语）→ 题型（label/aliases/signals/patterns）全层级数据文件定义。writeup_learner 动态加载（内置表仅作文件缺失时降级兜底，audit 标 FALLBACK）；题型声明支持 id/中文别名/`domain/category` 复合形式（`data-sec/分类分级`、`数据安全/脱敏` 均可）。**新增领域 = 改数据文件 + 写 writeup，引擎/面板零代码**——verify-commands 内置零代码扩展门：隔离副本注入 test-sec 域 → learn → `recall --domain test-sec` 立即可用，全程未碰引擎代码。
- **数据安全领域（data-sec）10 个细分题型种子知识**：数据分类分级 / 敏感数据识别与发现 / 数据脱敏与去标识化 / 数据加密与密钥管理 / 数据泄露防护 DLP / 接口与 API 数据安全 / 数据库与存储安全 / 日志审计与溯源 / 数据合规与隐私保护 / 数据流转与共享安全——每题型路由正则 + 别名 + 召回信号齐备，10 张贴合实战的种子卡落库（DLP 告警规则设计、弱脱敏还原分析、审计告警规则交付厂家落地版等）。
- **领域级召回**：`ctfpilot.py recall --domain data-sec [--query 信号]`（trajstore 新增多 category 聚合召回，同信号分/去重/计数语义）；中文域别名直接可用（`--domain 数据安全`）。
- **看板面板两级分类下拉（数据驱动渲染）**：dashboard blob 附带 taxonomy 段，知识库分类下拉按领域分组渲染（CTF 夺旗 / 数据安全 optgroup，选项显示中文标签 + id + 计数）；未注册旧数据归入「未归入领域」组不炸；taxonomy 缺失时回退平铺下拉（旧 Host 兼容）。**后续新领域自动出现在分组里，零前端代码**。
- **运维体系**：新增 `ctfpilot.py taxonomy list|audit` 与 Host `/ctf-taxonomy`（只读白名单）；audit 三查（路由正则可编译 / 题型 id 无跨域冲突 / 账本 category 全注册——孤儿即报警）；`/ctf-doctor` 集成 taxonomy 健康段（域/题型计数+问题清单）。**AI 运维手册 `docs/KNOWLEDGE-OPS.md`**：领域扩展六步法、批量补题解 SOP（search→writeup→learn→验证）、知识库质量治理（毒卡/误报率/基线回归）全流程可执行。
- **未解出题目批量复盘落库（首批 21 张卡，知识库 157→177 案例）**：账本 309 道未解出题按「引擎挣扎度（attempts）+ 公开题解可得性」排优先，按赛分组搜索题解源（可抓取源优先：个人博客/先知社区/博客园；CSDN 反爬换源不硬刚）：2026 极客少年初赛 8 题（素数递增 ASCII 回绕/ECDLP 三子群 BSGS+CRT/imm64 反混淆/Z型越权/sqlite UNION 注入/%0a 命令注入/UDP 乱序重组/规则签到）、2025 决赛+初赛 6 题（WPS RCE 样本/XXE/循环 XOR/IP 搜证/二维码拼合/IHDR 修复）、HGAME 2023 pwn 3 题（非栈格式化字符串/house of cat/house of botcake）——每张卡带识别信号/失败路径/可迁移模式结构化字段，来源 URL 记录在案；数据安全种子卡 10 张。搜不到公开题解的按 SOP 记录跳过（不编造）。
- 测试：verify-commands 185（+8：taxonomy 桥接/audit 合同/零代码扩展门/孤儿守门）；verify-client 175（+4：两级 optgroup 分组/跨域计数/未归组兜底）；workflow 45 / dist / argv / smoke 全绿。

## 0.4.6 系统演进复活 + 经验卡可点开全文（2026-12-01）

用户实锤两条：「系统演进多功能不可用，self-evolution call failed」「经验卡只能看简要，没办法点开看详情」：

- **系统演进两卡全灭根因（机制级修复）**：RSI 提案流与研究队列卡拉取 `/ctf-rsi list`、`/ctf-research list` 时用默认 GET 调数据网关，而这两个命令因同命令名下带写子动作（cycle/adopt/add/ingest）不在 Host 的 GET 只读白名单，全部被网关 405 拒绝（ops 日志实锤 15+ 条 `gateway-reject 405`）——面板兜底文案「self-evolution call failed」。三层修复：① `panelDataFetch` 默认方法 GET→**POST**（POST 对任何命令合法：将来新增调用点漏传 method 也不可能再撞 405；纯读命令显式传 GET 保留可缓存语义）；② 两卡调用点显式 POST；③ **测试桩镜像 Host 白名单**——verify-client 从 lib/index.js 源码提取 GATEWAY_GET 集合，非白名单命令走 GET 直接复现真实 405，本次事故模式被测试锁死（当年桩没模拟 405 才漏网）。修复后工装体检三键 / RSI 提案决策 / 研究队列两卡全部恢复。
- **经验卡点击展开全文（新能力）**：看板 lessons 只有 300 字截断简摘、且无 id 无法定位。引擎新增 `lesson-detail --id N` 子命令——单卡全量字段（适用时机 when_to_use、经验原文 snippet 全文、tags、召回/计功计数、最近使用、关联题名）+ **writeup 本体**（when_to_use 含 `recall from writeup '<title>'` 时读 `engine/writeups/<title>.md`，正文带 32KB 与绝对路径；无本地本体文件时显式标注「远程源，只有摘要」）。dashboard lessons 数组补 `id` 字段。Host 注册 `ctf-lesson-detail`（GET 白名单 + 账本签名缓存，同 challenge-detail；引擎 `[error]` 行与空输出均显式转 error 不透传）。前端经验卡可点击行内展开：适用时机 / 经验原文 / 标签 / 召回统计 / 来源题四段直读，writeup 正文默认前 60 行折叠 +「展开全文（N 行）」+「复制文件路径」；再点同卡收起。旧 Host / 旧缓存无 lessons[].id 时卡片不可点（防御性降级，不炸）。
- **修复期间连带排雷**：引擎插入 lesson-detail 时误吞 `def do_eval_suite` 函数头（函数体变死代码、eval-suite NameError）——隔离副本复现后补回，全部 40 个顶层函数完整性校验通过。
- 测试：verify-client 171（+10：白名单镜像与 405 回归门、双源 POST、经验卡展开/折叠/收起/复制路径、lesson-detail GET 白名单调用）；verify-commands 177（+6：lesson-detail 桥接 contract / 字段齐全 / 签名缓存 / 缺参 error / 越界 id 不透传空 success）；速查表自动覆盖新命令（纪律门既有）；workflow 45 / dist / argv / smoke 全绿。

## 0.4.5 知识库 UIUX 交付整改：黑话清零 + 数字自带口径 + 两个运维出口（2026-12-01）

用户点评知识库「不如原来好看」「字样意义不明」「数字没法交付」三条实锤，逐条根治：

- **看板变瘦**：KPI 五卡（实战题目 / 已解出 / 解出率 / 引擎尝试 / 经验卡）替换原三行大区；删掉占地的分类进度区——solved/total 折进分类下拉选项（如 `crypto（40/80）`），信息不丢、零纵向空间。KPI 数字与单位分排基线对齐，全部带 title 悬停释义（如「实战题目 = 名称去重后的真实做题数：重刷只计一道、纯 writeup 学习不计」），统计口径一眼可查。
- **「含学习导入」→「显示学习题（N）」**：开关文案改为可读词并带数量；题目行徽标同步换「学习题」，悬停说明这类题不计入 KPI 与分类统计。原「学习导入」字样在台账区绝迹。
- **引擎观察黑话 → 人话**：`mode`（auto/fast/deep/…）→「自动路由 / 快通道秒解 / 深通道 / 模型通道 / 人工确认」（每条悬停一句解释）；`error_class`（semantic:no-progress / exec:nonzero-exit / timeout…）→「空转推进 / 命令非零退出 / 超时…」，semantic:* 语义类琥珀色高亮，新旧同义类（raw-echo 与 semantic:raw-echo）展示层归并计数；原始标识始终保留在 title 里可溯源。失败画像第三列从「成功数」改为**占比**；解题通道按题数占比展示。
- **截断显诚实**：dashboard 只回最近 200 题 / 50 卡——面板显式注明「看板仅返回最近 N 道（库内实战题共 M 道；旧题可用 recall 检索）」，数字不再被误读为全量。
- **新增运维出口**：① 题目屏「导出 CSV」——当前筛选结果一键导 Excel 友好 CSV（UTF-8 BOM + RFC4180 转义；下载不可用环境给 recall 回退提示不静默）；② 引擎观察「复制诊断摘要」——统计/解题通道/失败归因/高频探测器四段纯文本，一键复制粘贴给 AI 或维护者即可排查。
- 测试：verify-client 161（+8：KPI 悬停口径、下拉内嵌统计、截断说明、学习题徽标、通道/失败人话、占比列、CSV 回退、诊断摘要四段）；其余套件 verify-commands 171 / workflow 45 / dist / argv 全绿不变。

## 0.4.4 交付修复：历史题库迁移合并 + 一键安装提速与防重入（2026-12-01）

两个用户实测反馈的交付问题，均根因修复：

- **知识库「曾经的题目全部消失」**：根因是 0.4.1 引擎随包分发后插件指向新引擎目录，而历史轨迹库留在旧部署（TeleAgent 工作空间 `CTFPilot-v0.1`）未随迁移。修复：一次性合并手术（旧库只读挂载、新库先备份、逐行 id 重映射保 joins 完整、剔除事故重复行）——800 题 / 33.3 万次尝试 / 432 张经验卡全部归位（含 12-01 新增合计 802 题 / 590 卡），零孤儿引用；旧部署原库保留不动作为安全副本。
- **一键安装长时间转圈 + 切标签后按钮复位可再点（双注入冲突）**：两个根因——
  a) install-all 每次全量重探 14 项工具（每项 spawn pwsh，Python 落在商店桩时还要等桩退出，最坏单项 15s）。修复：快检统一 30s TTL 快照复用（刚开过工具页/刚刷过状态则零探测秒回）；cpython3 行改走 Host resolvePython 候选链（进程内正缓存 + 15s 负缓存 + 版本串缓存，不再 spawn 裸 python 命令）。
  b) 面板 busy 是组件 state，切到其他标签卸载即丢、切回重挂复位可再点。修复：两层——客户端 busy/回执提升模块级（在途集合 + 最近回执 + 完成广播，重挂实例订阅刷新，切回仍禁用直到完成、回执留屏、完成后不残留禁用）；**Host 侧注入类操作在途锁**（install-all 与单工具装/更/卸，重复调用直接拒绝并显形文案「上一轮仍在进行」，与 UI 生命周期无关，双注入从机制上不可能）。
- 测试：verify-commands 171（+4：在途锁并发拒/释放、快照复用 ops 留痕、host-python 探测形态、通道自适应文本）；verify-client 153（+1：跨挂载 busy 恢复与完成广播）。

## 0.4.3 可发现性整改：状态常显 + 待补队列上屏 + 命令速查（2026-12-01）

第二轮实锤驱动：引擎全灭 4 天、用户只在解出后点记账时才撞见；且 24 个斜杠命令中存在「功能存在但用户不知道」的可发现性债。本轮把「看得到」做成机制：

- **头部常显状态行（所有标签页一眼可见）**：`引擎 ✓/✗` 药丸（数据来自 dashboard 拉取成败，✗ 时点击直达系统演进体检）+ `待补 N` 药丸（write-ahead 队列里安全暂存的战绩数，点击直达正在解题 tab）。零额外请求：引擎态看既有 dashboard 拉取，待补数随 blob 附带回传。
- **待补战绩卡（正在解题 tab）**：队列条目全量可见（题目名/分类/flag/入队时间/重试次数/stuck 标记），引擎态区分说明文案（已恢复→自动补记账中 / 不可用→去体检按钮）；「立即补记账」一键触发 drain 通道（POST dashboard + 强刷）。
- **命令速查浮层（头部「帮助」按钮）**：24 个命令按用户场景四组对照「你要做什么 → 面板哪里点 → 对话框等效命令」；Escape/遮罩/关闭钮三出口。**覆盖纪律测试锁死**：verify-commands 断言速查表 ⊇ Host 注册命令全集——将来加命令不更新速查表，测试必红。
- **回归门禁按钮（题库精炼 tab）**：`/ctf-eval-suite` 从零 UI 到一键可达（六维门禁，PASS/FAIL 回执直接上屏）。
- dashboard blob 附带 `pendingWins` 字段（Host 每次现读队列，入队/摘除即作废看板缓存）；旧 Host / 旧缓存无该字段时客户端归一化为零值，不炸。
- 测试：verify-client +14（徽章/浮层/待补卡/回归门禁/旧兼容五场景）、verify-commands +4（dashboard pendingWins 端到端 + 速查矩阵机制门）。

## 0.4.2 Python 运行时自愈 + 战绩防丢账（2026-12-01）

实锤事故驱动：本机 PATH 上只有 Microsoft Store 执行别名（假 `python` 桩）、`py` 未安装、机器没有独立 Python——Host 进程内**所有**引擎命令自 11-27 起全灭（看板静默失败、`ctf-arena`/`ctf-redrill-status` 全抛错），用户解题成功、点「记录战绩」卡片的瞬间才第一次撞见吓人的「ctf-record-win 内部异常」，且**那条已确认的战绩随弹窗蒸发**。

三层机制修复：

- **Python 五层候选自愈（见「安装与部署」）**——machin 上真实解释器优先（PATH 名 + `py -3` + Windows 默认安装目录 + 宿主 runtime），**随包 vendored embeddable Python 3.12 永远殿底**：裸 Windows（他人从 GitHub 下载、什么都没装）从安装到出题零依赖。`python` 探测要求解释器真实打出标记（拒 Store 桩的静默 exit 0 变体）；探测失败错误自带逐候选落词报告（含「Store 别名不是真 Python」提示、修复路、`/ctf-doctor` 入口）；失败 15s 短 TTL 负缓存（看板轮询不再每发都全量重探）；win 上一轮全灭时自动做注册表 PATH 增量合并（安装器只写注册表、常驻进程 PATH 停在启动快照的场景），装好 Python **无需重启 DSH**。vendored 运行时实测覆盖引擎全链（sqlite 读/写、dashboard 聚合、record-win 落账；`._pth` 嵌入模式与引擎自带 sys.path 处理兼容）。
- **`ctf-record-win` 战绩防丢账（write-ahead）**——引擎不可用（解释器探测失败 / 引擎进程起不来 / 非 0 退出未确认落账）时，战绩先写 `<engineRoot>/.pending-wins.jsonl` 队列（原子替换，入口按 name+flag 去重防止连点双记），弹窗文案改成可操作的「已暂存待补记账」指路；引擎恢复后在 dashboard / record-win 成功路径上自动补记账（每条重试上限 10 次，超限标 stuck 等人工，引擎明确拒绝的毒丸条目摘除并落日志）。`/ctf-doctor` 新增 `python-probe` 与 `pending-wins` 检查项。
- **解出前就显形**：`/ctf-solve-start` 在注入题面同时探测引擎，不可用则回合第 0 步就贴出警告（不再让用户白解一遍到最后记账才爆）。工具管理面板把 **Python 3.10+ 置顶为一键可装项**（winget 官方包，probe 自带版本断言不受 Store 桩干扰）。

已知边界：Windows arm64 暂未随 vendored 二进制（主流 DSH/Electron 生态 amd64），arm64 用户由前四层与诊断/一键安装兜住；macOS/Linux 由系统包管理器路径（`python3` 命中率高）与候选链覆盖，未命中时诊断指引安装。

## 0.4.0 工作台信息架构（2026-11-26）

主面板固定六个标签，顺序即用户动线；前三个是操作面，后三个是记忆与两类演进：

| 顺序 | 标签 | 职责 | 边界 |
|---|---|---|---|
| 1 | **开始解题** | 选题型/模式，填题名、网址、题面或附件，建新对话并注入 | 只发起解题 |
| 2 | **正在解题** | 各会话运行状态、真实候选 flag 复制、平台确认后归档/未解出续攻 | 只观察与收尾 |
| 3 | **工具管理** | 工具健康快检、单装/更/卸、一键安装 | 只动本机工具链 |
| 4 | **知识库** | KPI + 分类覆盖；二级分段为 题目 / 经验卡 / 引擎观察（原概览、台账、探测器、经验卡四屏合并） | 只读，不改账本 |
| 5 | **题库精炼** | 交叉重刷（k-fold 闭卷考核）、批量重刷、演练台账与手工记练 | 只动题库/经验卡/探测器 |
| 6 | **系统演进** | 工装体检（引擎/Python/账本/网关/预设/日志）、RSI 提案人审、知识研究队列 | 只动插件/预设/运行时接线 |

- **命名去歧义**：原「训练场」更名为「题库精炼」（Library Refinery），原「自进化」更名为「系统演进」（System Evolution）；两个标签页各自写明分工，互相指路。
> 历史章节中的「训练场」「自进化」为旧称，现分别对应「题库精炼」「系统演进」；命令名与引擎资产名未变。
- **标签记忆**：重开面板回到上次所在屏，首访默认「开始解题」。
- **标签栏常驻**：账本为空或看板读取失败时，六个标签仍全部可用——工具管理/题库精炼/系统演进不依赖台账数据，不会被数据门槛锁死；知识库的加载/空态只在该屏内提示。
- **角标**：正在解题=运行中会话数；工具管理=未装工具数；题库精炼=考核进行中；系统演进=待审提案数（均由模块级缓存订阅驱动，零额外轮询）。

## 0.4.0 运维与 AI 可诊断

- **`/ctf-doctor [--json]`**：一次只读体检——引擎目录/`ctfpilot.py`、Python 版本、账本大小、HTTP 网关挂载、三个 CTF 预设 resolve、最近错误与 ops 事件尾部。失败项 `✗`、警告项 `△`；`--json` 输出结构化 `checks/engine/python/presets/logs`，可直接交给 AI 运维。
- **`ctfpilot-ops.log`（JSONL）**：每条命令一行 `{ts,pid,event,name,via,rid,ms,kind,...}`；高频轮询命令（dashboard / solving-state / redrill-status / challenge-detail）成功不落盘、慢调用与失败照记。与 `ctfpilot-errors.log` 共用 `rid`，面板错误可一键对上日志。
- **日志轮转**：错误日志 2MB、ops 日志 4MB、redrill Host 链路 2MB，均保留一代 `.1`。
- **网关拒绝也留痕**：401/403/404/405/413 与 500 全部写 ops 事件（含 rid、method、url、原因），不再是「面板空白但日志无记录」。

## 工具

```
ctfpilot(command, ...)
```

| command | 专有参数 | 作用 |
|---|---|---|
| `solve` | `challenge`(必填)、`mode`(auto/fast/deep)、`write_trace`、`flag_regex` | 解题；快通道 0-2s 出编码链/凯撒/XOR/解压/LSB 类；深通道注入 top-3 相关案例卡并每 4 步/2 次失败重检索 |
| `recall` | `category`、`query`(信号词) | 召回同题型历史检查点；`query` 按信号相关度排序（魔数/协议名/技术名，如 "NTRU lattice LLL"） |
| `learn-writeup` | `writeup`(必填)、`name` | 把题解 markdown 入库为版本化技能卡/检查点 |
| `rebuild-knowledge` | `writeups_dir`(必填)、`dry_run` | 从题解目录批量重建案例卡知识库（4 格式解析、幂等） |
| `eval-retrieval` | `writeups_dir`、`save_baseline` | 检索回归门禁：top1/top3/MRR 对基线，超 5pp 容差报 FAIL；改检索/卡片后必跑 |
| `stats` | — | 引擎台账统计 |
| `selftest` | — | 6 道冒烟题自检（安装验证，独立记忆库） |
| `fixations` | `min` | 列出反复命中的固化候选技术 |
| `dashboard` | `out_html` | 生成交互式 HTML 看板（SQLite 轨迹数据） |

返回规范 JSON：`{command, solved, flag, elapsed, summary, output, category, confidence, evidence_count, steps[]}`。`steps` 来自引擎的机器可读 `[meta]` 行（快通道/深预检/深执行/规划），UI 卡片据此渲染过程时间线。

## 人类确认卡与斜杠命令

- `propose_submit`：负责人审确认与引擎台账入账；候选 flag 的首次展示不再等待此确认卡。
- 斜杠命令（手敲诊断用，面板不占用）：`/ctf-record-win --name N --category C --flag F`、`/ctf-dashboard`、`/ctf-stats`、`/ctf-preset-audit`、`/ctf-logs` 等——全部保留注册，可在对话里手动执行。
- 会话投影 `ctfpilot`：从 `tool/call`、`tool/result`、`command/run` 事件折叠出 pending 提交与已确认台账，供前端卡片结算。
- 会话投影 `ctfsolve`：额外读取 `propose_submit` 的 `tool/call`，在工具结果返回前提供真实候选 flag；面板仅展示“未经平台验证”的候选，不自动提交题目平台。

## HTTP 数据网关（2026-11-20：对话里只允许解题上下文）

官方命令通道 `dsh-commands.execute()` **无静默开关**：每执行一次必写
`command/run` + `command/done` 两个 log-only 事件，结果全文进
`command/done`——面板拉一次 24KB 看板 JSON 就会永久落进会话日志并折成
对话卡片。因此面板↔Host 的数据与动作全部改走 **webServer 命名路由
`/ctfpilot/data/<cmd>`**：

- Host 侧经运行时 `ctx.inject(['webServer','connection','agents'])` 挂载
  prefix 路由，复用与命令通道同一批包装后 handler（`commandHandlerRegistry`，
  零逻辑重复）；认证挂官方 `connection.admit`（与 `/api` 同款 Host/Origin
  栅栏 + 浏览器 owner cookie）；会话作用域命令带 `?sid=`，经 `ctx.agents.get`
  解析 agent——与命令通道同源语义。
- 协议：GET 走 `?args=`（纯读白名单：dashboard / challenge-detail / lesson-detail /
  stats / solving-state / logs / preset-audit / doctor）；POST 走请求体（题面正文/含反斜杠路径
  零转码，1MiB 上限）。响应体 = CommandResult JSON。
- **客户端调用纪律（0.4.6 起）**：`panelDataFetch` 默认 POST——GET 只对白名单
  命令合法，漏传 method 的新调用点不可能再撞 405；纯读命令显式传 GET 保留
  可缓存语义。verify-client 的桩镜像 Host GATEWAY_GET 白名单，非白名单 GET
  在测试里同样 405（「self-evolution call failed」事故的回归门）。
- client 侧 `panelDataFetch(cmd, {method, sid})` 返回与旧命令桥**同形信封**
  `{ok, value:{result:{kind,text}}}`，下游解包零改动；数据读取与会话完全
  解耦（零会话可拉数据，主面板 noSession 空态已拆除）。
- 会话里的命令卡片从此**只来自用户手敲**；模型解题注入不受影响。网关错误
  经包装层落盘 `ctfpilot-errors.log`（`via=gateway-error-result|gateway-throw`），
  双通道显形纪律不变。

## 错误日志（失败必显形，2026-11-19）

本插件**不含吞错降级**：任何命令的失败都会双通道显形——

1. **上屏**：命令返回 `kind:'error'`，真因（原始错误码 + 消息 + 定位提示）完整展示；面板
   `doStart` 的异常同样全文上屏，不再折成通用文案。
2. **落盘**：注册包装层把每条命令错误（含抛出的异常）追加到
   `<engineDir>/ctfpilot-errors.log`（不可写时退系统临时目录），带时间戳、命令名、
   `via=error-result|throw|gateway-error-result|gateway-throw` 与堆栈。

查看与清理：`/ctf-logs`（默认 tail 30）、`/ctf-logs tail 100`、`/ctf-logs clear`。
预设切换诊断：`/ctf-preset-audit`（服务可达性 / roster 全量行 / ctf 预设逐个
resolve / 本会话 turnBoundary 锁定态）。

### 运维日志（2026-11-26 用户令：交付可运维）

三层观测，各有分工：

| 日志 | 位置 | 内容 | 轮转 |
|---|---|---|---|
| 引擎 ops | `<memory>/redrill-ops.log`（JSONL） | 每个 redrill 动作 `start→ok/error` + 耗时毫秒；参数脱敏（flag 只记 sha256 前 8 位 + 长度 + 格式，真值永不落盘） | 2MB → `.1` |
| Host 链路 | `<engineDir>/redrill-host.log`（JSONL） | 面板链路关键事件：start 的 resume 标志/workspace/folds、盲副本 staging、预设切换、注入结果、每个失败环节的 phase（plan/state/agent/stage/preset/inject/throw） | 2MB → `.1` |
| 命令错误 | `<engineDir>/ctfpilot-errors.log` | 注册包装层统一落盘的所有命令错误（含 redrill 命令族），`/ctf-logs` 查看 | 手动 clear |

- **诊断入口**：`/ctf-redrill-diag` 或训练场面板「🩺 诊断」——引擎环境
  （engine/memory/python）、state（campaign/fold/状态）、沙箱目录、ops 日志尾部、
  最近 10 条错误、Host 侧 workspace 注册与最近 15 条链路事件，一次输出。
- **面板直显**：campaign `status` JSON 内嵌 `last_errors`（最近 5 条引擎错误），
  训练场进度区直接上屏，无需进日志目录。
- **排障口径**：点按钮无反应 → 先看 `redrill-host.log` 有没有
  `ctf-redrill-start/start` 行：有 start 无 ok/error = Host 侧卡住；有 error 看
  `phase` 定位环节；正常注入但 agent 不动 → `redrill-ops.log` 看引擎侧 begin/
  verify/record 是否到达。

`/ctf-solve-start` 的预设切换失败即**终止**（不降级注入）：切换不过去却继续解题
= 用错预设假装修题。失败回报按官方错误码分类（locked / not-found / invalid /
no-service），并指引用 `/ctf-preset-audit` 与 `/ctf-logs` 定位。

## 双模式对话预设（快解 / 深度解析）

插件内置两条真实预设：`preset-ctf-quick`（config id `ctf-quick`，order 5）与
`preset-ctf-deep`（config id `ctf-deep`，order 6）——两模式的区别即对话的 **agent 预设不同**：
快解配竞赛节奏的能力集（文件读写、压缩工具组），深度解析配深解析全集（web fetch、子代理委派、
workflow、持久 shell、todo 并发、目标跟踪等）。「开始解题」表单选定模式后 `/ctf-solve-start`
先经 `agentPresets` 服务把该对话切到对应预设、再注入题面文本；**预设切换失败即终止不注入**
（见上「错误日志」一节）。

## 三个新界面

1. **开始解题表单**（主面板「开始解题」标签内）：下拉选快解/深度解析，可填题目标题、题目网址、题面与附件路径（可拖入、可点选目录选择器），题型可选；四项内容任填一项即可启动。点「开始解题」经 HTTP 网关 POST `ctf-solve-start`：自动切换该对话的 agent 预设到所选模式并注入题面开跑，有题名时将新会话重命名为该题名（不落命令卡片，见「HTTP 数据网关」一节）。
2. **正在解题状态板**（主面板新标签页）：每题一张卡片，**整卡可点**（role/tabIndex/Enter-空格键均可）跳转该对话，卡片只显示题名摘要；完成/失败的历史记录条目右上角可一键删除。Host 从 assistant/message、tool/result 与 `propose_submit` tool/call 提供候选，前端每 800ms 拉取权威快照，原样展示实际 flag、精确去重并支持复制；明确标注候选未经平台验证。「已解出」让用户选择或输入平台确认的正确 flag，再终止活动轮并在同一会话请求 `/ctf-writeup --flag`；「未解出」在运行中禁用，结束后在同一会话开新回合继续解题（不迁移、不 fork）。状态由 Host 侧会话投影 `ctfsolve` 提供。
3. **工具管理**（主面板新标签页）：一键快检 nmap / tshark / scapy / sqlmap / dirsearch / john /
    hashcat / binwalk / exiftool / volatility3 / pwntools / radare2 / protocol-mcp 的可用性；点「安装 / 更新 / 卸载」自动新建对话（固定
    CTF-worker 工作区）并把安装请求注入该对话，由 agent 代跑包管理器——通道实测（choco 优先，
    缺席回退 winget，均无则给 choco 安装/手动获取指引）、如实报输出、装完验证、结束前复检；
    **「一键安装」**（2026-11-24）：新开**一个**对话装完全部未装工具——Host 先实探全部工具，
    把所有未装工具的安装请求合并成**一条**（清单顺序串行、失败不阻塞后续、末尾一次统一复检）
    注入该对话，agent 在这一个对话里串行装完，不再逐工具各开对话；按钮带未装计数，全部就绪
    时如实回执不注入；条目常驻，卸载后回到「安装」态不消失（MCP 类引导至 MCP Manager 页面）。
    探测输出在 Host
    源头 ASCII 化并固定 pwsh UTF-8 控制台编码——中文系统的 `where.exe` GBK 错误串（如
    「系统找不到指定的文件。」）不会被按 UTF-8/1252 误解码上屏。

对应斜杠命令：`/ctf-solve-start quick|deep [--name 题名] [--url 网址] [--category C] [--attach P …] [题目描述]`、
`/ctf-continue [--name 题名] [--url 网址] [--category C] [--target T] [--attach P …] [题目描述]`、
`/ctf-writeup --flag 平台确认的正确值 [--name N]`、`/ctf-drill-start [--category C] [--name N …] [--limit N] [--dir 题目根目录]`、
`/ctf-tools status|install-all|install|update|uninstall <id>`、`/ctf-arena stats|register|record|pull …`、
`/ctf-rsi cycle|list|approve|reject|adopt …`、`/ctf-research add|evidence|ingest …`
（drill-start / install-all / install / update / uninstall 走 agent 注入：面板自动开新对话，命令把请求
交给对话 agent 代跑；install-all 把全部未装工具合并成一条注入**一个**对话；drill-start 把台账
已解题的整条练兵协议——重解→与历史 flag 自验→arena 记练→更优解法 learn-writeup 入库→末尾
rebuild-knowledge 与汇总——注入**一个**快解对话，训练场页有「批量重刷」按钮）。

## 安装与挂载

前提：已安装 DSH（≥0.2，含桌面端或 CLI），系统有 Python 3.10+。**不需要 clone 引擎仓库**——引擎已随包在 `engine/`（约 2.5MB，纯 Python 标准库，零第三方依赖）。

**方式 A：DSH 桌面端 / 任意 profile（推荐）**

把本仓库的 `ctfpilot/dsh-plugin` 目录复制（或软链）到任意本地路径，然后用 `dsh plugin` 安装——声明了 `dsh.bundle.patch` 的包会被 **reconcile 自动启用**（自动写入 profile 的 `dsh.profile.bundles`），包内 `cordis.patch.yml` 随 profile 启动自动挂载：

```bash
dsh plugin --profile desktop add "file:<你的插件目录>"
# 然后完全退出并重启 DSH（托盘右键退出，node 不热重载磁盘模块）
```

包内 `cordis.patch.yml` 的 `engineDir` / `python` 默认留空 = 自动探测：引擎按 `CTFPILOT_HOME` → `<plugin>/engine` → 仓库/工作区 sibling 解析；Python 按四层候选链探测（见顶部「安装与部署」）。需要自定义时才填绝对路径。

> 旧布局兼容：直接 clone 全仓库时 `ctfpilot/{CTFPilot-v0.1, dsh-plugin}` 互为兄弟，仍按相对位置解析；但分发插件只需 `dsh-plugin` 目录即可开箱运行。

> pnpm 多 TeleAgent 用户共用一台机时可能报 `ERR_PNPM_UNEXPECTED_STORE`，追加
> `--config.store-dir=<旧store父目录>`（不带 v11 后缀）复用原 store 即可。

**方式 B：patch overlay（临时，不动 profile）**

```yaml
# ctfpilot-overlay.yml
- insert:
    - id: ctfpilot
      name: '/abs/path/to/ctf-agent/ctfpilot/dsh-plugin/lib/index.js'
```

```bash
dsh tui --patch ctfpilot-overlay.yml
```

注意：本地目录挂载须指到 `lib/index.js` 入口文件——目录路径不被 dsh 的 ESM 解析支持。

**方式 C：preset 插件行**（standard preset 的 `config.plugins` 列表追加）

```yaml
- id: ctfpilot
  name: '/abs/path/to/ctf-agent/ctfpilot/dsh-plugin/lib/index.js'
  config:
    timeoutSeconds: 300
```

**方式 D：npm**（若发布后）

```yaml
- id: ctfpilot
  name: 'dsh-ctfpilot'
```

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `python` | 探测 | Python 3.10+ 解释器。五层候选（2026-12-01）：`CTFPILOT_PYTHON` → PATH（python3/python3.1x/python，含 Store 假桩拒绝）→ `py -3`（win）→ Windows 默认安装目录（3.13→3.9）→ 宿主 runtime（TeleAgent/DSH）→ **随包 vendored（runtime/python-embed，零依赖机器的免安装兑底）**。探测失败自带逐候选诊断报告与修复指引，失败 15s 后自动重试 |
| `engineDir` | 仓库相对 | 引擎目录（含 `ctfpilot.py`）。默认顺序：`CTFPILOT_HOME` 环境变量 → 插件父目录的 `CTFPilot-v0.1`（本仓库布局） |
| `timeoutSeconds` | 300 | 单次引擎调用上限（deep 模式长题可调大） |
| `maxOutputChars` | 8000 | 返回给模型的 stdout 截断上限 |
| `ablationCallBudget` | 8 | 单次消融运行的普通工具调用预算，范围 1–64；report 单独计重试 |
| `ablationWallSeconds` | 600 | 单次消融运行总墙钟，范围 1–3600 秒；超时后真实取消并由 Host 物理复核上报 |
| `ablationMaxTokens` | 16384 | 消融 Agent 每次请求的输出 token 上限，范围 1024–131072；只降低过高的既有上限，不改模型或 reasoning effort |
| `solveCallBudget` | 64 | 正常解题每个显式开始/续攻回合的工具调用预算，范围 1–256 |
| `solveWallSeconds` | 1800 | 正常解题每个显式回合的总墙钟，范围 30–7200 秒 |
| `solveRepeatLimit` | 3 | 相同工具名、参数和最终结果连续重复达到此次数即停止，范围 2–12；不同结果不会被该检测误判 |

## 客户端依赖边（package.json `dsh.client.inject`）

浏览器半边注入的服务与其提供者包一一对应（包名必须是 DSH 官方包列表中的真实包）：

| 服务键（模块 `inject`） | 提供者包（package `dsh.client.inject`） |
|---|---|
| `slots` | `@deepseek-ai/dsh-client-ui-slots` |
| `locale` | `@deepseek-ai/dsh-client-locale` |
| `remote` / `remote.commands` | `@deepseek-ai/dsh-api-remotes` |
| `uiWorkspace` | `@deepseek-ai/dsh-client-ui-workspace` |
| `sessions` | `@deepseek-ai/dsh-api-session-controller` |
| `workspaces` | `@deepseek-ai/dsh-api-workspace-controller` |

席位 key（`main` / `sidebar.panellist` / `conversation.chat.turnTail`）由 `dsh-client-ui-layout` / `dsh-client-ui-sidebar` / `dsh-client-ui-conversation` 提供。`verify-client.mjs` 已将此映射固化为回归断言。


## 本地开发与测试

```bash
cd dsh-plugin
npm install              # 仅装 schemastery
node test/smoke.mjs      # 注册面 + 真实引擎 selftest/solve/recall/rebuild-knowledge/eval-retrieval/dashboard 端到端
node test/verify-solve-guard.mjs     # 正常解题调用/墙钟/重复停滞门禁（全合成）
node test/verify-ablation-guard.mjs  # 消融硬取消与物理上报门禁（全合成）
# 考核期（活跃 redrill campaign）smoke 自动让路：引擎侧禁用裸 ctfpilot 工具，
# smoke 打印 [SKIP] 并只跑注册/桩断言，退出码 0；考核结束后重跑拿全量结果。
```

要求引擎目录与 dsh-plugin 平级（同仓库布局）。挂载级验证：

```bash
dsh headless --patch your-overlay.yml "hi"   # 无 LLM 凭据时，若仅报 MISSING_CREDENTIAL 且无 "entry did not activate"即挂载成功
```

## 已知限制

- `selftest` 的 `06_zip_nested` 依赖深通道 mock 策略梯，干净目录上可能 5/6——引擎侧已知不稳定点，与插件无关。
- 引擎沙箱默认离线；`web/pwn/osint` 类只产 exp/payload 清单，不发包（引擎行为，随桥接工具透出）。
- 仅用于授权比赛与本地靶场。

> AI生成

## 0.3.0 交叉重刷训练（k-fold 闭卷）

历史抄题解问题的 harness 级根治（SOTA 出处：ExpeL AAAI-24 四折验证、NYU CTF Bench 白名单+私有 flag 裁判、SWE-rebench 时间戳污染标记、SWE-Bench Pro V2 hardened protocol）：

- **引擎 `redrill` 命令族**：`plan`（同 flag 分组→原件预检→固定种子分折→盲副本+flag 打码/剔除）/ `begin` / `fast-try` / `recall`（闭卷视图）/ `hint` / `verify`（布尔判定恒不回真值）/ `record --via fast|manual|fail|missing`（引擎证据守门：无 verify MATCH 的 fast/manual 一律物理拒记）/ `fold-done` / `control`（面板 pause/abort/skip）/ `audit`（答案串溯源+禁区路径+搜题解检测，R1-R4 分级）/ `finalize`（HTML 训练报告）/ `selftest`（17 断言隔离自检）
- **k-fold 记忆隔离**：考核期间 recall 强制闭卷——考批组 writeup 卡、孤儿卡（ch=0）、冻结点后新卡一律不可见；`arena record` 直记考批题被拒；`learn-writeup` 对无 verify 证据的考批 writeup 拒收；生产 rebuild 冻结
- **插层面**：`redrill` agent 工具（Host 持引擎路径，注入协议零路径/零题名/零 flag）；campaign 活跃期间裸 `ctfpilot` 工具整体禁用（harness 级封锁）；`ctf-redrill-start/status/control/audit/finalize` 面板命令族；`preset-ctf-redrill` 专用预设（去 recall-first）
- **训练场面板**：「交叉重刷」卡片——开始/恢复按钮、折进度与 slot 状态行、暂停/继续/中止、审计/收尾，30s 轮询
- **测试**：engine selftest 17/17、plug-in commands 138/0、client 124/0、workflow 45/0、argv 0

## 0.3.1 修复与可运维（2026-11-26）

- **修复：训练场「恢复考核」按钮无反应**——`startRedrill(!rdActive)` 方向传反：
  campaign 处于 active 时点按钮走了 `plan` 分支，被引擎拒（campaign already
  active）且无路径上屏。现 active 时正确发 `--resume`（读现有状态直接续跑）。
- **修复：训练工作区目录解析时序**——`ensureSolveSession` 现在显式返回解析出的
  目录（复用 worker 取 `path`、新建取 ensure-workspace 返回值），`startRedrill`
  直接使用它；不再依赖 `workspaces` 快照的毫秒级时序（快照空窗会导致「找不到
  训练工作区」静默失败）。
- **可运维（三层日志 + 两个诊断入口）**：引擎 ops 日志统一收口在
  `ctfpilot.py::do_redrill`（所有调用方的唯一入口）；Host 链路日志补齐 staging/
  预设/注入事件；新增 `redrill diag` / `ctf-redrill-diag` 命令与面板「🩺 诊断」
  按钮；`status` JSON 内嵌 `last_errors` 直接上屏。详见「运维日志」小节。
- **selftest**：17 → 21 断言（ops 落盘、flag 脱敏不回显、diag JSON 完整性）。
- **连带修复**：selftest 开头重置 `MEMORY_DIR` 缓存——ops 包装层会先解析并缓存
  生产 memory 目录，不重置的话 selftest 的 state 会写进生产目录。
- **测试**：engine selftest 21/21、plug-in commands 138/0、client 124/0、
  workflow 45/0、argv 0

> AI生成
