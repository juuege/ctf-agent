# CTFPilot 插件详情

![CTFPilot 解题看板与提交确认卡片](preview.svg)

## 当前信息架构

0.7.0 起，「已解出」是短确认入口：幂等记录实战台账并排队 writeup 复盘；知识学习不在按钮请求中同步执行。状态卡通过 `/ctf-learning-status` 分别展示实战台账、writeup 文件、SQLite recall 经验和 cases.jsonl 索引，只有四项齐全才报告完成。普通与 drill 题解统一进入 `<engine>/writeups` 知识源树，learn 自动重建失败时才补跑正确目录。

### 标签与动线

主面板固定六标签，顺序即动线：**开始解题 → 正在解题 → 工具管理 → 知识库 → 题库精炼 → 系统演进**。

> 历史章节中的「训练场」「自进化」为旧称，现分别对应「题库精炼」「系统演进」。

- **知识库**：KPI 与分类覆盖置顶，二级分段「题目 / 经验卡 / 引擎观察」。原「概览」「题目台账」「探测器」「经验卡」四屏合并到这里；引擎观察集中探测器命中、失败画像与解题模式。
- **题库精炼（原训练场）**：交叉重刷（k-fold 闭卷考核）、批量重刷、演练台账与手工记练；角色说明写明「只动题库资产，不动插件本身」。
- **系统演进（原自进化）**：工装体检（`/ctf-doctor`）、RSI 提案人审、知识研究队列；角色说明写明「只动插件 / 预设 / 运行时接线」，题库资产优化在题库精炼。
- **体验细节**：标签持久化（重开回上次所在屏、首访默认开始解题）；标签角标显示运行中会话数、未装工具数、考核进行中、待审提案数。

### 运维日志

- `ctfpilot-errors.log`：人读错误日志（命令名、`via`、`rid`、堆栈），2MB 轮转。
- `ctfpilot-ops.log`：机器读 JSONL，一行一事件（`ts/pid/event/name/via/rid/ms/kind`），4MB 轮转；高频成功轮询不落盘，失败/慢调用照记。
- `redrill-host.log`：redrill、正常解题门禁（`solve-guard`）与消融门禁（`ablation-guard`）的 Host 链路事件（staging/预设/注入/布防/撤防/硬停止），2MB 轮转。
- 门禁状态机、官方接口依据与验证边界见 [AGENT-CONTROL.md](AGENT-CONTROL.md)。
- `/ctf-doctor [--json]`：一次汇总引擎、Python、账本、网关、预设与日志；面板「系统演进 → 工装体检」提供一键体检 / 错误日志 / 预设审计三键。

## 概览

dsh-ctfpilot 是 CTFPilot 双通道解题引擎的 DSH 插件（Host 半边 `lib/index.js` + Client 半边 `client.js` + 包内 bundle patch）。零运行时依赖（仅 `@deepseek-ai/schemastery`），经子进程桥接本地离线 Python 引擎。

当前正常解题与消融运行的 Host 硬门禁、预算配置、物理证据撤防条件及研究证据分级，统一维护在 [AGENT-CONTROL.md](AGENT-CONTROL.md)。

## 0.4.17 桌面端题型中文标签链路修复（2026-12-17）

桌面端仍只有英文 ID 的根因是数据形状不一致：引擎实际返回 `categories[cid] = { zh, en }`，客户端却只读取 `categories[cid].label`。归一化现已兼容引擎直出和旧缓存包装两种结构，测试夹具同步改成真实引擎输出，避免预览通过而桌面失效。修复后稳定显示 `英文 ID（中文名）`。verify-client 246/0。完全重启 DSH 或重新加载插件 UI 后生效。

## 0.4.16 题型选择前置及中英双显（2026-12-17）

题型下拉框已移出「可选」折叠区，直接显示在开始解题主表单中，默认提示「请选择题型」。选项按领域分组，并统一使用 `英文 ID（中文名）` 格式，例如 `crypto（密码学）`；提交仍传 category id。客户端回归 246/0。完全重启 DSH 后生效。

## 0.4.15 题型下拉选择（2026-12-16）

「题型（可选）」现在表示可选择是否设置题型，而不是自由填写文本。展开后使用下拉框，默认「不指定题型」；选项复用看板 `taxonomy`，按领域分组并显示中文标签，提交时传递对应 category id。旧 Host 未提供 taxonomy 时由既有题型列表兜底。verify-client 246/0、verify-commands 228/0。完全重启 DSH 后生效。

## 0.4.14 网址与靶机语义合一（2026-12-16）

题目网址与靶机地址在同一解题流程中指同一授权目标。表单现只保留「题目网址（即授权靶机地址）」一个输入项，折叠区只选择题型；新启动和续攻命令只生成 `--url`，Host 将其同时作为题目定位网址和用户声明的授权靶标。旧 `--target` 命令及历史记录继续可用：缺任一字段时互补归一化；两个旧值确实不同才保留另一个靶标，不静默改写历史。verify-client 244/0、verify-commands 228/0。完全重启 DSH 后生效。

## 0.4.13 未解出续攻的工作区目录自愈（2026-12-16）

固定 `CTF-worker` 的注册记录仍存在但实体目录被移除时，DSH 会在 `sessions.open` 或 `followup` 唤醒会话时拒绝失效的 working-directory。续攻链现在先根据工作区记录中的真实路径调用 `/ctf-ensure-workspace` 幂等恢复目录，再聚焦原会话并发送 `/ctf-continue`。恢复失败时显示路径和 Host 原始错误，不发送续攻；不会新建、迁移或 fork 会话，也不会扫描其他目录。新增两项客户端回归，verify-client 243/0。完全重启 DSH 后生效。

## 0.4.12 当前解题交互：候选先行、平台确认后归档（2026-12-16）

- **候选不等收尾**：Host 的 `ctfsolve` 投影同时扫描 assistant/message、tool/result 和 `propose_submit` 的 `tool/call`。面板每 800ms 获取权威快照，展示实际候选值并支持复制；按原值和大小写精确去重，过滤明显占位值，不再显示 `×N` 计数代替 flag。快照轮询不是逐 token 流式，候选也不代表平台已验证。
- **平台确认后才写 writeup**：多候选由用户选择，单候选默认选中，无候选可手工输入；确认后调用 `/ctf-writeup --flag <正确值>`。Host 缺少 `--flag` 时直接拒绝，不先取消活动轮。`propose_submit` 的人审记账机制保留，但不再阻塞候选首次上屏。
- **轻量启动**：题名、网址、题面、附件任填一项即可开始；新会话按题名命名。0.6.3 起使用 `sessions.using(sid, {source:'controllerOperation', connection:false}, ...)` 在 retained 引用生命周期内调用 `session.rename(title)` 并释放，避免 DSH 0.3 中未 retain 的 `binding()` 返回 `undefined`。解题卡片只显示题名摘要。快解、深度解析和续攻提示词均以最快获得首个真实候选为目标，不提前做人审、台账、长回顾或 writeup。
- **受限高度可滚动**：根面板使用有界高度、`min-height:0` 和直接子项 `flex:none` 建立完整滚动链；宽屏双栏、窄屏单列表单、深色输入控件和候选复制区已通过真实 client.js 浏览器预览。
- **回归口径**：verify-client 241/0、verify-commands 227/0、dist 与语法检查通过。修改需要完全重启 DSH 后才进入真实 Host。

**v0.2.3 变更：批量重刷训练场（历史题重解闭环）**

- 新命令 `/ctf-drill-start [--category C] [--name N …] [--limit N] [--dir D]` + 训练场页新按钮「批量重刷题库」：新开**一个**快解对话，Host 从引擎台账取已解题（默认最近 10 道，自带历史 flag），把整条练兵协议注入该对话——agent 逐题：定位题目→引擎快通道重解→与历史 flag 自验→`arena register/record` 记练（--fast/--fail 语义）→recall 对比历史，更优解法写 writeup 并 `learn-writeup` 入库→末尾 `rebuild-knowledge` 与逐题汇总表 + RSI 线索提示。
- 纪律内建：不重复 record-win、诚实跳过（原件缺失）、止损（连败 3 次跳题）、认证边界硬停；引擎调用带完整前缀（本机无 ctfpilot PATH 垫片）；预设切换失败则 error 终止不注入（同 solve-start 删降级纪律）。

**v0.2.2 变更：工具目录补齐五类空白（pcap 流量 / 包构造 / Web 目录爆破 / 元数据取证 / 逆向）**

- 新增 5 项：tshark（pcap 流量分析，winget 包 WiresharkFoundation.Wireshark 4.6.10，choco 包名 wireshark）、scapy（数据包构造与解析，pip）、dirsearch（Web 目录爆破，pip）、exiftool（文件元数据取证，winget 包 OliverBetz.ExifTool 13.64）、radare2（逆向工程 CLI，choco 有包 / winget 无包→指引 GitHub w64 zip）。
- 通道全部经实测验证（winget search / pip index / choco 官网），不拍脑袋；安装通道实测口径从「仅 nmap 有 winget 包」更新为「nmap/tshark/exiftool 有包」。

**v0.2.1 变更：工具管理「一键安装」**

- `/ctf-tools install-all` 新动词 + 工具管理页新按钮（带未装计数）：点一下 → 新开**一个**对话（固定 CTF-worker 工作区），Host 实探全部工具后把所有未装工具的安装请求合并成**一条**注入该对话，agent 按清单串行装完（失败不阻塞后续、末尾一次统一复检）——不再逐工具各开一个对话。
- 全部就绪时如实回执不注入；blocked 工具带 choco/手动获取指引，且提示 choco 只需装一次；缺装集以 Host 侧实探为准（面板行仅作计数展示）。

**v0.2.0 变更：合并双模式预设 + 三界面 UI/UX 升级**

### 1. 双模式即双预设（CTF快解 / CTF深度解析）

- 包内 `cordis.patch.yml` 声明两条真实预设行（Loader 行 id 约定 `preset-<config.id>`）：
  - `preset-ctf-quick`（order 5，`ctf-quick`「CTF 快解」）：竞赛节奏工具集（fs read/write/edit、fs-search、compaction 组、持久 shell）。
  - `preset-ctf-deep`（order 6，`ctf-deep`「CTF 深度解析」）：深解析全集（agent-instructions、jobs、schedule、goal、todo 并发、compaction 组、delegation 委派组、ask-user、web fetch、持久 shell）。
- 两 persona 当前均以候选 flag 先行为首轮目标：快解优先定位题目、执行高收益检查并尽早报告候选；深度解析保留委派和深入分析，但首轮不提前写 writeup 或 rebuild-knowledge，平台确认后再归档。
- 界面提交 `/ctf-solve-start quick|deep …` 时，Host 先经 `agentPresets.select(agent, ctf-quick|ctf-deep)` 把**该对话的 agent 预设切到所选模式**，再把题面文本注入会话——模式差异由真实预设承载，非提示词差异。切换失败即返回 error 并终止，不注入题面、不静默降级。

### 2. 三界面（UI-1/UI-2/UI-3）

**UI-1 解题表单**（主面板新 tab「开始解题」）：
- 下拉选快解/深度解析；题目标题、题目网址（即授权靶机地址）、题型下拉框、题面 textarea、附件路径 input（支持拖入/点选目录选择器）均在主表单直接可见，不再把题型藏在折叠区。题型按领域分组，选项显示 `英文 ID（中文名）`，默认提示「请选择题型」。
- 「开始解题」→ 向当前会话执行 `/ctf-solve-start quick|deep [--name 题名] [--url 网址（即授权靶机）] [--category] [--attach …] [题面]`：Host 先切换该对话的 agent 预设到所选模式，再注入题面触发执行；有题名时同步重命名新会话。`--target` 仅保留为旧命令和旧记录的兼容别名。
- 无桥接时降级为复制题面手动发送，绝不静默吞掉。
- **深色模式与滚动**：原生控件使用 `--dsw-alias-*` token；根面板采用有界高度、`overflow-y:auto`、`min-height:0` 和直接子项 `flex:none`，窄屏改为单列，避免受限高度容器无法向下滚动。

**UI-2 正在解题状态板**（主面板新 tab「正在解题」）：
- 每会话一张卡：**整卡可点**（role=button + tabIndex + Enter/空格键）跳转该对话（`openSession`），完成态不可点；运行/本轮结束徽标；卡片只显示题名摘要，不展开整段题面。
- **历史记录删除**：卡片右上角 ✕（aria-label/title 双提示）一键删除该解题条目，清理后板只余活跃项；写回 Host 会话投影。
- **真实候选与复制**：assistant/message、tool/result 和 `propose_submit` tool/call 均参与扫描；800ms 权威快照防重入、重复响应不累加。候选按原值和大小写精确去重，过滤 `flag{...}` / `flag{your_flag}` / `flag{test}` 等占位值，显示实际候选与独立复制按钮，并明确“未经平台验证”。
- 双按钮「已解出」「未解出」均弹确认框避免误点：
  - 未解出在对话进行中禁用；
  - 已解出确认 → 用户选择或输入平台确认的正确 flag，`agent.cancel({keepInbox:true})` 终止活动轮，同会话注入 `/ctf-writeup --flag <正确值>`；
  - 本轮结束后未解出 → 在同一会话直接 followup 开新回合继续解题（上下文/进度全保留；不迁移、不 fork）。

**UI-3 工具管理**（主面板新 tab「工具管理」）：
- 条目常驻目录（13 项）：nmap / tshark / sqlmap / dirsearch / john / hashcat / binwalk / exiftool / radare2（Kali 式系统包，tshark=Wireshark CLI）；scapy / volatility3 / pwntools / dirsearch（pip 类）；protocol-mcp（MCP，指引至 MCP Manager 页面）。
- 一键快检（健康探测）→ 每行安装/更新/卸载按钮；卸载后条目不消失，仅回到「安装」态。
- **一键安装**（v0.2.1）：工具栏新按钮，把全部未装工具的安装请求合并成一条注入**一个**新对话，agent 按清单串行装完（失败不阻塞、末尾统一复检）。
- **乱码消毒（源头）**：`shellRun` 固定 `pwsh` UTF-8 控制台编码 + `asciiOnly()` 把探测 stdout/stderr 里非 ASCII 字节全部丢弃。where.exe 在中文系统输出 GBK 本地化错误串（「系统找不到指定的文件。」），若按 UTF-8/1252 解读即乱码上屏——在源头丢弃是唯一可靠消毒点，不依赖控制台编码真生效。

### 3. 命令与入口汇总

| 入口 | 说明 |
|---|---|
| `/ctfpilot` | 旧引擎入口（斜杠命令前缀） |
| `/ctf-solve-start [mode] [--name 题名] [--url 网址（即授权靶机）] [--category] [--attach …] [题面]` | 界面 1 后端：轻量启动、按题名命名会话并注入模式提示词；`--target` 仅为旧别名 |
| `/ctf-continue [--name 题名] [--url 网址（即授权靶机）] [--category] [--attach …] [题面]` | 界面 2 未解出流：同会话 followup 开新回合续攻（不切预设、不 fork）；`--target` 仅为旧别名 |
| `/ctf-writeup --flag 正确值 [--name]` | 界面 2 已解出流：使用平台确认的正确 flag，终止轮 + 同会话 writeup |
| `/ctf-drill-start [--category] [--name] [--limit] [--dir]` | 批量重刷训练场：台账已解题的整条练兵协议注入一个快解对话（重解→自验→记练→更优入库→汇总） |
| `/ctf-tools status\|install-all\|install\|update\|uninstall` | 界面 3 后端：pwsh 健康探测、一键安装（一条注入装全部）与单工具装/更/卸 |
| `/ctf-record-win --name --category --flag` | 人审提交记账（模型提 flag → 确认卡 → 台账） |
| `/ctf-dashboard` `/ctf-stats` | 看板数据 / 台账统计 |

设计约束：单操作两端口共用单一 Host 实现（user-actions.md）；样式仅用 `--dsw-alias-*` 主题 token；组件自写不加载 client-ui-primitives；文案全走 locale 字典（zh/en 完全一致）。

> AI生成
