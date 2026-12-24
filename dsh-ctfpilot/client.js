/**
 * dsh-ctfpilot 浏览器半边 —— CTFPilot 解题看板（侧栏主面板）+ 提交确认卡（回合尾部）
 *
 * 数据流（2026-11-20 起）：
 *  - 主面板：CtfpilotPanel 挂载时调用模块级 loadPanel()，经 HTTP 数据网关
 *    panelDataFetch → fetch('/ctfpilot/data/ctf-dashboard') 拉取引擎看板
 *    JSON（KPI / 分类进度 / 题目台账 / 探测器命中 / 经验卡），「刷新」按钮
 *    手动重取。**不走命令通道**：dsh-commands.execute 每执行一次必写
 *    command/run + command/done 两个 log-only 事件，24KB 看板 JSON 会永久
 *    落进会话日志并折成对话卡片（用户令：对话里只允许解题上下文）。
 *  - 提交确认卡：conversation.chat.turnTail 席位按会话注入；卡片读取会话
 *    投影 'ctfpilot'（{proposals:{...}, confirmed:[...]}），挑出与当前回合
 *    对应且已准入的 proposal，渲染「确认提交」人审卡；确认后执行
 *    /ctf-record-win（人类 slash 命令）把 Flag 记入引擎账本。
 *
 * 运行时仅依赖 react（客户端平台种子表提供）；宿主通信走 ctx.remote.commands；
 * 样式为组件内 <style> 元素（幂等、仅一份描述），颜色取 DSW 主题变量并带兜底值；
 * 布局在 390px 以下仍可用（flex-wrap）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ctfpilot',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const useState = React.useState
    const useEffect = React.useEffect
    const useMemo = React.useMemo
    const useCallback = React.useCallback
    const useRef = React.useRef

    /* ============================================================
     * 常量与字典（LocaleNamespaceMap 的 'ctfpilot' 命名空间）
     * ============================================================ */

    /** 本插件拥有的语言字典命名空间。 */
    const NS = 'ctfpilot'
    /** 主面板席位键（sidebar.panellist 的 id 与 main 的 key 必须一致）。 */
    const PANEL_ID = 'ctfpilot'
    /** 回合尾部席位注册 id。 */
    const TURN_TAIL_ID = 'dsh-ctfpilot'
    /** 会话投影键（Host 注册的 ctfpilot 会话投影单元）。 */
    const PROJECTION_KEY = 'ctfpilot'

    /** 中文主字典（键集是本命名空间的唯一事实源）。 */
    const zh = {
      // —— 侧栏面板入口 ——
      'sidePanelLabel': 'CTFPilot',
      // —— 看板头部 ——
      'panelTitle': 'CTFPilot 解题工作台',
      'panelSub': '题库、经验与工装一屏；本地引擎离线运行，记忆落在 SQLite 账本',
      'refresh': '刷新',
      'refreshing': '正在刷新…',
      // —— KPI ——
      'totalChalls': '实战题目',
      'totalChallsTitle': '名称去重后的真实做题数：同一题反复重刷只计一道；仅学过 writeup、从未实战的题不计',
      'solved': '已解出',
      'rate': '解出率',
      'rateTitle': '已解出 ÷ 实战题目',
      'lessons': '经验卡',
      'unitChalls': '道',
      // —— 通道 / 失败画像（引擎观察）——
      'attemptsTotal': '引擎尝试',
      'attemptsTotalTitle': '引擎历史的全部尝试次数：含批量重刷、闭卷考核与自改进实验，不是你手动操作的次数',
      'unitAttempts': '次',
      'modesTitle': '解题通道',
      'noModes': '暂无通道数据',
      'errorsTitle': '失败画像',
      'noErrors': '暂无失败记录（全是成功尝试）',
      'errClasses': '共 {n} 类',
      'colErrClass': '失败原因',
      'colErrCount': '出现次数',
      'colErrShare': '占比',
      'errClassTitle': '悬停看原始类别名；semantic:* 为引擎自判的可行动语义信号',
      // —— 题目台账 ——
      'ledgerTitle': '题目台账',
      'searchPlaceholder': '搜索题目名 / 分类 / flag…',
      'noLedgerMatch': '没有匹配的题目',
      'colCat': '分类',
      'colMode': '通道',
      'unsolvedMark': '未解',
      'filterAll': '全部分类',
      'showLearned': '显示学习题',
      'learnBadge': '学习题',
      'learnOnlyTitle': '仅通过 writeup 笔记学习过、从未真实解出的题：不计入 KPI 与分类统计，默认隐藏',
      'noChallenges': '暂无题目',
      'exportCsv': '导出 CSV',
      'exportCsvTitle': '把当前筛选结果导出为 Excel 可直接打开的 CSV（UTF-8 带 BOM）',
      'exportCsvDone': '已导出 {n} 条到下载',
      'exportCsvUnsupported': '当前环境不支持文件下载，请用对话内 recall 命令检索',
      'ledgerShownNote': '看板仅返回最近 {shown} 道（库内实战题共 {total} 道；旧题仍在引擎库里，可用 recall 检索）',
      // —— 知识库（合并原概览/台账/探测器/经验卡四屏）——
      'tabKnowledge': '知识库',
      'knowledgeTitle': '知识库',
      'knowledgeSub': '题库、经验卡与探测器命中——解题记忆都在这里',
      'knowledgeTabChalls': '题目',
      'knowledgeTabLessons': '经验卡',
      'knowledgeTabObserve': '引擎观察',
      'knowledgeLessonsSub': '按技术 / 分类 / 来源检索历史经验',
      'lessonSearchPh': '搜索经验卡 / 技术 / 分类 / 来源…',
      'lessonsCount': '共 {n} 张',
      'noLessonsMatch': '没有匹配的经验卡',
      'knowledgeObserveSub': '引擎内部信号：谁在解题、失败归因、技术命中率——用于判断题库质量与下一轮重刷方向',
      'obsDetectorsSub': '「尝试/命中」＝该技术在引擎历史上跑过/解出的次数：命中率高 → 这类题现在能秒解；零命中 → 有了探测器但还没吃到过这类题',
      'obsErrorsSub': '引擎对失败尝试的自动归因（悬停看原始类别名；占比按失败尝试总数计）',
      'obsModesSub': '每道题最新一次记录实际走的通道（按题数占比，不是按尝试）',
      'copyDiag': '复制诊断摘要',
      'copyDiagTitle': '把统计/通道/失败归因汇总成一段文本，便于粘贴给 AI 或维护者排查',
      'copyDiagDone': '已复制诊断摘要（可直接粘贴）',
      'copyDiagFail': '复制失败：请手动选中文本',
      'lessonsShownNote': '看板仅返回最近 {shown} 张（库内共 {total} 张；更全检索用对话内 recall 命令）',
      'tabBadgeRunning': '{n} 个会话运行中',
      'tabBadgeMissing': '{n} 个工具未安装',
      'tabBadgeRedrill': '考核进行中',
      'tabBadgeRsi': '{n} 条提案待审',
      'ledgerCount': '共 {n} 条',
      // —— 题目详情页 ——
      'detailBack': '← 返回看板',
      'detailTitle': '题目详情',
      'detailMeta': '创建于 {t}',
      'detailModeLabel': '模式',
      'attemptsTitle': '解题时间线',
      'attemptsCount': '{n} 次尝试',
      'noAttempts': '暂无尝试记录',
      'attemptHit': '命中',
      'attemptMiss': '未命中',
      'lessonsForTitle': '本题经验',
      'tagsLabel': '标签',
      'detailFailed': '读取该题详情失败，请重试。',
      // —— 探测器 ——
      'detectorsTitle': '探测器命中',
      'noDetectors': '暂无探测器命中',
      'colDetector': '探测器',
      'colAttempts': '尝试',
      'colHits': '命中',
      'colHitRate': '命中率',
      'colPhase': '阶段',
      'noHitRate': '—',
      // —— 经验卡 ——
      'lessonsTitle': '经验卡',
      'noLessons': '暂无经验卡',
      'lessonDetailHint': '点击展开整卡详情：适用时机、经验全文、召回统计与 writeup 本体',
      'lessonDetailLoading': '读取经验卡详情…',
      'lessonDetailFailed': '读取经验卡详情失败，请重试。',
      'lessonDetailWhenToUse': '适用时机',
      'lessonDetailSnippet': '经验原文',
      'lessonDetailTags': '标签',
      'lessonDetailStats': '被召回 {hits} 次 · 计功 {ok} 次',
      'lessonDetailLastUsed': '最近使用 {t}',
      'lessonDetailSource': '来源题',
      'lessonDetailWriteup': 'writeup 本体',
      'lessonDetailNoBody': '无本地本体文件（远程源，只有摘要）',
      'lessonDetailNoWriteup': '非 writeup 来源（实战/人工确认沉淀）',
      'lessonBodyExpand': '展开全文',
      'lessonBodyCollapse': '收起正文',
      'lessonCopyPath': '复制文件路径',
      'lessonCopyPathDone': '已复制',
      // —— 知识体系（领域→题型两级，数据驱动）——
      'panelLangProbe': 'zh',
      'catUngrouped': '未归入领域',
      'taxonomyFromWriteupHint': '领域来自 engine/taxonomy.json：改数据文件即可扩展新领域（AI 安全等），零代码。',
      // —— 题库精炼（原训练场：用存量题库做闭环演练）——
      'tabRefinery': '题库精炼',
      'refineryTitle': '题库精炼',
      'refinerySub': '三个子功能共用全库选题与档案：知识精炼产出可信知识卡，知识效用报告呈现闭卷消融结果，未解题成果档案沉淀新知识与解题记录。',
      'refineryRoleNote': '分工：这里优化「题库 / 经验卡 / 探测器」；插件、对话预设等工装本身在「系统演进」。',

      // —— 批量重刷（2026-11-25 用户令：重解历史题→自验→记练→更优解法入库的自动化闭环）——
      'arenaDrillTitle': '未解题成果档案（原题续攻 → 知识与解题记录）',
      'arenaDrillSub': '从全库精准筛出未解题，批量续攻原题；逐题保存真实结果、可迁移知识与 writeup 指针，失败与原件缺失也留档。',
      'arenaDrillBtn': '建立成果档案并续攻（{n} 道）',
      'arenaDrillBusy': '正在建立成果档案…',
      'arenaDrillHint': '先在上方搜索、分类筛选并选择题；启动后新建快解会话，逐题续攻并写回知识与解题记录。',
      'arenaDrillFailed': '批量重刷派发失败：请查看下方信息',
      // —— 交叉重刷（k-fold 闭卷考核，2026-11-26）——
      'redrillTitle': '知识效用报告（k-fold 闭卷消融）',
      'redrillSub': '沿用既有 k-fold、匿名盲副本、私有裁判与审计逻辑，在现有题库上检验知识迁移效用；产物为可追溯的消融对比报告。',
      'redrillStartBtn': '生成知识效用报告',
      'redrillResumeBtn': '🔄 恢复/继续考核',
      'redrillBusy': '正在规划…',
      'redrillHint': '新开专用考核对话：盲副本已复制进工作区，agent 只能通过 redrill 工具与引擎交互（ctfpilot 工具锁定）；逐题 begin→fast-try/recall→自解→verify→record，折内全 record 后 fold-done',
      'redrillFailed': '交叉重刷动作失败：请查看下方信息',
      'redrillNoWsDir': '未找到 CTF-redrill-worker 工作区目录（稍后再试或检查工作区列表）',
      'redrillProgressFold': '折进度',
      'redrillPass': '通过',
      'redrillSuspicious': '待复核',
      'redrillColSlot': 'slot',
      'redrillColCat': '折/分类',
      'redrillColState': '状态',
      'redrillColVia': '记分路径',
      'redrillNoCampaign': '尚无考核记录：点上方按钮开始（从已解题池抽折）',
      'redrillPauseBtn': '⏸ 暂停',
      'redrillContinueBtn': '▶ 继续',
      'redrillAbortBtn': '⏹ 中止',
      'redrillAuditBtn': '🛡 审计本考核',
      'redrillAuditHint': '扫描考核会话事件流：答案串溯源 / 禁区路径 / 搜题解检测，发现直接进训练报告',
      'redrillFinalizeBtn': '📊 收尾出报告',
      'redrillDiagBtn': '🩺 诊断',
      'redrillDiagHint': '一键运维快照：引擎环境/state/沙箱/ops 日志尾部/最近错误 + Host 侧 staging 与注入事件',
      'redrillRecentErrors': '最近引擎错误',
      // —— 消融工作流（2026-12-01 题库精炼/系统演进重做：共用统一消融引擎）——
      'ablRefineryTitle': '知识精炼工作台',
      'ablRefinerySub': '为已解题目生成候选经验，经多轮消融与独立评价后再入库。',
      'ablEvolutionTitle': '演进工作台',
      'ablEvolutionSub': '为引擎、预设或插件创建实验档案；完成评测与复测后，再由人审采纳。',
      'ablStepPlan': '建档',
      'ablStepGen': '生成候选',
      'ablStepAblate': '消融测试',
      'ablStepEval': '评价',
      'ablStepVerdict': '判优采纳',
      'ablPickChallenge': '精炼目标（台账已解题）',
      'ablPickChallengePh': '搜索题目名…',
      'ablRounds': '消融轮数',
      'ablPickTarget': '演进目标',
      'ablTargetsFailed': '演进目标读取失败：',
      'ablTargetsStale': '目标列表刷新失败，当前显示上次结果：',
      'ablTargetsBadShape': '接口未返回 JSON 目标列表；请完全重启客户端，使新 Host 与面板同时生效。',
      'ablTargetsEmpty': '暂无已注册的演进目标，请检查引擎注册表后重试。',
      'ablSolvedEmpty': '未读取到已解题目：请先刷新看板，或在「知识库」确认题目台账可用。',
      'ablGoalHot': '热生效',
      'ablGoalWarm': '重启生效',
      'ablGoalFreeze': '会话复测题集（可选，选 1-3 道已解题）',
      'ablPromptLegend': '额外指示（可选）',
      'ablPromptPh': '给生成/创造/评价的额外提示词：侧重方向、风格、约束…（仅派发时随协议带给 agent）',
      'ablNewTrialBtn': '建立精炼档案',
      'ablNewEvolveBtn': '建立演进档案',
      'ablTrialEmpty': '还没有选中档案。点击「新建档案」开始，或展开「历史档案」继续已有实验。',
      'ablTrialLabel': '当前档案',
      'ablBtnGenRefine': '✨ 生成候选描述',
      'ablBtnGenEvolve': '✨ 派发创造模式',
      'ablBtnAblateNext': '⚡ 消融下个变体',
      'ablBtnAblateEngine': '⚙ 机器口径消融（eval-suite）',
      'ablBtnBench': '🧪 会话口径复测（apply+hold）',
      'ablBtnRelease': '⏏ 结束复测并还原',
      'ablBtnEval': '⚖️ 派发评价官',
      'ablBtnVerdict': '📊 判优',
      'ablBtnFinalize': '✅ 入库 champion',
      'ablBtnFinalizeConfirm': '⚠️ 确认写入生产知识库',
      'ablBtnAdopt': '✅ 采纳 champion',
      'ablBtnAdoptConfirm': '⚠️ 确认落盘（走 version-chain，可回滚）',
      'ablBtnRevert': '↩ 还原 incumbent',
      'ablBtnAbort': '中止档案',
      'ablColVid': '变体',
      'ablColDirection': '思路/意图',
      'ablColRuns': '运行',
      'ablColDur': '均耗时',
      'ablColTokens': 'tokens',
      'ablColSteps': '步数',
      'ablColCorrect': '正确',
      'ablColComplexity': '复杂度',
      'ablColScore': '综合分',
      'ablColVerdict': '判定',
      'ablFinalChampion': '🏆 champion',
      'ablFinalAlternate': '📁 备选（另思路）',
      'ablFinalDropped': '🗑 删除（纯表达）',
      'ablFinalRejected': '✗ 否决',
      'ablFinalHold': '…',
      'ablFinalMissing': '未过优势门',
      'ablFinalIncumbent': '现役基准',
      'ablRunProgress': '消融 {done}/{want}',
      'ablEvalProgress': '评价 {n}/{m}',
      'ablHintLabel': '阶段提示',
      'ablNoCandidates': '尚无候选（先点「生成候选」）',
      'ablDispatchOk': '✓ 已派发到新对话，agent 正在执行；完成后回来刷新看进度',
      'ablDispatchFailed': '派发失败：',
      'ablBusy': '处理中…',
      'ablBusyEngine': '机器口径消融进行中（每次 apply→eval-suite→rollback，可能几分钟）…',
      'ablVerdictNotes': '判优门：①全对（错答案/评价fail一票否决）②综合分比现役优 ≥3%（耗时0.35 · token0.30 · 步数0.20 · 复杂度0.15）③异思路转备选库、纯表达重复删除',
      'ablHoldNote': '变体已临时应用到生产位（复测期间生效）——测完记得「结束复测并还原」',
      'ablHistTitle': '历史档案（点击切换）',
      'ablNewArchive': '新建档案',
      'ablFlowLabel': '实验流程',
      'ablMoreControls': '全部运行控制',
      'ablMetricsFold': '指标与判优（{n}）',
      'ablHistoryFold': '历史档案（{n}）',
      'ablNoPrimary': '当前没有可推荐的下一步；可展开「全部运行控制」查看可用操作。',
      'ablSwarmTitle': '并行消融台',
      'ablSwarmSub': '每个格子都是独立会话与独立预算；失败只影响当前格，可单独重试。',
      'ablSwarmLimit': '同时运行',
      'ablSwarmStart': '并行启动 {n} 项',
      'ablSwarmStartOne': '启动',
      'ablSwarmRetry': '重试此运行',
      'ablSwarmOpenSession': '查看会话',
      'ablSwarmCancelQueue': '取消排队',
      'ablSwarmVariantLane': '变体 / 轮次',
      'ablSwarmActive': '{n} 条运行中',
      'ablSwarmQueuedCount': '{n} 条排队',
      'ablSwarmFailures': '{n} 条需处理',
      'ablSwarmPending': '待启动',
      'ablSwarmQueued': '排队中',
      'ablSwarmDispatching': '创建会话',
      'ablSwarmPreparing': '准备环境',
      'ablSwarmRunning': '运行中',
      'ablSwarmSettling': '复核收尾',
      'ablSwarmCompleted': '未通过 · 可重试',
      'ablSwarmSucceeded': '通过',
      'ablSwarmFailed': '已中止 · 可重试',
      'ablSwarmError': '启动失败',
      'ablSwarmNoStartable': '当前没有可启动或重试的运行；成功记录会保留，不会重复覆盖。',
      'ablSwarmBatchQueued': '已加入 {n} 条运行；最多同时运行 {limit} 条，其余排队，单条失败不会停止批次。',
      'ablSwarmSessionRequired': '无法创建独立会话，本条未派发（{err}）。请恢复会话/工作区服务后重试；不会降级复用当前会话。',
      'ablWizardTitleRefine': '新建精炼档案',
      'ablWizardTitleEvolve': '新建演进档案',
      'ablWizardClose': '关闭建档弹窗',
      'ablWizardProgress': '建档步骤，当前第 {step} 步，共 3 步',
      'ablWizardStepTarget': '选择对象',
      'ablWizardStepConfig': '实验配置',
      'ablWizardStepReview': '核对并创建',
      'ablWizardStepProgress': '第 {step} 步，共 3 步 · {label}',
      'ablWizardNextConfig': '下一步：实验配置',
      'ablWizardNextReview': '下一步：核对档案',
      'ablWizardBack': '上一步',
      'ablWizardCancel': '取消',
      'ablPickChallengeRequired': '请选择一道已解题。',
      'ablPickTargetRequired': '请选择一个演进目标。',
      'ablWizardReviewTarget': '实验对象',
      'ablWizardReviewFreeze': '会话复测题集',
      'ablWizardReviewPrompt': '额外指示',
      'ablWizardFreezeEmpty': '不使用',
      'ablWizardPromptSet': '已填写',
      'ablWizardPromptEmpty': '未填写',
      'ablWizardCreateNote': '仅创建档案，不会自动派发任务。创建后返回工作台，由你明确启动下一步。',
      'ablNeedTrial': '还没有档案：先建档',
      'ablFreezeNone': '未设',
      'ablGateLegend': '判优门：快优先（耗时/tokens/步数/复杂度加权）+ 准确率一票否决',
      'ablSegRefine': '知识精炼',
      'ablSegRedrill': '知识效用报告',
      'ablSegDrill': '未解题成果档案',
      'ablSegBench': '演进工作台',
      'ablSegRsi': 'RSI 提案流',
      'ablSegResearch': '研究队列',
      'ablSegOps': '工装体检',
      'pickerSearchPh': '搜索题名、分类、通道或摘要…',
      'pickerSearch': '搜索',
      'pickerCategory': '题目分类',
      'pickerSort': '排序方式',
      'pickerSortRecent': '最近记录优先',
      'pickerSortName': '按题名',
      'pickerSortCategory': '按分类',
      'pickerScope': '全库 {total} 道 · 当前筛选 {matched} 道',
      'pickerSelected': '已选 {n} 道',
      'pickerSelectPage': '选择本页',
      'pickerSelectFiltered': '选择全部筛选结果（{n}）',
      'pickerClear': '清空选择',
      'pickerRemove': '点击移除该题',
      'pickerEmpty': '当前筛选没有题目；可更换关键词或分类。',
      'pickerPrev': '上一页',
      'pickerNext': '下一页',
      'pickerPage': '第 {page}/{pages} 页',
      'archiveShelfTitle': '{product} · 历史档案（{n}）',
      'archiveDrillCounts': '已解 {solved} · 已报 {reported}/{total} · 知识 {knowledge}',
      'archiveRedrillCounts': '通过 {pass}/{total}',
      'drillSelectionRequired': '请先从未解题全库中选择至少一道题。',
      'drillArchiveDetail': '未解题成果档案详情',
      'drillArchiveProducts': '产物：解题记录 · 可复用知识 · writeup',
      'drillSolutionRecord': '解题记录',
      'drillKnowledgeArtifact': '知识产物',
      'drillArchiveEmpty': '该档案尚无逐题上报；启动会话后这里会显示真实产物。',
      'redrillSelectionNote': '选题只限定本次 campaign 范围；不选择则沿用原全题库分折。k-fold、闭卷、判分和 Agent 编排均不变。',
      'redrillArchiveDetail': '知识效用历史档案',
      'redrillArchiveProducts': '产物：闭卷消融对比报告与审计记录',
      'redrillArchiveSummary': '通过 {pass}/{total} 个 slot · {folds} 折',
      'ablEnvironmentLine': '实验环境：知识快照 {hash} · 轨迹 {trajectory} · 生产采纳需人审',
      'ablPairedEvidence': '{n} 个配对 · 证据级别 {level}',
      'ablEvidenceNote': '证据口径：按题与轮次配对并计算 bootstrap 区间；少于 5 个配对只是探索信号，不能视为稳定提升。候选保留分支档案，生产采纳仍需人审和留出复核。',
      // —— 系统演进：工装诊断 + 研究队列 + RSI 提案流（第六标签）——
      'tabEvolution': '系统演进',
      'evolutionTitle': '系统演进',
      'evolutionSub': '演进工装本身：插件与对话预设的健康诊断，研究队列与 RSI 提案的人审采纳。',
      'evolutionRoleNote': '分工：题库、经验卡与探测器的优化在「题库精炼」；这里只管插件 / 预设 / 运行时接线。',
      'opsTitle': '工装体检',
      'opsSub': '只读诊断：引擎 / 解释器 / 账本 / 预设 / 日志一屏看清；输出可直接交给 AI 运维。',
      'opsBtnDoctor': '一键体检',
      'opsBtnLogs': '错误日志',
      'opsBtnPreset': '检查解题预设',
      'opsBtnCopy': '复制原始结果',
      'opsCopied': '已复制',
      'opsEmpty': '点上方按钮运行一次只读诊断；先看结论，需要排查时再展开原始输出。',
      'opsBusy': '诊断中…',
      'opsFailed': '诊断失败：',
      'opsDoctorHint': '检查引擎目录、Python、账本、网关、预设与最近错误；只读，不会自动修复。',
      'opsLogHint': '读取 ctfpilot-errors.log 尾部；完整机器可读事件在 ctfpilot-ops.log。',
      'opsPresetHint': '只读定位预设未注册、组合损坏、解析失败或当前会话锁定；不会切换或改写预设。',
      'opsRaw': '查看原始诊断输出',
      'opsRunError': '诊断执行失败',
      'opsRunErrorSub': '未获得可读的诊断结果。请展开原始输出排查后重试；面板不会自动修复或修改配置。',
      'opsDoctorPass': '体检通过：未发现失败项',
      'opsDoctorWarn': '体检完成：通过，但有警告',
      'opsDoctorFail': '体检未通过：有项目需要处理',
      'opsDoctorError': '体检结果无法识别',
      'opsDoctorNote': '这是只读检查，不会自动修复或改写预设。失败项与警告已优先列出。',
      'opsTerminalNote': '输出包含 waiting for terminals：这是外部终端服务依赖尚未就绪，不等同于题库或 Python 引擎损坏；请恢复对应终端连接后复查。',
      'opsPresetPass': '预设检查通过：三个 CTF 预设均可解析',
      'opsPresetFail': '预设检查发现问题',
      'opsPresetNote': '用于定位预设未注册、组合损坏、解析失败或会话锁定；只读，不会自动切换或改写预设。',
      'opsLogsWithErrors': '已读取日志：发现错误记录',
      'opsLogsEmpty': '已读取日志：暂无错误记录',
      'opsLogsNote': '这里展示历史错误尾部，不代表当前所有功能都失败。请结合时间与命令定位，原始日志默认折叠。',
      'researchTitle': '知识研究队列',
      'researchSub': '把论文、开源项目或实验假设先放进待验证队列：两条证据指针且草稿通过结构校验后，才放行入库路由。',
      'researchHowTitle': '它解决什么问题',
      'researchHow': '先沉淀候选机制与证据，避免未经本域复现就改生产库。队列不会自动联网抓取，也不会自动修改题库或引擎。',
      'researchStep1': '添加专题：在对话中给出论文、项目或假设，让助手执行 /ctf-research add。',
      'researchStep2': '补证据与草稿：登记本地文件、URL 或 writeup 指针，至少两条，并填好自动生成的研究草稿。',
      'researchStep3': '校验后入库：运行 /ctf-research ingest 做双门校验，再按输出命令人工学习并重建知识库。',
      'researchEmpty': '暂无专题。可在对话中发送：“把这篇论文加入 CTFPilot 研究队列，先只做资料调研，不改生产库”，并附上链接。',
      'researchEvidence': '证据',
      'researchStQueued': '排队中',
      'researchStDrafting': '草拟中',
      'researchStReady': '待入库',
      'researchStIngested': '已入库',
      'rsiTitle': 'RSI 提案流',
      'rsiSub': '引擎提案待人审：采纳后强制跑 eval-suite 回归',
      'rsiEmpty': '暂无提案：触发一次 rsi cycle 让引擎生成新提案',
      'rsiBtnApprove': '批准',
      'rsiBtnReject': '驳回',
      'rsiBtnAdopt': '采纳',
      'rsiAdoptedNote': '已采纳：按纪律请在终端运行 eval-suite 验证（强制）',
      'rsiDecisionOk': '决策已记入提案台账，列表已刷新',
      'rsiDecisionFailed': '决策失败：请查看下方引擎返回的信息并重试',
      'rsiStProposed': '提案中',
      'rsiStApproved': '已批准',
      'rsiStAdopted': '已采纳',
      'rsiStRejected': '已驳回',
      // —— 状态面 ——
      'loadingState': '正在读取引擎数据…',
      'errorState': '引擎数据暂时不可用（请确认引擎目录配置正确）',
      'retry': '重试',
      'emptyState': '暂无数据',
      // —— 提交确认卡 ——
      'cardTitleFallback': '提交确认',
      'cardHint': '将以下 Flag 记录到 CTFPilot 引擎账本',
      'submitConfirm': '确认提交并记账',
      'skip': '暂不处理',
      'submittingStatus': '正在记录到引擎…',
      'recordedStatus': '已确认：已把 Flag 记入引擎账本',
      'recordedDetail': '已确认提交：{flag}（{category}）已记入引擎账本。',
      'retryAfterFail': '重试',
      'submitFailed': '提交失败：无法把该 Flag 记入引擎账本。',
      'cardNoSession': '打开任意会话后可确认提交',
      'recordedByOther': '已在另一处确认提交',
      // —— 三界面：解题表单 / 正在解题状态板 / 工具管理 ——
      'modeQuick': '快解',
      'modeDeep': '深度解析',
      'modeQuickHint': '优先速度，先尝试已知打法',
      'modeDeepHint': '深入分析，调用完整工具链',
      'formEyebrow': 'CTFPILOT · 新建任务',
      'formTitle': '开始解题',
      'formSub': '填写标题和网址即可开题；题面与附件可稍后补充。',
      'formName': '题目标题',
      'formNameRule': '用于会话命名',
      'formNamePh': '如：NSSCTF · BabyRSA',
      'formUrl': '题目网址（即授权靶机地址）',
      'formUrlRule': '标题 + 网址即可启动；仅填写已授权目标',
      'formUrlPh': 'https://… 或 http://IP:端口',
      'formMode': '解题模式',
      'formBody': '题面',
      'formBodyRule': '可选',
      'formBodyPh': '粘贴题目描述、已知条件或关键线索…',
      'formAttach': '附件 / 题目目录',
      'formAttachHint': '支持拖入文件或粘贴多个路径',
      'formAttachPh': '粘贴路径，多个路径用 ; 或换行分隔',
      'formAttachPick': '选择目录',
      'formRouteTitle': '任务路由',
      'formRouteLocal': '本地附件：先验证真实题目目录，再走本地证据链。',
      'formRouteRemote': '远程靶标：直接对授权目标取证，不调用本地 solve。',
      'formRouteHybrid': '混合任务：本地附件与远程目标分别取证，再关联证据。',
      'formRouteUnresolved': '路由待明确：填写题目网址或附件后自动识别；不会扫描磁盘猜题。',
      'formRouteDeepHint': '当前为快解；如需 Web 或远程交互能力，建议手动选择「深度解析」。仅提示，不会自动切换。',
      'formCat': '题型',
      'formCatNone': '请选择题型',
      'formFlagFormat': '赛事 Flag 格式（可选）',
      'formFlagFormatHint': '仅约束本题的候选识别，不代表平台确认；留空前缀则使用通用默认识别。',
      'formFlagPrefix': '赛事前缀',
      'formFlagPrefixPh': '如 CTF2、FLAG-',
      'formFlagBody': '正文类型',
      'formFlagBodyAny': '任意非空白',
      'formFlagBodyHex': '十六进制',
      'formFlagBodyAlnum': '字母数字 / _ / -',
      'formFlagWrap': '包裹方式',
      'formFlagWrapNone': '无包裹',
      'formFlagLength': '正文长度（可选）',
      'formFlagLengthPh': '如 36 或 8-64',
      'formFlagPrefixRequired': '自定义正文、包裹或长度前，请先填写赛事前缀。',
      'formFlagPrefixInvalid': '赛事前缀需为 1—64 个非空白字符，且不能包含包裹符号。',
      'formFlagLengthInvalid': '正文长度需为 1—256 的整数或 min-max 区间。',
      'formFlagUuidLength': 'UUID 正文固定为 36 字符，长度只能填 36 或留空。',
      'formFlagNoneAny': '无包裹格式不能配合任意正文，请选择 UUID、十六进制或字母数字。',
      'formSessionNote': '将在 CTF-worker 中新建对话',
      'formStart': '开始解题',
      'formStartBusy': '正在创建对话并启动…',
      'formShortWarn': '题面很短且没有附件，可能无法有效解题。仍要开始吗？',
      'formShortGo': '仍要开始',
      'formShortCancel': '返回修改',
      'formStarted': '已开始解题，可前往「正在解题」查看进度。',
      'formNeedInput': '请填写题目标题、题目网址、题面或附件路径中的至少一项。',
      'formRenameFail': '对话已创建，但按题目标题重命名失败：{err}',
      'formNoSession': '请先打开任意一个对话，再开始解题。',
      'formNoBridge': '当前客户端缺少会话工厂服务，无法自动开会话：请复制下方提示词，直接粘贴到对话框发送。',
      'formStartFail': '开启会话失败：检查客户端状态后重试，或直接复制下方提示词手动发送。',
      'formWsFallback': '新建工作区未成功，已降级为在当前对话继续（{err}）。',
      'formWsNoService': '客户端未提供会话服务（sessions），已降级为在当前对话继续。',
      'formWsReuse': '自动建目录未成，已用既有工作区「{name}」新建对话（原因：{err}）。',
      'formWsWorkerReused': '（已复用固定工作区 CTF-worker 新建对话）',
      'formManualHint': '（以下提示词也已尝试复制到剪贴板，如未生效请手动复制。）',
      'formClipboardFail': '剪贴板不可用：请手动复制上方文本发送。',
      'solvingTab': '正在解题',
      'solvingTabSub': '各会话的解题状态快照；点卡片跳转到对应对话',
      'solvingCandidateRule': '候选规则：{value}',
      'solvingCandidateRuleError': '候选规则错误：{reason}',
      // —— 引擎健康与待补战绩（0.4.3 可发现性整改）——
      'statusEngineOk': '引擎 ✓',
      'statusEngineBad': '引擎 ✗',
      'statusEngineWait': '引擎…',
      'statusEngineTitle': '本地引擎与 Python 运行时：✗ = 引擎链路不可用（看板拉不到数据）。点击去系统演进 → 工装体检看逐项诊断。',
      'statusPendingBadge': '待补 {n}',
      'statusPendingTitle': '{n} 条已确认战绩在引擎不可用期间安全暂存，引擎恢复后自动补记账。点击查看「正在解题」标签。',
      'helpBtn': '帮助',
      'helpTitle': '操作与命令速查',
      'helpSub': '每个功能都有面板按钮；斜杠命令是对话框里的等效入口（输入 / 触发联想）。',
      'helpClose': '关闭',
      'helpColScene': '你要做什么',
      'helpColWhere': '面板哪里点',
      'helpColCmd': '对话框命令（等效）',
      'helpGroupSolving': '解题流程',
      'helpGroupSolvingSub': '从发起一题到战绩落账的完整闭环，全部有按钮',
      'helpGroupRefinery': '题库精炼与考核（题库资产侧）',
      'helpGroupEvolution': '系统演进与运维（插装/运行时侧）',
      'helpGroupHost': 'Host 内部命令（面板自动调用，无需手敲）',
      'helpLangProbe': 'zh',
      // —— 待补战绩卡片（正在解题 tab）——
      'pwTitle': '待补战绩（{n} 条）',
      'pwSubOk': '引擎已恢复，正在自动补记账——本条结束后战绩计入台账，请勿重复记录。',
      'pwSubBad': '引擎暂不可用期间你确认的战绩已安全暂存（一条不丢），引擎恢复后自动补记账；修复指引见「系统演进 → 工装体检」。',
      'pwItemStuck': '已达重试上限，需人工重放',
      'pwItemAttempts': '已重试 {n} 次',
      'pwRetryNow': '立即补记账',
      'pwRetryBusy': '补记账中…',
      'pwGoDoctor': '去体检',
      'pwNone': '暂无待补战绩。',
      // —— 题库精炼：只读质量检查（不会重置基线）——
      'arenaEvalTitle': '题库质量检查',
      'arenaEvalSub': '检查题库能否正常自检、检索是否退化、知识卡是否意外减少或丢失识别信号。与批量重刷无关，也不会自动修改题库或重对齐基线。',
      'arenaEvalBtn': '检查题库质量',
      'arenaEvalBusy': '正在检查题库质量…',
      'arenaEvalHint': '改动知识卡、检索逻辑或探测器后运行。通常需 1~3 分钟；只读检查，不带 --save-baseline，不会重置基线。',
      'arenaEvalPass': '检查通过：未发现阻断性回归',
      'arenaEvalFail': '检查未通过：请先处理下列项目',
      'arenaEvalError': '检查执行失败：未获得有效门禁结论',
      'arenaEvalPassSub': '引擎结论为 PASS。本次仅检查，没有修改题库或基线。',
      'arenaEvalFailSub': '引擎结论保持 FAIL；请先修复失败项再复查。本次没有重置基线。',
      'arenaEvalErrorSub': '命令没有正常完成，或输出中缺少 RESULT: PASS/FAIL。请展开原始输出排查。',
      'arenaEvalRaw': '查看原始引擎输出',
      'arenaEvalEmpty': '尚未运行检查。修改题库后建议运行一次；FAIL 不代表界面崩溃，而是质量门禁未满足。',
      'solvingRefresh': '刷新快照',
      'solvingEmpty': '暂无在解题的会话：用主面板的「开始解题」标签发起一题即可。',
      'solvingRunning': '运行中',
      'solvingStarting': '启动中',
      'solvingStartingStep': '起环境中…',
      'solvingIdle': '本轮已结束',
      'solvingTelemetry': '解题运行状态',
      'solvingRoute': '路由：{value}',
      'solvingPhase': '阶段：{value}',
      'solvingCallCount': '工具调用 {n}',
      'solvingProgressSeq': '进度游标 {n}',
      'solvingCheckpoint': '检查点：{value}',
      'solvingStopReason': '停止原因：{reason}',
      'routeLocal': '本地附件',
      'routeRemote': '远程靶标',
      'routeHybrid': '混合任务',
      'routeUnresolved': '待明确',
      'phaseExploring': '探索中',
      'phaseSuspended': '已暂停',
      'phaseCandidate': '待平台验证',
      'phaseLocalDerived': '本地已产出',
      'phasePlatformAccepted': '平台已确认',
      'checkpointNone': '未生成',
      'checkpointReady': '可恢复',
      'checkpointUnavailable': '不可用',
      'checkpointError': '读取失败',
      'solvingFlagsTitle': '候选 flag（未经平台验证）',
      'solvingNoFlags': '暂未发现候选',
      'solvingFlagsHint': '复制后到题目平台提交；确认正确后再点「已解出」。',
      'flagCopy': '复制',
      'flagCopied': '已复制',
      'flagCopyFail': '复制失败，请选中候选值手动复制。',
      'confirmedFlagLabel': '平台验证正确的 flag',
      'confirmedFlagPick': '请选择正确候选',
      'confirmedFlagManual': '输入平台已接受的 flag',
      'solvedNeedFlag': '请先选择或输入平台验证正确的 flag。',
      'btnSolved': '已解出',
      'btnUnsolved': '未解出',
      'startFailedBadge': '启动失败',
      'solvedQNote': '终止当前轮；自动记实战台账，writeup 和知识固化在后续复盘回合执行，不阻塞下一题。',
      'unsolvedQNote': '在同一会话开新回合继续解题：上下文与进度全部保留，可换策略再攻（不迁移、不重开对话）。',
      'unsolvedWhileRunning': '对话进行中，不能标记未解出——本轮结束后再点。',
      'unsolvedWorkspaceRestoreFail': '固定工作区目录恢复失败（{dir}）：{err}',
      'solvedMarked': '已标记解出：活动轮已终止，writeup 与知识复盘已排队。',
      'solvingLedger': '实战台账：{value}',
      'solvingLearning': '知识复盘：{value}',
      'solvingLearningError': '复盘状态读取：{reason}',
      'ledgerUnrecorded': '未记录',
      'ledgerRecorded': '已记录',
      'ledgerPending': '待补记',
      'ledgerFailed': '记录失败',
      'learningNotStarted': '未开始',
      'learningWriteupPending': 'writeup 编写中',
      'learningLearnPending': '经验学习进行中',
      'learningRebuildPending': '索引重建待完成',
      'learningOutsideSource': 'writeup 不在知识源目录',
      'learningRecordPending': '等待实战记账',
      'learningReady': '四项证据齐全，已生效',
      'learningTimeout': '复盘状态跟踪已超时；最后阶段保留，可用 learning-status 重查。',
      'unsolvedContinueQueued': '已标记未解出：已在同一会话开新回合继续解题（上下文与进度保留）。',
      'jumpHint': '跳转到该对话',
      'solvingDelHint': '删除这条解题记录',
      'confirmAction': '确认执行',
      'tabSolve': '开始解题',
      'tabTools': '工具管理',
      'toolsTitle': 'CTF 工具管理',
      'toolsSub': '常用解题工具的健康快检与装/更/卸；「一键安装」把全部未装工具合并进一个新对话串行装完；条目常驻，卸载后只回到「安装」态。',
      'toolsStatus': '一键快检',
      'toolsInstallAll': '一键安装',
      'toolsInstallAllCount': '一键安装（{n} 个未装）',
      'toolsInstallAllHint': '新开一个对话，把所有未安装工具的安装请求一次性交给该对话的 agent 按清单串行安装（缺装集以 Host 快检为准）',
      'toolsStOk': '可用',
      'toolsStMissing': '未安装',
      'toolsActInstall': '安装',
      'toolsActUpdate': '更新',
      'toolsActUninstall': '卸载',
      'toolsBusy': '处理中…',
      'toolsProbing': '正在检测缺装工具（首次探测约数秒）…',
      'toolsInjecting': '正在把安装请求注入新对话…',
      'toolsResult': '最近结果：',
      'toolsAllOk': '全部工具就绪。',
      'toolsStatusDone': '快检完成。',
      'toolColName': '工具',
      'toolColKind': '类型',
      'toolColState': '状态',
      'toolColActs': '操作',
      'kindMirror': '系统包',
      'kindPip': 'Python',
      'kindMcp': 'MCP',
    }

    /** 英文副语言字典（与 zh 键集完全一致）。 */
    const en = {
      'sidePanelLabel': 'CTFPilot',
      'panelTitle': 'CTFPilot Solving Workbench',
      'panelSub': 'Library, experience and harness in one place; the local engine runs offline with SQLite memory',
      'refresh': 'Refresh',
      'refreshing': 'Refreshing…',
      'totalChalls': 'Practiced',
      'totalChallsTitle': 'Distinct challenges actually attempted (deduped by name): re-solves count once; writeup-only entries excluded',
      'solved': 'Solved',
      'rate': 'Solve rate',
      'rateTitle': 'Solved ÷ practiced',
      'lessons': 'Lessons',
      'unitChalls': '',
      // —— Channels / failure profile (engine signals) ——
      'attemptsTotal': 'Engine attempts',
      'attemptsTotalTitle': 'All engine attempts in history: batch re-drills, closed-book exams and self-improvement runs included — not your manual actions',
      'unitAttempts': '',
      'modesTitle': 'Solve Channels',
      'noModes': 'No channel data yet',
      'errorsTitle': 'Failure Profile',
      'noErrors': 'No failures recorded (all attempts succeeded)',
      'errClasses': '{n} classes total',
      'colErrClass': 'Cause',
      'colErrCount': 'Occurrences',
      'colErrShare': 'Share',
      'errClassTitle': 'Hover for the raw class name; semantic:* classes are actionable signals the engine itself judges',
      'ledgerTitle': 'Challenge Ledger',
      'searchPlaceholder': 'Search challenge / category / flag…',
      'noLedgerMatch': 'No matching challenges',
      'colCat': 'Category',
      'colMode': 'Channel',
      'unsolvedMark': 'open',
      'filterAll': 'All categories',
      'showLearned': 'Show study-only',
      'learnBadge': 'Study-only',
      'learnOnlyTitle': 'Learned from a writeup only, never actually solved: excluded from KPI/category stats, hidden by default',
      'noChallenges': 'No challenges yet',
      'exportCsv': 'Export CSV',
      'exportCsvTitle': 'Export the current filtered rows as an Excel-ready CSV (UTF-8 with BOM)',
      'exportCsvDone': 'Exported {n} rows to downloads',
      'exportCsvUnsupported': 'File download unavailable here; use the recall command in a conversation instead',
      'ledgerShownNote': 'Dashboard returns the latest {shown} only ({total} practiced in the library; older rows still live in the engine — use recall)',
      // —— Knowledge (merged overview / ledger / detectors / lessons) ——
      'tabKnowledge': 'Knowledge',
      'knowledgeTitle': 'Knowledge',
      'knowledgeSub': 'Challenges, lesson cards and detector hits — all solving memory in one place',
      'knowledgeTabChalls': 'Challenges',
      'knowledgeTabLessons': 'Lessons',
      'knowledgeTabObserve': 'Engine Signals',
      'knowledgeLessonsSub': 'Search past lessons by technique / category / source',
      'lessonSearchPh': 'Search lesson / technique / category / source…',
      'lessonsCount': '{n} cards',
      'noLessonsMatch': 'No matching lessons',
      'knowledgeObserveSub': 'Engine internals: who solved what, failure attribution and technique hit rates — use them to judge library quality and the next re-drill direction',
      'obsDetectorsSub': 'Attempts/hits = how often the technique ran/solved across engine history: high hit rate → one-shot territory now; zero hits → detector ready but never fed such a challenge',
      'obsErrorsSub': 'Automatic attribution of failed attempts (hover for the raw class; share is of all failed attempts)',
      'obsModesSub': 'The channel each challenge last ran through (share by challenges, not attempts)',
      'copyDiag': 'Copy diagnostics',
      'copyDiagTitle': 'Summarize stats/channels/failures into one text block for AI or maintainers',
      'copyDiagDone': 'Diagnostics copied (paste anywhere)',
      'copyDiagFail': 'Copy failed: select the text manually',
      'lessonsShownNote': 'Dashboard returns the latest {shown} cards only ({total} in library; use recall for full retrieval)',
      'tabBadgeRunning': '{n} sessions running',
      'tabBadgeMissing': '{n} tools missing',
      'tabBadgeRedrill': 'exam running',
      'tabBadgeRsi': '{n} proposals pending',
      'ledgerCount': '{n} total',
      // —— 题目详情页 ——
      'detailBack': '← Back to board',
      'detailTitle': 'Challenge Detail',
      'detailMeta': 'Created {t}',
      'detailModeLabel': 'Mode',
      'attemptsTitle': 'Solve Timeline',
      'attemptsCount': '{n} attempts',
      'noAttempts': 'No attempts recorded',
      'attemptHit': 'hit',
      'attemptMiss': 'miss',
      'lessonsForTitle': 'Lessons from this challenge',
      'tagsLabel': 'Tags',
      'detailFailed': 'Failed to load this challenge detail. Please retry.',
      'detectorsTitle': 'Detector Hits',
      'noDetectors': 'No detector hits yet',
      'colDetector': 'Detector',
      'colAttempts': 'Attempts',
      'colHits': 'Hits',
      'colHitRate': 'Hit rate',
      'colPhase': 'Phase',
      'noHitRate': '—',
      'lessonsTitle': 'Lesson Cards',
      'noLessons': 'No lesson cards yet',
      'lessonDetailHint': 'Click to expand: when-to-use, full text, recall stats and the writeup body',
      'lessonDetailLoading': 'Loading lesson detail…',
      'lessonDetailFailed': 'Failed to load this lesson card. Please retry.',
      'lessonDetailWhenToUse': 'When to use',
      'lessonDetailSnippet': 'Full lesson text',
      'lessonDetailTags': 'Tags',
      'lessonDetailStats': 'Recalled {hits} times · {ok} successes',
      'lessonDetailLastUsed': 'Last used {t}',
      'lessonDetailSource': 'Source challenge',
      'lessonDetailWriteup': 'Writeup body',
      'lessonDetailNoBody': 'no local body file (remote source, digest only)',
      'lessonDetailNoWriteup': 'Not from a writeup (real-solve / manual confirm)',
      'lessonBodyExpand': 'Show full text',
      'lessonBodyCollapse': 'Collapse body',
      'lessonCopyPath': 'Copy file path',
      'lessonCopyPathDone': 'Copied',
      // —— Knowledge taxonomy (domain → category, data-driven) ——
      'panelLangProbe': 'en',
      'catUngrouped': 'Other categories',
      'taxonomyFromWriteupHint': 'Domains come from engine/taxonomy.json: add a future domain (AI security etc.) by editing data only — no code changes.',
      // —— Library refinery (formerly Training: closed-loop practice over the existing library) ——
      'tabRefinery': 'Library Refinery',
      'refineryTitle': 'Library Refinery',
      'refinerySub': 'Three product-oriented workflows share full-library selection and archives: trusted lesson cards, knowledge-utility reports, and new solution/knowledge records for unsolved challenges.',
      'refineryRoleNote': 'Division of labour: this tab refines challenges / lesson cards / detectors; plugin, presets and runtime wiring live in System Evolution.',
      // —— k-fold closed-book redrill (2026-11-26) ——
      'redrillTitle': 'Knowledge Utility Report (k-fold closed-book ablation)',
      'redrillSub': 'Keeps the existing k-fold, blind-copy, private-verifier and audit logic to measure knowledge transfer on the current library; the product is a traceable ablation report.',
      'redrillStartBtn': 'Generate utility report',
      'redrillResumeBtn': '🔄 Resume / continue exam',
      'redrillBusy': 'Planning…',
      'redrillHint': 'Open a dedicated exam chat: blind copies staged into the workspace, the agent talks to the engine ONLY through the redrill tool (raw ctfpilot locked); per slot begin → fast-try/recall → own analysis → verify → record; fold-done closes the fold',
      'redrillFailed': 'Cross re-drill action failed: see below',
      'redrillNoWsDir': 'CTF-redrill-worker workspace dir not found (retry or check the workspace list)',
      'redrillProgressFold': 'Fold progress',
      'redrillPass': 'Passed',
      'redrillSuspicious': 'Suspicious',
      'redrillColSlot': 'slot',
      'redrillColCat': 'fold/cat',
      'redrillColState': 'state',
      'redrillColVia': 'via',
      'redrillNoCampaign': 'No campaign yet: press the button above (folds draw from the solved pool)',
      'redrillPauseBtn': '⏸ Pause',
      'redrillContinueBtn': '▶ Continue',
      'redrillAbortBtn': '⏹ Abort',
      'redrillAuditBtn': '🛡 Audit campaign',
      'redrillAuditHint': 'Scan the exam session event stream: ground-truth provenance / banned paths / solution search; findings land in the training report',
      'redrillFinalizeBtn': '📊 Finalize + report',
      'redrillDiagBtn': '🩺 Diagnose',
      'redrillDiagHint': 'One-shot ops snapshot: engine env/state/sandbox/ops-log tail/recent errors + host-side staging & injection events',
      'redrillRecentErrors': 'recent engine errors',
      // —— Ablation workflow (2026-12-01 refinery/evolution rebuild)——
      'ablRefineryTitle': 'Knowledge Refinery',
      'ablRefinerySub': 'Generate candidate lessons for solved challenges, then admit them only after repeated ablation and independent review.',
      'ablEvolutionTitle': 'Evolution Bench',
      'ablEvolutionSub': 'Create an experiment for the engine, presets, or plugin. Human review happens only after evaluation and re-testing.',
      'ablStepPlan': 'Plan',
      'ablStepGen': 'Generate',
      'ablStepAblate': 'Ablate',
      'ablStepEval': 'Evaluate',
      'ablStepVerdict': 'Verdict',
      'ablPickChallenge': 'Refinery target (solved in ledger)',
      'ablPickChallengePh': 'search challenge name…',
      'ablRounds': 'ablation rounds',
      'ablPickTarget': 'Evolution target',
      'ablTargetsFailed': 'Could not load evolution targets: ',
      'ablTargetsStale': 'Target refresh failed; showing the last result: ',
      'ablTargetsBadShape': 'The command did not return a JSON target list. Fully restart the client so the new Host and panel load together.',
      'ablTargetsEmpty': 'No evolution targets are registered. Check the engine registry and retry.',
      'ablSolvedEmpty': 'No solved challenges were loaded. Refresh the dashboard or check the challenge ledger in Knowledge.',
      'ablGoalHot': 'hot',
      'ablGoalWarm': 'restart to apply',
      'ablGoalFreeze': 'Session re-test set (optional, 1-3 solved challenges)',
      'ablPromptLegend': 'Extra instructions (optional)',
      'ablPromptPh': 'Extra prompt for gen/create/evaluate agents: focus, style, constraints… (delivered with the dispatch protocol only)',
      'ablNewTrialBtn': 'Create refinery trial',
      'ablNewEvolveBtn': 'Create evolution trial',
      'ablTrialEmpty': 'No trial is selected. Create a new trial or expand Past trials to continue an existing experiment.',
      'ablTrialLabel': 'Active trial',
      'ablBtnGenRefine': '✨ Generate candidates',
      'ablBtnGenEvolve': '✨ Dispatch create mode',
      'ablBtnAblateNext': '⚡ Ablate next variant',
      'ablBtnAblateEngine': '⚙ Engine ablation (eval-suite)',
      'ablBtnBench': '🧪 Session re-test (apply+hold)',
      'ablBtnRelease': '⏏ Finish & rollback',
      'ablBtnEval': '⚖️ Dispatch evaluator',
      'ablBtnVerdict': '📊 Verdict',
      'ablBtnFinalize': '✅ Land champion',
      'ablBtnFinalizeConfirm': '⚠️ Confirm production write',
      'ablBtnAdopt': '✅ Adopt champion',
      'ablBtnAdoptConfirm': '⚠️ Confirm adoption (version-chain)',
      'ablBtnRevert': '↩ Restore incumbent',
      'ablBtnAbort': 'Abort trial',
      'ablColVid': 'vid',
      'ablColDirection': 'direction/intent',
      'ablColRuns': 'runs',
      'ablColDur': 'avg time',
      'ablColTokens': 'tokens',
      'ablColSteps': 'steps',
      'ablColCorrect': 'correct',
      'ablColComplexity': 'complexity',
      'ablColScore': 'score',
      'ablColVerdict': 'verdict',
      'ablFinalChampion': '🏆 champion',
      'ablFinalAlternate': '📁 alternate',
      'ablFinalDropped': '🗑 dropped',
      'ablFinalRejected': '✗ rejected',
      'ablFinalHold': '…',
      'ablFinalMissing': 'below margin',
      'ablFinalIncumbent': 'incumbent',
      'ablRunProgress': 'ablation {done}/{want}',
      'ablEvalProgress': 'evaluated {n}/{m}',
      'ablHintLabel': 'stage hint',
      'ablNoCandidates': 'No candidates yet (generate first)',
      'ablDispatchOk': '✓ Dispatched to a new conversation; the agent is working — come back and refresh',
      'ablDispatchFailed': 'Dispatch failed: ',
      'ablBusy': 'Working…',
      'ablBusyEngine': 'Engine ablation in progress (apply→eval-suite→rollback per candidate; may take minutes)…',
      'ablVerdictNotes': 'Gates: ① all-correct (wrong answers / evaluator fail are hard vetoes) ② score ≥3% better than incumbent (time .35 · tokens .30 · steps .20 · complexity .15) ③ different-direction losers to the alternate library, expression-only dupes dropped',
      'ablHoldNote': 'Variant temporarily applied to production for the re-test — remember to finish & rollback afterwards',
      'ablHistTitle': 'Past trials (click to switch)',
      'ablNewArchive': 'New trial',
      'ablFlowLabel': 'Experiment workflow',
      'ablMoreControls': 'All run controls',
      'ablMetricsFold': 'Metrics and verdict ({n})',
      'ablHistoryFold': 'Past trials ({n})',
      'ablNoPrimary': 'No recommended next action. Expand All run controls to review available operations.',
      'ablSwarmTitle': 'Parallel ablation bench',
      'ablSwarmSub': 'Every cell owns a session and budget. A failure stays in its cell and can be retried independently.',
      'ablSwarmLimit': 'Concurrent runs',
      'ablSwarmStart': 'Start {n} in parallel',
      'ablSwarmStartOne': 'Start',
      'ablSwarmRetry': 'Retry this run',
      'ablSwarmOpenSession': 'Open session',
      'ablSwarmCancelQueue': 'Remove from queue',
      'ablSwarmVariantLane': 'Variant / round',
      'ablSwarmActive': '{n} running',
      'ablSwarmQueuedCount': '{n} queued',
      'ablSwarmFailures': '{n} need attention',
      'ablSwarmPending': 'Ready',
      'ablSwarmQueued': 'Queued',
      'ablSwarmDispatching': 'Creating session',
      'ablSwarmPreparing': 'Preparing',
      'ablSwarmRunning': 'Running',
      'ablSwarmSettling': 'Verifying',
      'ablSwarmCompleted': 'Not solved · retryable',
      'ablSwarmSucceeded': 'Passed',
      'ablSwarmFailed': 'Stopped · retryable',
      'ablSwarmError': 'Dispatch failed',
      'ablSwarmNoStartable': 'No runs can be started or retried. Successful records are preserved and cannot be overwritten.',
      'ablSwarmBatchQueued': 'Queued {n} runs. At most {limit} run together; one failure does not stop the batch.',
      'ablSwarmSessionRequired': 'Could not create an independent session; this run was not dispatched ({err}). Restore session/workspace services and retry. The current session will not be reused.',
      'ablWizardTitleRefine': 'New refinery trial',
      'ablWizardTitleEvolve': 'New evolution trial',
      'ablWizardClose': 'Close trial wizard',
      'ablWizardProgress': 'Trial setup, step {step} of 3',
      'ablWizardStepTarget': 'Choose target',
      'ablWizardStepConfig': 'Configure experiment',
      'ablWizardStepReview': 'Review and create',
      'ablWizardStepProgress': 'Step {step} of 3 · {label}',
      'ablWizardNextConfig': 'Next: configuration',
      'ablWizardNextReview': 'Next: review trial',
      'ablWizardBack': 'Back',
      'ablWizardCancel': 'Cancel',
      'ablPickChallengeRequired': 'Choose a solved challenge.',
      'ablPickTargetRequired': 'Choose an evolution target.',
      'ablWizardReviewTarget': 'Target',
      'ablWizardReviewFreeze': 'Session re-test set',
      'ablWizardReviewPrompt': 'Extra instructions',
      'ablWizardFreezeEmpty': 'None',
      'ablWizardPromptSet': 'Provided',
      'ablWizardPromptEmpty': 'None',
      'ablWizardCreateNote': 'This only creates the trial; it does not dispatch work. Return to the bench and explicitly start the next step.',
      'ablNeedTrial': 'No trial yet (plan first)',
      'ablFreezeNone': 'none',
      'ablGateLegend': 'Verdict gates: speed-first weighted score + correctness hard veto',
      'ablSegRefine': 'Knowledge Refinery',
      'ablSegRedrill': 'Knowledge Utility Report',
      'ablSegDrill': 'Unsolved Outcome Archives',
      'ablSegBench': 'Evolution Bench',
      'ablSegRsi': 'RSI Proposals',
      'ablSegResearch': 'Research Queue',
      'ablSegOps': 'Health Check',
      'pickerSearchPh': 'Search name, category, mode, or summary…',
      'pickerSearch': 'Search',
      'pickerCategory': 'Challenge category',
      'pickerSort': 'Sort order',
      'pickerSortRecent': 'Most recent',
      'pickerSortName': 'Challenge name',
      'pickerSortCategory': 'Category',
      'pickerScope': '{total} in library · {matched} matched',
      'pickerSelected': '{n} selected',
      'pickerSelectPage': 'Select this page',
      'pickerSelectFiltered': 'Select all filtered ({n})',
      'pickerClear': 'Clear selection',
      'pickerRemove': 'Click to remove',
      'pickerEmpty': 'No challenges match; change the query or category.',
      'pickerPrev': 'Previous',
      'pickerNext': 'Next',
      'pickerPage': 'Page {page}/{pages}',
      'archiveShelfTitle': '{product} · archives ({n})',
      'archiveDrillCounts': 'solved {solved} · reported {reported}/{total} · knowledge {knowledge}',
      'archiveRedrillCounts': 'passed {pass}/{total}',
      'drillSelectionRequired': 'Select at least one unsolved challenge from the complete library first.',
      'drillArchiveDetail': 'Unsolved outcome archive detail',
      'drillArchiveProducts': 'Products: solution records · reusable knowledge · writeups',
      'drillSolutionRecord': 'Solution record',
      'drillKnowledgeArtifact': 'Knowledge artifact',
      'drillArchiveEmpty': 'No per-challenge report has arrived yet; real products appear here after the session starts.',
      'redrillSelectionNote': 'Selection only limits this campaign. With no selection, the original full-library folding remains. k-fold, closed-book behavior, scoring and agent orchestration are unchanged.',
      'redrillArchiveDetail': 'Historical knowledge-utility archive',
      'redrillArchiveProducts': 'Products: closed-book ablation report and audit trail',
      'redrillArchiveSummary': '{pass}/{total} slots passed · {folds} folds',
      'ablEnvironmentLine': 'Environment: knowledge snapshot {hash} · trajectory {trajectory} · human-reviewed promotion',
      'ablPairedEvidence': '{n} pairs · evidence {level}',
      'ablEvidenceNote': 'Evidence: paired by challenge and round with bootstrap intervals. Fewer than five pairs is exploratory, not proof of stable improvement. Alternate lineages remain archived; production promotion still requires human review and held-out confirmation.',
      // —— Batch re-drill (2026-11-25): re-solve → self-verify → arena record → learn improved writeups ——
      'arenaDrillTitle': 'Unsolved Outcome Archives (continue originals → knowledge + solution records)',
      'arenaDrillSub': 'Filter the complete unsolved library, continue selected originals, and archive truthful outcomes, transferable knowledge and writeup pointers—including failures and missing originals.',
      'arenaDrillBtn': 'Create outcome archive and continue ({n})',
      'arenaDrillBusy': 'Creating outcome archive…',
      'arenaDrillHint': 'Search and select challenges first. A quick-solve conversation then continues each original and writes solution and knowledge artifacts back to this archive.',
      'arenaDrillFailed': 'Batch re-drill dispatch failed: see the info below',
      // —— System Evolution: harness diagnostics + research queue + RSI proposal stream (6th tab) ——
      'tabEvolution': 'System Evolution',
      'evolutionTitle': 'System Evolution',
      'evolutionSub': 'Evolve the harness itself: health diagnostics for plugin and presets, plus human-reviewed research and RSI proposals.',
      'evolutionRoleNote': 'Division of labour: library / lesson-card / detector refinement lives in Library Refinery; this tab only covers plugin, presets and runtime wiring.',
      'opsTitle': 'Harness Health',
      'opsSub': 'Read-only diagnostics: engine / interpreter / ledger / presets / logs at a glance; the output is ready to hand to an AI operator.',
      'opsBtnDoctor': 'Run checkup',
      'opsBtnLogs': 'Error log',
      'opsBtnPreset': 'Check solving presets',
      'opsBtnCopy': 'Copy raw result',
      'opsCopied': 'Copied',
      'opsEmpty': 'Run a read-only check above. Review the conclusion first and expand raw output only when needed.',
      'opsBusy': 'Checking…',
      'opsFailed': 'Checkup failed: ',
      'opsDoctorHint': 'Checks engine dir, Python, ledger, gateway, presets and recent errors. Read-only; never auto-repairs.',
      'opsLogHint': 'Tails ctfpilot-errors.log; full machine-readable events live in ctfpilot-ops.log.',
      'opsPresetHint': 'Read-only diagnosis for missing presets, broken compositions, resolve failures, or a locked session; never switches or rewrites presets.',
      'opsRaw': 'View raw diagnostic output',
      'opsRunError': 'Diagnostic failed to run',
      'opsRunErrorSub': 'No readable diagnostic result was returned. Expand raw output, diagnose, and retry; the panel never auto-repairs or changes configuration.',
      'opsDoctorPass': 'Checkup passed: no failed checks',
      'opsDoctorWarn': 'Checkup passed with warnings',
      'opsDoctorFail': 'Checkup failed: items need attention',
      'opsDoctorError': 'Checkup result is not recognizable',
      'opsDoctorNote': 'This read-only check never auto-repairs or rewrites presets. Failures and warnings are listed first.',
      'opsTerminalNote': 'The output contains waiting for terminals: an external terminal-service dependency is not ready. This is not equivalent to a damaged knowledge library or Python engine; restore the relevant terminal connection and rerun.',
      'opsPresetPass': 'Preset check passed: all three CTF presets resolve',
      'opsPresetFail': 'Preset check found problems',
      'opsPresetNote': 'Diagnoses missing presets, broken compositions, resolve failures, or session locks. Read-only: never switches or rewrites presets.',
      'opsLogsWithErrors': 'Log loaded: error entries found',
      'opsLogsEmpty': 'Log loaded: no error entries',
      'opsLogsNote': 'This is a historical error tail, not a verdict that every feature is currently broken. Use timestamps and commands to locate issues; raw logs are collapsed.',
      'researchTitle': 'Knowledge Research Queue',
      'researchSub': 'Stage papers, open-source projects, or hypotheses for validation: two evidence pointers and a structurally valid draft are required before the ingest route opens.',
      'researchHowTitle': 'Why this queue exists',
      'researchHow': 'Collect candidate mechanisms and evidence before changing production based on unverified results. The queue neither crawls the web nor modifies the library or engine automatically.',
      'researchStep1': 'Add a topic: give the assistant a paper, project, or hypothesis and ask it to run /ctf-research add.',
      'researchStep2': 'Add evidence and finish the draft: register at least two local-file, URL, or writeup pointers and complete the generated research draft.',
      'researchStep3': 'Validate before ingest: run /ctf-research ingest for both gates, then follow its commands to learn and rebuild the knowledge library manually.',
      'researchEmpty': 'No topics yet. In chat, send: "Add this paper to the CTFPilot research queue for research only; do not change production", and include the link.',
      'researchEvidence': 'evidence',
      'researchStQueued': 'queued',
      'researchStDrafting': 'drafting',
      'researchStReady': 'ready-to-ingest',
      'researchStIngested': 'ingested',
      'rsiTitle': 'Engine RSI Proposals',
      'rsiSub': 'Engine proposals await human review: adopting forces an eval-suite regression run',
      'rsiEmpty': 'No proposals yet: trigger an rsi cycle so the engine generates new ones',
      'rsiBtnApprove': 'Approve',
      'rsiBtnReject': 'Reject',
      'rsiBtnAdopt': 'Adopt',
      'rsiAdoptedNote': 'Adopted: per discipline, run eval-suite in a terminal now (mandatory)',
      'rsiDecisionOk': 'Decision recorded in the proposal ledger; list refreshed',
      'rsiDecisionFailed': 'Decision failed: see the engine output below and retry',
      'rsiStProposed': 'proposed',
      'rsiStApproved': 'approved',
      'rsiStAdopted': 'adopted',
      'rsiStRejected': 'rejected',
      'loadingState': 'Reading engine data…',
      'errorState': 'Engine data is temporarily unavailable (check the configured engine directory)',
      'retry': 'Retry',
      'emptyState': 'Nothing here yet',
      'cardTitleFallback': 'Submit confirmation',
      'cardHint': 'Record the Flag below into the CTFPilot engine ledger',
      'submitConfirm': 'Confirm and record',
      'skip': 'Skip for now',
      'submittingStatus': 'Recording into the engine…',
      'recordedStatus': 'Confirmed: the Flag has been recorded in the engine ledger',
      'recordedDetail': 'Confirmed: {flag} ({category}) has been recorded in the engine ledger.',
      'retryAfterFail': 'Retry',
      'submitFailed': 'Submit failed: the engine did not record this Flag.',
      'cardNoSession': 'Open a conversation to confirm this submission',
      'recordedByOther': 'Already confirmed elsewhere',
      // —— Three UIs: solve form / live solving board / tools manager ——
      'modeQuick': 'Quick solve',
      'modeDeep': 'Deep analysis',
      'modeQuickHint': 'Move fast with proven playbooks first',
      'modeDeepHint': 'Go deeper with the full analysis toolchain',
      'formEyebrow': 'CTFPILOT · NEW CHALLENGE',
      'formTitle': 'Start Solving',
      'formSub': 'A title and URL are enough to start; add the brief and attachments later if needed.',
      'formName': 'Challenge title',
      'formNameRule': 'Used as the conversation name',
      'formNamePh': 'e.g. NSSCTF · BabyRSA',
      'formUrl': 'Challenge URL (authorized target)',
      'formUrlRule': 'Title + URL can start; use an authorized target only',
      'formUrlPh': 'https://… or http://IP:port',
      'formMode': 'Solving mode',
      'formBody': 'Challenge brief',
      'formBodyRule': 'Optional',
      'formBodyPh': 'Paste the challenge, known facts, or useful clues…',
      'formAttach': 'Attachments / challenge folder',
      'formAttachHint': 'Drop files or paste multiple paths',
      'formAttachPh': 'Paste paths, separated by ; or newlines',
      'formAttachPick': 'Choose folder',
      'formRouteTitle': 'Task route',
      'formRouteLocal': 'Local attachments: verify the real challenge directory before using the local evidence chain.',
      'formRouteRemote': 'Remote target: collect evidence from the authorized target directly; do not invoke local solve.',
      'formRouteHybrid': 'Hybrid task: inspect local attachments and the remote target separately, then correlate the evidence.',
      'formRouteUnresolved': 'Route unresolved: add a challenge URL or attachment for automatic classification. No disk scan will be used to guess.',
      'formRouteDeepHint': 'Quick solve is selected. If Web or remote interaction tools are needed, manually choose Deep analysis. This is only a suggestion; the preset will not switch automatically.',
      'formCat': 'Category',
      'formCatNone': 'Select a category',
      'formFlagFormat': 'Challenge flag format (optional)',
      'formFlagFormatHint': 'Only constrains candidate recognition for this challenge; it is not platform acceptance. Leave the prefix empty for the general default.',
      'formFlagPrefix': 'Challenge prefix',
      'formFlagPrefixPh': 'e.g. CTF2 or FLAG-',
      'formFlagBody': 'Body type',
      'formFlagBodyAny': 'Any non-whitespace',
      'formFlagBodyHex': 'Hexadecimal',
      'formFlagBodyAlnum': 'Alphanumeric / _ / -',
      'formFlagWrap': 'Wrapping',
      'formFlagWrapNone': 'No wrapping',
      'formFlagLength': 'Body length (optional)',
      'formFlagLengthPh': 'e.g. 36 or 8-64',
      'formFlagPrefixRequired': 'Set a challenge prefix before customizing body, wrapping, or length.',
      'formFlagPrefixInvalid': 'Use 1—64 non-whitespace characters without wrapping symbols for the prefix.',
      'formFlagLengthInvalid': 'Body length must be an integer or min-max range within 1—256.',
      'formFlagUuidLength': 'A UUID body is fixed at 36 characters; enter 36 or leave length blank.',
      'formFlagNoneAny': 'No-wrapping rules require UUID, hexadecimal, or alphanumeric body types.',
      'formSessionNote': 'A new conversation will open in CTF-worker',
      'formStart': 'Start solving',
      'formStartBusy': 'Creating a conversation and starting…',
      'formShortWarn': 'The brief is very short and has no attachments. Start anyway?',
      'formShortGo': 'Start anyway',
      'formShortCancel': 'Keep editing',
      'formStarted': 'Solving has started. Follow progress on the Solving tab.',
      'formNeedInput': 'Provide at least one of: challenge title, URL, brief, or attachment path.',
      'formRenameFail': 'The conversation was created, but renaming it to the challenge title failed: {err}',
      'formNoBridge': 'The client has no session factory; copy the challenge text below and paste it into the composer to send manually.',
      'formStartFail': 'Starting the session failed: retry, or copy the challenge text below and send manually.',
      'formWsFallback': 'New-workspace creation failed; continuing in the current conversation ({err}).',
      'formWsNoService': 'The client provides no session service (sessions); continuing in the current conversation.',
      'formWsReuse': 'Auto directory creation failed; created the conversation inside the existing workspace "{name}" (reason: {err}).',
      'formWsWorkerReused': '(Reused the fixed CTF-worker workspace for the new conversation)',
      'formNoSession': 'Open any conversation first, then start solving here.',
      'formManualHint': '(The brief below was also copied to the clipboard; copy manually if that failed.)',
      'formClipboardFail': 'Clipboard unavailable: copy the text above and send manually.',
      'solvingTab': 'Solving',
      'solvingTabSub': 'Live status per conversation; click a card to jump to that conversation',
      'solvingCandidateRule': 'Candidate rule: {value}',
      'solvingCandidateRuleError': 'Candidate rule error: {reason}',
      // —— Engine health & pending wins (0.4.3 discoverability) ——
      'statusEngineOk': 'Engine ✓',
      'statusEngineBad': 'Engine ✗',
      'statusEngineWait': 'Engine…',
      'statusEngineTitle': 'Local engine + Python runtime: ✗ means the engine chain is down (dashboard fetch fails). Click to open System Evolution → health check.',
      'statusPendingBadge': 'Pending {n}',
      'statusPendingTitle': '{n} confirmed solves are safely queued while the engine was unavailable; they replay automatically once it recovers. Click to open the Solving tab.',
      'helpBtn': 'Help',
      'helpTitle': 'Commands & where to click',
      'helpSub': 'Every feature has a panel button; slash commands are equivalent conversation inputs (type / for autocomplete).',
      'helpClose': 'Close',
      'helpColScene': 'What you want',
      'helpColWhere': 'Where to click',
      'helpColCmd': 'Slash command (equivalent)',
      'helpGroupSolving': 'Solving flow',
      'helpGroupSolvingSub': 'Full loop from launching a challenge to ledger credit — all button-driven',
      'helpGroupRefinery': 'Library refinery & exams (knowledge assets)',
      'helpGroupEvolution': 'System evolution & ops (plugin/runtime)',
      'helpGroupHost': 'Host-internal commands (panel invokes them; never type by hand)',
      'helpLangProbe': 'en',
      'pwTitle': 'Pending ledger entries ({n})',
      'pwSubOk': 'Engine recovered — replaying automatically; solves land in the ledger when it finishes. Do not re-record.',
      'pwSubBad': 'Solves confirmed while the engine was down are queued safely (nothing is lost) and replay automatically on recovery; fix guidance: System Evolution → health check.',
      'pwItemStuck': 'retry cap reached, needs manual replay',
      'pwItemAttempts': '{n} retries so far',
      'pwRetryNow': 'Replay now',
      'pwRetryBusy': 'Replaying…',
      'pwGoDoctor': 'Health check',
      'pwNone': 'Nothing pending.',
      'arenaEvalTitle': 'Knowledge Quality Check',
      'arenaEvalSub': 'Checks engine self-tests, retrieval regressions, shrinking knowledge, and missing recognition signals. It is separate from batch re-drill and never changes the library or realigns baselines automatically.',
      'arenaEvalBtn': 'Check knowledge quality',
      'arenaEvalBusy': 'Checking knowledge quality…',
      'arenaEvalHint': 'Run after changing lesson cards, retrieval, or detectors. Usually takes 1–3 minutes. Read-only: never passes --save-baseline or resets a baseline.',
      'arenaEvalPass': 'Passed: no blocking regression found',
      'arenaEvalFail': 'Failed: address the items below',
      'arenaEvalError': 'Check failed to complete: no valid gate verdict',
      'arenaEvalPassSub': 'The engine returned PASS. This read-only run did not change the library or baselines.',
      'arenaEvalFailSub': 'The engine verdict remains FAIL. Fix the failed items and rerun; this run did not reset any baseline.',
      'arenaEvalErrorSub': 'The command did not finish normally, or its output has no RESULT: PASS/FAIL. Expand the raw output to diagnose.',
      'arenaEvalRaw': 'View raw engine output',
      'arenaEvalEmpty': 'No check has run yet. Run one after library changes. FAIL means a quality gate was not met, not that the panel crashed.',
      'solvingRefresh': 'Refresh snapshot',
      'solvingEmpty': 'No snapshot yet: launch a challenge via the Start-Solving tab above',
      'solvingRunning': 'running',
      'solvingStarting': 'starting',
      'solvingStartingStep': 'starting env…',
      'solvingIdle': 'round ended',
      'solvingTelemetry': 'Solve runtime',
      'solvingRoute': 'Route: {value}',
      'solvingPhase': 'Phase: {value}',
      'solvingCallCount': '{n} tool calls',
      'solvingProgressSeq': 'Progress cursor {n}',
      'solvingCheckpoint': 'Checkpoint: {value}',
      'solvingStopReason': 'Stop reason: {reason}',
      'routeLocal': 'local attachments',
      'routeRemote': 'remote target',
      'routeHybrid': 'hybrid task',
      'routeUnresolved': 'unresolved',
      'phaseExploring': 'exploring',
      'phaseSuspended': 'suspended',
      'phaseCandidate': 'awaiting platform verification',
      'phaseLocalDerived': 'derived locally',
      'phasePlatformAccepted': 'accepted by platform',
      'checkpointNone': 'not created',
      'checkpointReady': 'recoverable',
      'checkpointUnavailable': 'unavailable',
      'checkpointError': 'read failed',
      'solvingFlagsTitle': 'Candidate flags (not platform-verified)',
      'solvingNoFlags': 'no candidates yet',
      'solvingFlagsHint': 'Copy a candidate to the challenge platform. Mark solved only after it is accepted.',
      'flagCopy': 'Copy',
      'flagCopied': 'Copied',
      'flagCopyFail': 'Copy failed. Select the candidate and copy it manually.',
      'confirmedFlagLabel': 'Flag accepted by the challenge platform',
      'confirmedFlagPick': 'Select the accepted candidate',
      'confirmedFlagManual': 'Enter the flag accepted by the platform',
      'solvedNeedFlag': 'Select or enter the flag accepted by the challenge platform first.',
      'btnSolved': 'Solved',
      'btnUnsolved': 'Not solved',
      'startFailedBadge': 'Start failed',
      'solvedQNote': 'Stop the round, record the confirmed win, then consolidate the writeup and knowledge in a follow-up review turn without blocking the next challenge.',
      'unsolvedQNote': 'Continue in the same conversation: a new turn keeps all context and progress so the agent can retry with a fresh strategy.',
      'unsolvedWhileRunning': 'Cannot mark not-solved while the round runs — click after the round ends.',
      'unsolvedWorkspaceRestoreFail': 'Could not restore the fixed workspace directory ({dir}): {err}',
      'solvedMarked': 'Marked solved: round stopped; writeup and knowledge consolidation are queued.',
      'solvingLedger': 'Solve ledger: {value}',
      'solvingLearning': 'Knowledge consolidation: {value}',
      'solvingLearningError': 'Consolidation status read: {reason}',
      'ledgerUnrecorded': 'not recorded',
      'ledgerRecorded': 'recorded',
      'ledgerPending': 'queued for retry',
      'ledgerFailed': 'recording failed',
      'learningNotStarted': 'not started',
      'learningWriteupPending': 'writeup in progress',
      'learningLearnPending': 'learning lessons',
      'learningRebuildPending': 'case index rebuild pending',
      'learningOutsideSource': 'writeup is outside the knowledge source tree',
      'learningRecordPending': 'waiting for solve ledger',
      'learningReady': 'all four proofs complete; active',
      'learningTimeout': 'Consolidation polling timed out; the last stage is preserved and learning-status can recheck it.',
      'unsolvedContinueQueued': 'Marked not-solved: queued a new turn in the same conversation to keep solving (context and progress preserved).',
      'jumpHint': 'Open this conversation',
      'solvingDelHint': 'Remove this solve record',
      'confirmAction': 'Confirm',
      'tabSolve': 'Start Solving',
      'tabTools': 'Tools',
      'toolsTitle': 'CTF Tools',
      'toolsSub': 'Health probe plus install/update/uninstall; Install-all merges every missing tool into one new conversation. Rows persist; uninstalled ones return to Install state.',
      'toolsStatus': 'Probe now',
      'toolsInstallAll': 'Install all',
      'toolsInstallAllCount': 'Install all ({n} missing)',
      'toolsInstallAllHint': 'Open one new conversation and hand every missing tool to its agent for sequential installation (the Host probe decides the missing set)',
      'toolsStOk': 'available',
      'toolsStMissing': 'not installed',
      'toolsActInstall': 'Install',
      'toolsActUpdate': 'Update',
      'toolsActUninstall': 'Uninstall',
      'toolsProbing': 'Probing missing tools (first probe takes a few seconds)…',
      'toolsInjecting': 'Injecting the install request into a new conversation…',
      'toolsBusy': 'Working…',
      'toolsResult': 'last result: ',
      'toolsAllOk': 'All tools ready.',
      'toolsStatusDone': 'Probe finished.',
      'kindMirror': 'system pkg',
      'kindPip': 'Python',
      'kindMcp': 'MCP',
      'toolColName': 'Tool',
      'toolColKind': 'Type',
      'toolColState': 'State',
      'toolColActs': 'Actions',
    }

    /* 其余六种内置语言共享英文副本（同一对象引用即可）。 */
    const enCopy = en

    const DICTS8 = {
      zh,
      en,
      ja: enCopy,
      es: enCopy,
      fr: enCopy,
      de: enCopy,
      ru: enCopy,
      pt: enCopy,
    }

    /* ============================================================
     * 命令速查表（0.4.3 可发现性整改）——主叙事：每个功能都先有按钮，
     * 斜杠命令只是对话输入框里的等效入口。分组按用户场景组织（而非按
     * 命令字母序）：左列「你要做什么」→ 中列「面板哪里点」→ 右列等效命令。
     * 覆盖纪律由测试强制：verify-commands.mjs 断言 Host 注册的每一个
     * ctf-* 命令名都出现在本表里——将来新增命令不更新速查表，测试必红。
     * ============================================================ */
    const COMMAND_CHEATSHEET = [
      {
        groupKey: 'helpGroupSolving', subKey: 'helpGroupSolvingSub',
        rows: [
          { scene: { zh: '开始解一道新题（自动开新对话并注入题面）', en: 'Start a new challenge (new conversation, task injected)' }, where: { zh: '「开始解题」标签 → 表单', en: 'Start Solving tab → form' }, cmd: '/ctf-solve-start' },
          { scene: { zh: '模型报出答案后，确认战绩落引擎账本', en: 'Confirm a reported flag into the engine ledger' }, where: { zh: '对话尾部的「确认提交」卡片（自动出现）', en: 'Submit-confirmation card at the conversation tail (automatic)' }, cmd: '/ctf-record-win' },
          { scene: { zh: '已解出：停止本轮回合同步请求 writeup 归档', en: 'Solved: stop the round and request a writeup' }, where: { zh: '「正在解题」标签 → 卡片「标记已解出」', en: 'Solving tab → card action Mark solved' }, cmd: '/ctf-writeup' },
          { scene: { zh: '查看实战台账、writeup、SQLite 经验与 cases 索引的复盘状态', en: 'Inspect ledger, writeup, SQLite lesson and cases-index consolidation status' }, where: { zh: '已解出后由状态卡自动轮询；对话也可直接调用', en: 'Automatic card polling after Solved; also available as a command' }, cmd: '/ctf-learning-status' },
          { scene: { zh: '未解出：同会话续攻（上下文全保留）', en: 'Not solved: keep attacking in the same conversation' }, where: { zh: '「正在解题」标签 → 卡片「标记未解出」', en: 'Solving tab → card action Mark not-solved' }, cmd: '/ctf-continue' },
          { scene: { zh: '看某道题的完整解题时间线与本题经验', en: 'Inspect a challenge timeline and its lessons' }, where: { zh: '「知识库」标签 → 点题目行', en: 'Knowledge tab → click a challenge row' }, cmd: '/ctf-challenge-detail' },
          { scene: { zh: '看单张经验卡全文与 writeup 本体', en: 'Read a lesson card in full, with its writeup body' }, where: { zh: '「知识库」→ 经验卡 → 点卡片展开', en: 'Knowledge tab → Lesson cards → click to expand' }, cmd: '/ctf-lesson-detail' },
          { scene: { zh: '总览 KPI / 分类进度 / 台账 / 经验卡', en: 'Overview KPIs, category progress, ledger, lessons' }, where: { zh: '「知识库」标签（打开面板即拉取）', en: 'Knowledge tab (auto-loaded)' }, cmd: '/ctf-dashboard' },
          { scene: { zh: '只要一行引擎统计摘要', en: 'Just the one-line engine stats' }, where: { zh: '「知识库」标签 KPI 区等效', en: 'Equivalent: Knowledge tab KPI block' }, cmd: '/ctf-stats' },
        ],
      },
      {
        groupKey: 'helpGroupRefinery', subKey: null,
        rows: [
          { scene: { zh: '内部训练记录接口（仅其他流程调用，无独立练兵台账页）', en: 'Internal drill-record API (no standalone practice-ledger page)' }, where: { zh: '由既有引擎流程内部调用', en: 'Called internally by existing engine flows' }, cmd: '/ctf-arena' },
          { scene: { zh: '全库搜索、筛选、分页并精准选择题', en: 'Search, filter, page and select across the complete library' }, where: { zh: '三个题库精炼子页共用的选题器', en: 'Shared picker in all three refinery sub-tabs' }, cmd: '/ctf-challenge-catalog' },
          { scene: { zh: '从未解题原题产出知识与解题记录', en: 'Produce knowledge and solution records from unsolved originals' }, where: { zh: '「题库精炼」→「未解题成果档案」', en: 'Library Refinery → Unsolved Outcome Archives' }, cmd: '/ctf-drill-start' },
          { scene: { zh: '回看未解题成果与知识/writeup 指针', en: 'Review unsolved outcomes and knowledge/writeup pointers' }, where: { zh: '「未解题成果档案」历史档案', en: 'Unsolved Outcome Archives history' }, cmd: '/ctf-drill-archive' },
          { scene: { zh: '发起/恢复闭卷考核（k-fold 交叉重刷）', en: 'Start or resume the closed-book exam (k-fold)' }, where: { zh: '「题库精炼」标签 → 考核区', en: 'Library Refinery tab → exam block' }, cmd: '/ctf-redrill-start' },
          { scene: { zh: '看考核进度（fold/题数/剩余）', en: 'Check exam progress' }, where: { zh: '「题库精炼」标签 → 考核区（自动轮询）', en: 'Library Refinery tab → exam block (auto)' }, cmd: '/ctf-redrill-status' },
          { scene: { zh: '查看知识效用历史档案', en: 'Browse knowledge-utility archives' }, where: { zh: '「知识效用报告」历史档案', en: 'Knowledge Utility Report history' }, cmd: '/ctf-redrill-archives' },
          { scene: { zh: '读取单个知识效用历史报告', en: 'Read one knowledge-utility archive' }, where: { zh: '点击历史档案自动调用', en: 'Invoked when a historical archive is selected' }, cmd: '/ctf-redrill-archive' },
          { scene: { zh: '暂停/恢复/终止考核', en: 'Pause / resume / stop the exam' }, where: { zh: '「题库精炼」标签 → 考核控制按钮', en: 'Library Refinery tab → exam controls' }, cmd: '/ctf-redrill-control' },
          { scene: { zh: '考核结果审计与收尾归档', en: 'Audit exam results and finalize' }, where: { zh: '「题库精炼」标签 → 审计/收尾按钮', en: 'Library Refinery tab → audit/finalize buttons' }, cmd: '/ctf-redrill-audit' },
          { scene: { zh: '考核收尾（结算写回）', en: 'Exam finalization write-back' }, where: { zh: '「题库精炼」标签 → 收尾按钮', en: 'Library Refinery tab → finalize button' }, cmd: '/ctf-redrill-finalize' },
          { scene: { zh: '考核链路诊断（卡住时定位）', en: 'Diagnose a stuck exam pipeline' }, where: { zh: '「题库精炼」标签 → 诊断按钮', en: 'Library Refinery tab → diagnose button' }, cmd: '/ctf-redrill-diag' },
          { scene: { zh: '题库质量六维检查（改卡片/检索/探测器后必跑）', en: 'Six-dimension knowledge quality check' }, where: { zh: '「题库精炼」→「未解题成果档案」→ 题库质量检查', en: 'Library Refinery → Unsolved Outcome Archives → Knowledge Quality Check' }, cmd: '/ctf-eval-suite' },
          { scene: { zh: '知识精炼全链：建档/生成候选/消融/评价/判优/入库', en: 'Knowledge refinery full chain: plan/gen/ablate/eval/verdict/finalize' }, where: { zh: '「题库精炼」标签 → 知识精炼工作台', en: 'Library Refinery tab → refinery workbench' }, cmd: '/ctf-refine' },
        ],
      },
      {
        groupKey: 'helpGroupEvolution', subKey: null,
        rows: [
          { scene: { zh: '工具健康快检 / 单装/更/卸 / 一键全装', en: 'Tool probe / install / update / uninstall / install-all' }, where: { zh: '「工具管理」标签（未装数有角标）', en: 'Tools tab (missing count is badged)' }, cmd: '/ctf-tools' },
          { scene: { zh: '一键体检：引擎/Python/账本/网关/预设/日志', en: 'One-shot health check: engine/Python/ledger/gateway/presets/logs' }, where: { zh: '「系统演进」标签 → 工装体检按钮', en: 'System Evolution tab → health check button' }, cmd: '/ctf-doctor' },
          { scene: { zh: '看引擎错误日志 / ops 运维流水', en: 'Read engine error / ops logs' }, where: { zh: '「系统演进」标签 → 日志按钮', en: 'System Evolution tab → logs button' }, cmd: '/ctf-logs' },
          { scene: { zh: '三个 CTF 预设的只读解析诊断', en: 'Read-only diagnosis for the three CTF agent presets' }, where: { zh: '「系统演进」标签 → 检查解题预设按钮', en: 'System Evolution tab → Check solving presets button' }, cmd: '/ctf-preset-audit' },
          { scene: { zh: '引擎自我改进提案的人审（采纳/驳回）', en: 'Human review of engine self-improvement proposals' }, where: { zh: '「系统演进」标签 → 提案卡片', en: 'System Evolution tab → proposal cards' }, cmd: '/ctf-rsi' },
          { scene: { zh: '万物演进：规划/创造/消融/评价/采纳（harness·预设·插件自身）', en: 'Evolve anything: plan/create/ablate/evaluate/adopt (harness, presets, plugin itself)' }, where: { zh: '「系统演进」标签 → 演进工作台', en: 'System Evolution tab → evolution bench' }, cmd: '/ctf-evolve' },
          { scene: { zh: '研究队列：添加草稿/补证据/入库', en: 'Research queue: draft, evidence, ingest' }, where: { zh: '「系统演进」标签 → 研究队列卡片', en: 'System Evolution tab → research card' }, cmd: '/ctf-research' },
          { scene: { zh: '知识体系看全貌/健康自检（领域→题型）', en: 'Knowledge taxonomy overview / health check' }, where: { zh: '对话直接输入；体检也有 taxonomy 段', en: 'Type in conversation; doctor covers it too' }, cmd: '/ctf-taxonomy' },
        ],
      },
      {
        groupKey: 'helpGroupHost', subKey: null,
        rows: [
          { scene: { zh: '各解题会话运行态/flag 扫描（状态板数据源）', en: 'Per-session running state & flag scan (board source)' }, where: { zh: '「正在解题」标签自动轮询', en: 'Solving tab polls automatically' }, cmd: '/ctf-solving-state' },
          { scene: { zh: '确保 CTF-worker 工作区存在（开对话前置）', en: 'Ensure the CTF-worker workspace exists' }, where: { zh: '面板自动调用（开始解题/工具安装链内）', en: 'Panel invokes it automatically' }, cmd: '/ctf-ensure-workspace' },
        ],
      },
    ]
    /** 速查表场景文案取词：helpLangProbe 探测宿主界面语言，未识别回英文。 */
    function cheatsheetLang(t) {
      try { return t('helpLangProbe') === 'zh' ? 'zh' : 'en' } catch (_e) { return 'en' }
    }

    /* ============================================================
     * 宿主桥接（apply 时写入；组件只读）
     * ============================================================ */

    /** 当前会话 id：由回合尾部席位注入捕获；解题表单/确认卡按它定位目标会话。 */
    let currentSessionId = ''
    /** 面板语言（zh/en）：字典注册后的哨兵键探测一次，供 taxonomy 双语 label 取值。 */
    let currentPanelLang = 'zh'
    /** 稳定翻译器：字典注册完成后捕获，供 props.t 缺位时兜底（同样走绑定翻译）。 */
    let boundTranslator = null
    /** 会话观察源：任何会话的回合尾部渲染即更新 currentSessionId 并通知订阅者。 */
    let sessionListeners = []
    function notifySessionChanged() {
      for (const fn of [...sessionListeners]) fn()
    }
    /** 订阅「当前会话已确定」事件；返回取消订阅函数。 */
    function subscribeCurrentSession(fn) {
      sessionListeners.push(fn)
      return () => {
        sessionListeners = sessionListeners.filter((x) => x !== fn)
      }
    }
    /** 看板数据全局缓存（模块级，跨组件挂载/跨会话存活——数据是引擎全局账本，
     *  与会话无关，不再按 sessionId 键控）：{ data, fingerprint, at }。
     *  fingerprint = JSON.stringify(data)，用于「账本没变就不重渲染」的内容级比较；
 *  at = 拉取时刻，再校验节流窗口的基准。 */
    let dashboardCache = null
    /** 看板请求防重入：同一时刻只保留一个进行中的请求。 */
    let dashboardInFlight = false
    /** CTF2 看板模块级快照：切 tab 回来不丢（懒加载但保留上次好数据）。 */
    let ctf2Snapshot = null
    /** CTF2 自动模式模块级持久：SolveFormPanel 重挂载（开新会话）不丢。 */
    let ctf2AutoModePersist = null
    let ctf2LastSolvedPersist = -1
    /** 自动模式轮询定时器（模块级：SolveFormPanel 卸载后不停）。 */
    let ctf2AutoPollTimer = null
    /** startCtf2 注册器：模块级轮询调用，SolveFormPanel 挂载时注册。 */
    const ctf2StartCtf2Ref = { current: null }

    /** 模块级自动模式轮询：5s 检测 solved_count 增长 → 调 startCtf2 下一道。
     *  不依赖 SolveFormPanel 挂载——用户切 tab 后轮询不停（2026-12-23 实锤根因）。 */
    async function ctf2AutoPoll() {
      if (!ctf2AutoModePersist) return
      try {
        const out = await panelDataFetch('/ctf2-dashboard', { method: 'GET' })
        const text = resultTextOf(out)
        if (text === undefined) return
        const parsed = JSON.parse(text)
        const data = parsed && parsed.data ? parsed.data : parsed
        const cur = data && data.stats ? data.stats.solved_count : 0
        if (cur > ctf2LastSolvedPersist) {
          ctf2LastSolvedPersist = cur
          try { void panelDataFetch('/ctf2-log --autoPoll cur=' + cur + ' triggered, calling startCtf2', { method: 'POST' }) } catch (_e) { /* */ }
          if (ctf2StartCtf2Ref.current) {
            void ctf2StartCtf2Ref.current({ source: ctf2AutoModePersist.source, auto: true, mode: ctf2AutoModePersist.mode, name: `CTF2 自动模式 [${ctf2AutoModePersist.source}]` })
          }
        }
      } catch (_e) { /* 下一拍重试 */ }
    }
    /** 后台再校验节流窗口：窗口内缓存命中不再发请求（防 sessions.list 快照
     *  订阅风暴）；手动刷新与记账作废不受节流。窗口过期后的一次 revalidate
     *  在 Host 签名命中时 <50ms 往返，用户无感。 */
    const DASHBOARD_REVALIDATE_MS = 30_000
    /** localStorage 持久化键：跨 UI 重启恢复首帧（看板 JSON 实测 66KB，
     *  远低于 localStorage 配额）；写入失败（隐私模式/超限）降级为仅内存缓存。 */
    const DASHBOARD_STORE_KEY = 'ctfpilot.dashboard.v1'

    /** 恢复持久化的看板缓存：结构性防御——旧版/损坏数据过 normalizeBlob
     *  归一化后才可用，形状不对一律丢弃（宁可重新拉取，不用污染数据）。 */
    function readPersistedDashboard() {
      try {
        const raw = localStorage.getItem(DASHBOARD_STORE_KEY)
        if (!raw) return null
        const saved = JSON.parse(raw)
        if (!saved || typeof saved !== 'object') return null
        const data = normalizeBlob(saved.data)
        const at = typeof saved.at === 'number' && Number.isFinite(saved.at) ? saved.at : 0
        return { data, fingerprint: typeof saved.fingerprint === 'string' ? saved.fingerprint : JSON.stringify(data), at }
      } catch {
        return null // localStorage 不可用（Node 测试环境/隐私模式）：内存缓存仍然有效
      }
    }

    /** 把当前看板缓存写入 localStorage（66KB stringify 约 1ms，拉取路径专用）。 */
    function persistDashboard() {
      if (dashboardCache === null) return
      try {
        localStorage.setItem(DASHBOARD_STORE_KEY, JSON.stringify({
          data: dashboardCache.data,
          fingerprint: dashboardCache.fingerprint,
          at: dashboardCache.at,
        }))
      } catch {
        /* 配额/隐私模式：静默降级为仅内存缓存（数据本身已上屏） */
      }
    }

    /* ============================================================
     * 小工具
     * ============================================================ */

    const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0
    const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
    const str = (v, fallback) => {
      if (typeof v === 'string') return v
      if (typeof v === 'number' && Number.isFinite(v)) return String(v)
      return fallback
    }
    const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1'

    /**
     * 远端结果安全解包：{ok:boolean, value?:{commandId, result:{kind, text}}};
     * 成功取 result.text（pretty-printed JSON 字符串）。
     */
    function resultTextOf(out) {
      if (!out || typeof out !== 'object' || out.ok !== true) return undefined
      const value = out.value
      if (!value || typeof value !== 'object') return undefined
      const result = value.result
      if (!result || typeof result !== 'object') return undefined
      if (typeof result.text === 'string') return result.text
      return undefined
    }

    /** 百分数格式化：数字按 0–100 展示；0–1 之间视为小数倍率并换算成百分。 */
    function fmtPercent(v) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        const scaled = v > 1 ? v : v * 100
        return `${+(+scaled).toFixed(1)}%`
      }
      if (isNonEmptyString(v)) return /%\s*$/.test(v) ? v.trim() : `${v}%`
      return '—'
    }

    /** slash 参数引号化：内嵌双引号降为单引号、控制符压空白；含空白/引号时
     * 整段双引号包裹（Host 侧 shellSplitTokens 按引号边界取值，含空格内容
     * 完整进值，不再被裸切词）。 */
    function shellArg(v) {
      const s = String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().replace(/"/g, "'")
      return s && /[\s']/.test(s) ? `"${s}"` : s
    }

    /** 始终包双引号（题面正文：即使单词也进引号，防正文首词被位置模式词误吞）。 */
    function shellQuote(v) {
      const s = String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().replace(/"/g, "'")
      return `"${s}"`
    }

    /** 构建 /ctf-record-win 的命令文本（三个参数按需引号，含空格完整入值）。 */
    function buildRecordWinCmd(name, category, flag) {
      return `/ctf-record-win --name ${shellArg(name)} --category ${shellArg(category)} --flag ${shellArg(flag)}`
    }

    /** 解析插值翻译的兜底实现（正常路径由运行时的 t 提供，支持 {name}）。 */
    const identityT = (key) => key

    /* ============================================================
     * 样式（组件内 <style> 渲染：同一元素在各树中复用，
     * 内容幂等，重复渲染无副作用；颜色走 DSW 变量并带中性兜底）
     * ============================================================ */

    const STYLE_ID = 'dsh-ctfpilot-styles'
    const STYLE_TEXT = `
/* —— 设计令牌：优先宿主官方 --dsw-*（与 DSH 桌面端 UI 同源），带本地兑底 —— */
:root{--ctfp-radius:var(--dsw-radius-md,10px);--ctfp-radius-sm:var(--dsw-radius-sm,8px);--ctfp-radius-lg:var(--dsw-radius-lg,12px);--ctfp-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,'Microsoft YaHei',monospace}
/* 滚动修复（用户实锤「UI 不能往下滑动」）：宿主侧栏面板槽是定高盒子，
 * .ctfp-root 必须自己成为有界滚动容器：height:100% 对齐父盒定高，
 * overflow-y:auto 让内容超出时内部滚动；min-height:0 允许 flex 子项收缩。 */
.ctfp-root{display:flex;flex-direction:column;gap:16px;padding:20px 24px 28px;color:var(--dsw-alias-label-primary,#1a1a1a);font-size:14px;line-height:1.62;font-family:inherit;font-variant-numeric:tabular-nums;min-width:0;box-sizing:border-box;min-height:0;height:100%;max-height:100%;max-height:min(100%,calc(100vh - 48px));max-height:min(100%,calc(100dvh - 48px));flex:1 1 auto;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-gutter:stable;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2,rgba(128,128,128,.4)) transparent}
/* flex 子项若允许收缩，长表单会被裁在根盒内而不是形成可滚内容。 */
.ctfp-root>.ctfp-section,.ctfp-root>.ctfp-dock-card{flex:none}
/* 细滚动条：官方 scrollbar 令牌，hover 反馈与宿主一致 */
.ctfp-root::-webkit-scrollbar{width:8px;height:8px}
.ctfp-root::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2,rgba(128,128,128,.38));border-radius:999px}
.ctfp-root::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-scrollbar-hover-l2,rgba(128,128,128,.55))}
.ctfp-root::-webkit-scrollbar-track{background:transparent}
.ctfp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.ctfp-title{margin:0;font-size:17px;font-weight:680;line-height:1.35;letter-spacing:-.01em}
.ctfp-sub{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-btn{font:inherit;font-size:13px;font-weight:500;cursor:pointer;color:var(--dsw-alias-label-primary,#1a1a1a);background:transparent;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.45));border-radius:var(--ctfp-radius-sm);padding:6px 14px;display:inline-flex;align-items:center;gap:6px;transition:background-color .15s ease,border-color .15s ease,opacity .15s ease,transform .1s ease}
.ctfp-btn:active:not(:disabled){transform:translateY(1px)}
.ctfp-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14))}
.ctfp-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:2px}
.ctfp-btn:disabled{opacity:.55;cursor:default}
.ctfp-spin{display:inline-block;animation:ctfp-spin .9s linear infinite}
@keyframes ctfp-spin{to{transform:rotate(360deg)}}
.ctfp-note{padding:14px 16px;border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.4));border-radius:var(--ctfp-radius-lg);color:var(--dsw-alias-label-secondary,#667085);background:var(--dsw-alias-bg-layer-1,#f7f8fa)}
/* loading 态：实线边框 + 内联 spinner（CSS 图形，无 DOM 改动成本） */
.ctfp-note--loading{display:flex;align-items:center;gap:10px;border-style:solid}
.ctfp-note--loading::before{content:"";flex:none;width:12px;height:12px;border:2px solid var(--dsw-alias-state-business-primary,#3b82f6);border-top-color:transparent;border-radius:50%;animation:ctfp-spin .8s linear infinite;opacity:.8}
.ctfp-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.ctfp-kpi{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:var(--ctfp-radius);background:var(--dsw-alias-bg-layer-1,#f7f8fa);padding:12px 14px;display:flex;flex-direction:column;gap:4px;min-width:0;transition:border-color .15s ease}
/* 数字与单位基线分排：大数字主视觉，单位小号灰字随基线（不挤排） */
.ctfp-kpi__v{display:flex;align-items:baseline;gap:3px;font-size:23px;font-weight:680;line-height:1.1;font-variant-numeric:tabular-nums;letter-spacing:-.02em;color:var(--dsw-alias-label-primary,#1a1a1a);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctfp-kpi__u{font-size:11.5px;font-weight:500;letter-spacing:0;color:var(--dsw-alias-label-secondary,#667085);flex:none}
.ctfp-kpi__l{font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085);letter-spacing:.02em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctfp-section{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:var(--ctfp-radius);background:var(--dsw-alias-bg-layer-2,#eef1f6);padding:12px 14px;min-width:0}
/* —— 消融工作流（当前状态优先 + 三步建档弹窗）—— */
.ctfp-btn--primary{border-color:var(--dsw-alias-state-business-primary,#3b82f6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 10%,transparent);font-weight:650}
.ctfp-actionbar{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.ctfp-workbench{display:flex;flex-direction:column;gap:8px;min-width:0}
.ctfp-workbench__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.ctfp-workbench__identity{min-width:0}
.ctfp-workbench__title{font-size:15px;font-weight:680;line-height:1.45;overflow-wrap:anywhere}
.ctfp-workbench__meta{font-size:12px;color:var(--dsw-alias-label-secondary,#667085);overflow-wrap:anywhere}
.ctfp-workbench__hint{margin:0}
.ctfp-swarm{display:flex;flex-direction:column;gap:10px;margin:8px 0 4px;padding:12px 0 2px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));min-width:0}
.ctfp-swarm__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.ctfp-swarm__intro{min-width:180px;flex:1 1 260px}
.ctfp-swarm__intro h3{margin:0;font-size:13px;font-weight:680;line-height:1.5}
.ctfp-swarm__intro p{margin:2px 0 0;font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-swarm__controls{display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap}
.ctfp-swarm__limit{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-swarm__limit .ctfp-filter-sel{min-width:56px}
.ctfp-swarm__pulse{display:flex;align-items:center;gap:6px 16px;flex-wrap:wrap;padding:6px 10px;border-left:2px solid var(--dsw-alias-state-business-primary,#3b82f6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 6%,transparent);font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-swarm__issue{color:var(--dsw-alias-state-danger-primary,#b42318);font-weight:650}
.ctfp-swarm__scroll{overflow-x:auto;padding-bottom:4px;scrollbar-width:thin}
.ctfp-swarm__matrix{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.32));border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24))}
.ctfp-swarm__matrixhead,.ctfp-swarm__lane{display:grid;gap:8px;align-items:stretch;padding:7px 0}
.ctfp-swarm__matrixhead{font-size:10.5px;font-weight:650;letter-spacing:.04em;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-swarm__matrixhead>span{padding:0 8px}
.ctfp-swarm__lane{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.20))}
.ctfp-swarm__identity{display:flex;flex-direction:column;justify-content:center;gap:2px;min-width:0;padding:0 8px}
.ctfp-swarm__identity b{font-family:var(--ctfp-mono);font-size:13px;line-height:1.3}
.ctfp-swarm__identity span{font-size:11px;color:var(--dsw-alias-label-secondary,#667085);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctfp-swarm__cell{display:flex;flex-direction:column;gap:6px;min-width:0;padding:7px 9px;border-left:2px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));background:var(--dsw-alias-bg-layer-1,#f7f8fa)}
.ctfp-swarm__cell--live{border-left-color:var(--dsw-alias-state-business-primary,#3b82f6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 6%,transparent)}
.ctfp-swarm__cell--ok{border-left-color:var(--dsw-alias-state-success-primary,#22c55e)}
.ctfp-swarm__cell--bad{border-left-color:var(--dsw-alias-state-danger-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-danger-primary,#dc2626) 6%,transparent)}
.ctfp-swarm__celltop{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
.ctfp-swarm__round{font-family:var(--ctfp-mono);font-size:10.5px;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-swarm__state{font-size:11px;font-weight:650}
.ctfp-swarm__metrics{font-family:var(--ctfp-mono);font-size:10.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#667085);overflow-wrap:anywhere}
.ctfp-swarm__error{margin:0;max-height:96px;overflow:auto;font-size:11px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-state-danger-primary,#b42318)}
.ctfp-swarm__actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:auto}
.ctfp-swarm__actions .ctfp-btn{font-size:11px;padding:2px 7px}
@media(max-width:560px){.ctfp-swarm__controls{width:100%;justify-content:space-between}.ctfp-swarm__pulse{gap:4px 10px}}
.ctfp-primary-actions{margin-top:0}
.ctfp-foldbody{padding:4px 0 8px}
.ctfp-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.ctfp-field>label,.ctfp-field__label{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-field .ctfp-search{margin:0}
.ctfp-field__select{width:100%;max-width:none;box-sizing:border-box}
.ctfp-field textarea,.ctfp-wizard textarea{width:100%;min-height:88px;margin-top:0;font:inherit;font-size:12.5px;padding:8px 10px;border-radius:var(--ctfp-radius-sm);border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.4));background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);resize:vertical;box-sizing:border-box}
.ctfp-freeze-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px}
.ctfp-freeze-grid .ctfp-filter-sel{width:100%;max-width:none}
.ctfp-wizard{max-width:680px}
.ctfp-wizard__body{overflow:auto;padding:14px 18px 18px;display:flex;flex-direction:column;gap:14px}
.ctfp-wizard__steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:0;padding:0;list-style:none}
.ctfp-wizard__step{font-size:11.5px;padding:4px 2px 7px;border-bottom:2px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-wizard__step--on{border-bottom-color:var(--dsw-alias-state-business-primary,#3b82f6);color:var(--dsw-alias-label-primary,#1a1a1a);font-weight:650}
.ctfp-wizard__step--done{color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-wizard__steptitle{margin:0;font-size:14px;font-weight:650;line-height:1.5;outline:none}
.ctfp-wizard__footer{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 18px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24))}
.ctfp-wizard__footer .ctfp-actions{margin-top:0;justify-content:flex-end}
.ctfp-wizard__create-note{margin:0}
.ctfp-wizard__error{white-space:pre-wrap;overflow-wrap:anywhere}
.ctfp-review{display:grid;grid-template-columns:minmax(96px,.35fr) minmax(0,1fr);gap:8px 14px;margin:0;font-size:12.5px}
.ctfp-review dt{color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-review dd{margin:0;overflow-wrap:anywhere}
.ctfp-goal button:focus-visible,.ctfp-hist button:focus-visible,.ctfp-wizard__steptitle:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:2px}
@media(max-width:560px){.ctfp-helpmask{padding:12px}.ctfp-wizard__footer{align-items:flex-start;flex-wrap:wrap}.ctfp-review{grid-template-columns:1fr;gap:3px}.ctfp-review dd{margin-bottom:7px}}
.ctfp-seg{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 10px;padding:3px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.3));border-radius:10px;max-width:520px}
.ctfp-seg button{font:inherit;font-size:12.5px;border:0;background:transparent;padding:5px 13px;border-radius:7px;cursor:pointer;color:inherit;opacity:.7}
.ctfp-seg button.ctfp-seg--on{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.22));opacity:1;font-weight:620}
.ctfp-flow{display:flex;flex-wrap:wrap;gap:5px;margin:4px 0 10px}
.ctfp-flow__step{font-size:12px;padding:3px 11px;border-radius:999px;border:1px solid rgba(128,128,128,.42);opacity:.4;white-space:nowrap}
.ctfp-flow__step--done{opacity:.92;border-color:transparent;background:rgba(22,163,74,.15);color:#15803d}
.ctfp-flow__step--on{opacity:1;font-weight:640;border-color:transparent;background:rgba(59,130,246,.15);color:#1d4ed8}
.ctfp-goal{display:grid;grid-template-columns:repeat(auto-fill,minmax(228px,1fr));gap:8px;margin:6px 0}
.ctfp-goal button{text-align:left;font:inherit;font-size:12.5px;line-height:1.5;padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.35));cursor:pointer;background:transparent;color:inherit}
.ctfp-goal button:hover{border-color:rgba(128,128,128,.6)}
.ctfp-goal button.ctfp-goal--on{border-color:#2563eb;background:rgba(37,99,235,.09);font-weight:620}
.ctfp-goal__k{display:flex;align-items:center;gap:7px;font-weight:640;justify-content:space-between}
.ctfp-goal__m{font-size:11px;opacity:.72;margin-top:2px;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctfp-vt{margin-top:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.25));border-radius:10px;overflow:hidden;overflow-x:auto}
.ctfp-vt-head,.ctfp-vt-row{display:grid;grid-template-columns:44px minmax(120px,1.35fr) 44px 68px 62px 46px 42px 58px 60px minmax(96px,1fr);gap:4px;padding:5px 10px;font-size:12px;align-items:center;min-width:740px}
.ctfp-vt-head{font-weight:640;opacity:.78;background:rgba(128,128,128,.10)}
.ctfp-vt-row:not(:last-child){border-top:1px solid rgba(128,128,128,.16)}
.ctfp-vt-row--champ{background:rgba(22,163,74,.09)}
.ctfp-vt-row--rej{background:rgba(220,38,38,.07)}
.ctfp-vt__note{font-size:11px;opacity:.7}
details.ctfp-fold{margin:8px 0 2px;padding:5px 11px;border:1px dashed rgba(128,128,128,.42);border-radius:9px}
details.ctfp-fold summary{cursor:pointer;font-size:12px;opacity:.85;user-select:none}
details.ctfp-fold[open] summary{margin-bottom:4px}
.ctfp-fold textarea{width:100%;min-height:52px;margin-top:5px;font:inherit;font-size:12px;padding:7px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.4));background:transparent;color:inherit;resize:vertical;box-sizing:border-box}
.ctfp-mut{font-variant-numeric:tabular-nums;font-family:var(--ctfp-mono);font-size:11.5px}
.ctfp-hist{margin-top:8px;font-size:12px;display:flex;flex-wrap:wrap;gap:4px}
.ctfp-hist button{font:inherit;font-size:11.5px;border:0;background:transparent;color:inherit;cursor:pointer;opacity:.72;padding:2px 9px;border-radius:6px}
.ctfp-hist button:hover{opacity:1;background:rgba(128,128,128,.14)}
.ctfp-hist button.ctfp-hist--on{background:rgba(37,99,235,.13);opacity:1;font-weight:620}
.ctfp-picker{display:flex;flex-direction:column;gap:8px;margin:10px 0;padding:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:10px;background:var(--dsw-alias-bg-l1,rgba(128,128,128,.025))}
.ctfp-picker__filters{display:grid;grid-template-columns:minmax(150px,1fr) auto minmax(110px,.42fr) minmax(105px,.34fr);gap:7px;align-items:center}
.ctfp-picker__filters .ctfp-search{margin:0;min-width:0}.ctfp-picker__filters .ctfp-filter-sel{min-width:0;width:100%}
.ctfp-picker__meta{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-picker__bulk{margin:0;flex-wrap:wrap}.ctfp-picker__chips{display:flex;flex-wrap:wrap;gap:5px;max-height:92px;overflow:auto}
.ctfp-picker__chip{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));border-radius:999px;background:rgba(37,99,235,.08);color:inherit;padding:2px 8px;font-size:11px;cursor:pointer}
.ctfp-picker__rows{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));border-radius:8px;overflow:auto;max-height:330px}
.ctfp-picker__row{display:grid;grid-template-columns:20px minmax(130px,1fr) minmax(70px,.35fr) 64px 116px;gap:7px;align-items:center;padding:7px 9px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16));cursor:pointer;font-size:11.5px}
.ctfp-picker__row:last-child{border-bottom:0}.ctfp-picker__row:hover{background:rgba(37,99,235,.055)}.ctfp-picker__row--on{background:rgba(37,99,235,.09)}
.ctfp-picker__name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}.ctfp-picker__cat,.ctfp-picker__mode,.ctfp-picker__time{color:var(--dsw-alias-label-secondary,#667085);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctfp-picker__pager{display:flex;align-items:center;justify-content:center;gap:10px;font-size:11.5px}
.ctfp-archive-shelf{margin-top:12px}.ctfp-archive-list{display:flex;flex-direction:column;gap:5px;margin-top:8px}
.ctfp-archive-item{display:grid;grid-template-columns:minmax(120px,.7fr) minmax(120px,1fr) auto minmax(120px,.8fr);align-items:center;gap:8px;text-align:left;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));border-radius:8px;background:transparent;color:inherit;padding:7px 9px;cursor:pointer;font:inherit;font-size:11.5px}
.ctfp-archive-item:hover,.ctfp-archive-item--on{background:rgba(37,99,235,.075);border-color:rgba(37,99,235,.38)}.ctfp-archive-item__id{font-weight:650}.ctfp-archive-item__target,.ctfp-archive-item__counts{color:var(--dsw-alias-label-secondary,#667085);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctfp-drill-results{display:flex;flex-direction:column;gap:6px;margin-top:10px}.ctfp-drill-result{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:8px;padding:6px 9px}
.ctfp-drill-result summary{display:flex;justify-content:space-between;gap:10px;cursor:pointer}.ctfp-drill-record{margin-top:7px;padding-top:7px;border-top:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.25))}.ctfp-drill-record p{margin:3px 0;white-space:pre-wrap}.ctfp-drill-record code,.ctfp-report-path{display:block;overflow-wrap:anywhere;font-size:11px;margin-top:5px}
@media(max-width:620px){.ctfp-picker__filters{grid-template-columns:1fr auto}.ctfp-picker__filters .ctfp-filter-sel{grid-column:span 1}.ctfp-picker__row{grid-template-columns:20px minmax(120px,1fr) 70px}.ctfp-picker__mode,.ctfp-picker__time{display:none}.ctfp-archive-item{grid-template-columns:1fr auto}.ctfp-archive-item__target,.ctfp-archive-item__counts{grid-column:1/-1}}
[data-ds-dark-theme] .ctfp-flow__step--done{color:#4ade80;background:rgba(22,163,74,.2)}
[data-ds-dark-theme] .ctfp-flow__step--on{color:#93c5fd;background:rgba(37,99,235,.24)}
[data-ds-dark-theme] .ctfp-goal button.ctfp-goal--on{border-color:#60a5fa;background:rgba(37,99,235,.16)}
/* section 标题：小号加粗次级色，字距微收（中文友好，无大写强制） */
.ctfp-section h2{margin:0 0 10px;font-size:12.5px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-empty{padding:6px 2px;color:var(--dsw-alias-label-secondary,#667085);font-size:13px}
/* —— 训练场：记练表单 + 排行榜行（窄屏仍可读）—— */
.ctfp-cb{display:inline-flex;align-items:center;gap:5px;font-size:12.5px;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-cb input{margin:0}
.ctfp-arena-form{display:flex;flex-direction:column;gap:8px;padding:10px;border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.4));border-radius:10px;margin-top:14px}
.ctfp-arena-form .ctfp-search{margin-bottom:0}
.ctfp-arena-rows{display:flex;flex-direction:column;gap:6px;overflow:auto;max-height:300px}
.ctfp-arena-head{display:grid;grid-template-columns:110px 78px 70px 74px;align-items:center;gap:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085);padding:2px 10px 4px}
.ctfp-arena-row{display:grid;grid-template-columns:110px 78px 70px 74px;align-items:center;gap:8px;font-size:12.5px;background:var(--dsw-alias-bg-layer-1,#f7f8fa);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:8px;padding:6px 10px}
.ctfp-arena-row b{font-weight:600}
/* —— 自进化：研究队列卡 + RSI 提案流卡（生命周期配色）—— */
.ctfp-sev-rows{display:flex;flex-direction:column;gap:6px;overflow:auto;max-height:340px}
.ctfp-sev-row{display:grid;grid-template-columns:minmax(160px,1.4fr) minmax(120px,.8fr) auto;align-items:center;gap:10px;font-size:12.5px;background:var(--dsw-alias-bg-layer-1,#f7f8fa);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:8px;padding:6px 10px}
.ctfp-sev-row b{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctfp-sev-btns{display:inline-flex;gap:6px;flex-wrap:wrap}
.ctfp-btn--sm{font-size:12px;padding:3px 10px}
/* RSI 生命周期配色：提案=灰 → 批准=黄 → 采纳=绿；驳回=划线红 */
.ctfp-sev{font-size:11.5px;font-weight:500;border-radius:999px;padding:1px 8px;white-space:nowrap;flex:none}
.ctfp-sev--off{color:var(--dsw-alias-label-secondary,#667085);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.4))}
.ctfp-sev--yel{color:#92600a;background:#fff6d5;border:1px solid #e6c25a}
.ctfp-sev--grn{color:#1e7a34;background:#e2f5e7;border:1px solid #9fd9ae}
.ctfp-sev--rej{color:#b3261e;text-decoration:line-through;background:#fdeceb;border:1px solid #e7a9a5}
.ctfp-cats{display:flex;flex-direction:column;gap:8px}
.ctfp-catrow{display:grid;grid-template-columns:minmax(72px,120px) 1fr auto;align-items:center;gap:10px;font-size:13px}
.ctfp-catname{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctfp-bar{height:6px;border-radius:999px;background:color-mix(in srgb, var(--dsw-alias-label-primary,#1a1a1a) 9%, transparent);overflow:hidden;min-width:70px}
.ctfp-barfill{height:100%;border-radius:999px;background:var(--dsw-alias-state-business-primary,#3b82f6);min-width:0;transition:width .45s cubic-bezier(.4,0,.2,1)}
.ctfp-catcount{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#667085);white-space:nowrap}
.ctfp-search{width:100%;font:inherit;font-size:13px;color:var(--dsw-alias-label-primary,#1a1a1a);background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.45));border-radius:var(--ctfp-radius-sm);padding:7px 10px;margin-bottom:10px;box-sizing:border-box;transition:border-color .15s ease}
.ctfp-search:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:1px}
/* 分类下拉预选 */
.ctfp-filterbar{display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap}
.ctfp-count{font-size:12.5px;color:var(--dsw-alias-label-secondary,#667085);font-variant-numeric:tabular-nums;margin-left:auto;white-space:nowrap}
.ctfp-filter-sel{font:inherit;font-size:12.5px;color:var(--dsw-alias-label-primary,#1a1a1a);background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.45));border-radius:var(--ctfp-radius-sm);padding:4px 8px;max-width:220px}
.ctfp-filter-sel:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:1px}
/* 功能标签栏：active 下划线 + muted pill 背景（shadcn TabsList 口径） */
.ctfp-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));flex-wrap:wrap}
.ctfp-tab{font:inherit;font-size:13px;font-weight:500;cursor:pointer;color:var(--dsw-alias-label-secondary,#667085);background:none;border:none;border-bottom:2px solid transparent;border-radius:var(--ctfp-radius-sm) var(--ctfp-radius-sm) 0 0;padding:6px 12px;margin-bottom:-1px;transition:color .15s ease,border-color .15s ease,background-color .15s ease}
.ctfp-tab:hover:not(.ctfp-tab--on){color:var(--dsw-alias-label-primary,#1a1a1a);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.07))}
.ctfp-tab--on{color:var(--dsw-alias-state-business-primary,#3b82f6);border-bottom-color:var(--dsw-alias-state-business-primary,#3b82f6);font-weight:600;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.10))}
/* 标签角标：运行中/缺装/待审用小圆标；考核进行中用脉冲点（不抢标题视觉） */
.ctfp-tab__badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;margin-left:5px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1;font-variant-numeric:tabular-nums;vertical-align:1px}
.ctfp-tab__badge--run{color:#8a4b00;background:#ffe8bf;border:1px solid #e8b665}
.ctfp-tab__badge--warn{color:var(--dsw-alias-label-secondary,#667085);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35))}
.ctfp-tab__dot{display:inline-block;width:7px;height:7px;margin-left:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#22c55e);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 18%,transparent);vertical-align:1px;animation:ctfp-pulse 2.2s ease-in-out infinite}
/* —— 0.4.3 可发现性：头部状态行 / 命令速查浮层 / 待补战绩卡 —— */
/* 头部动作组（帮助 + 刷新并排，窄屏自动换行） */
.ctfp-head__acts{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
/* 常显状态行：引擎健康 + 待补战绩两枚药丸，任何标签页一眼可见 */
.ctfp-statusline{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex-basis:100%;margin-top:2px}
.ctfp-pill{font:inherit;font-size:11.5px;font-weight:600;cursor:pointer;border-radius:999px;padding:2px 11px;display:inline-flex;align-items:center;gap:5px;border:1px solid;font-variant-numeric:tabular-nums;transition:filter .15s ease,opacity .15s ease}
.ctfp-pill:hover:not(:disabled){filter:brightness(1.05)}
.ctfp-pill--ok{color:#1e7a34;background:#e2f5e7;border-color:#9fd9ae;cursor:default}
.ctfp-pill--bad{color:#b3261e;background:#fdeceb;border-color:#e7a9a5}
.ctfp-pill--wait{color:var(--dsw-alias-label-secondary,#667085);background:var(--dsh-alias-interactive-bg-hover,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12)));border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.35));cursor:default}
.ctfp-pill--warn{color:#8a4b00;background:#ffe8bf;border-color:#e8b665;box-shadow:inset 0 0 0 1px rgba(138,75,0,.12)}
/* 命令速查浮层：遮罩 + 居中卡片（overflow 内滚），Escape 可达 */
.ctfp-helpmask{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,#000 42%,transparent);padding:28px}
.ctfp-helpbox{background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));border-radius:var(--ctfp-radius-lg);box-shadow:0 18px 44px rgba(0,0,0,.22);max-width:860px;width:100%;max-height:min(84vh,760px);display:flex;flex-direction:column;overflow:hidden}
.ctfp-recordbox{max-width:560px}
.ctfp-recordbody{overflow:auto;padding:16px 18px 18px}
.ctfp-helpbox__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 18px 12px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24))}
.ctfp-helpbox__title{margin:0;font-size:15.5px;font-weight:680}
.ctfp-helpscroll{overflow:auto;padding:14px 18px 18px;display:flex;flex-direction:column;gap:16px}
.ctfp-helpgrp__t{margin:0 0 8px;font-size:12.5px;font-weight:680;color:var(--dsw-alias-label-primary,#1a1a1a);letter-spacing:.01em;border-left:3px solid var(--dsw-alias-state-business-primary,#3b82f6);padding-left:8px}
.ctfp-helptbl{width:100%;border-collapse:collapse;font-size:12.5px}
.ctfp-helptbl th{text-align:left;font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#667085);padding:4px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));white-space:nowrap}
.ctfp-helptbl td{padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16));vertical-align:top;line-height:1.5}
.ctfp-helptbl tr:last-child td{border-bottom:none}
.ctfp-helptbl td:last-child{white-space:nowrap}
.ctfp-helptbl__where{color:var(--dsw-alias-label-secondary,#667085);min-width:180px}
/* 待补战绩卡：警示容器（琥珀左边条），引擎态说明 + 条目列表 + 动作行 */
.ctfp-pending{display:flex;flex-direction:column;gap:6px;border:1px solid #e8b665;background:#fff9ee;border-radius:var(--ctfp-radius);padding:12px 14px;margin-bottom:12px}
[data-ds-dark-theme] .ctfp-pending{background:color-mix(in srgb,#8a4b00 14%,transparent);border-color:color-mix(in srgb,#e8b665 55%,transparent)}
.ctfp-pending__head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:space-between}
.ctfp-pending__list{display:flex;flex-direction:column;gap:5px;margin:2px 0 0;padding:0;list-style:none}
.ctfp-pending__list li{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px}
.ctfp-pending__name{font-weight:600;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctfp-pending__meta{color:var(--dsw-alias-label-secondary,#667085);font-size:11.5px;white-space:nowrap}
.ctfp-pending__actions{display:flex;align-items:center;gap:8px;margin-top:4px}
[data-ds-dark-theme] .ctfp-pill--ok{color:#7ee2a0}
[data-ds-dark-theme] .ctfp-pill--bad{color:#f3a29c}
[data-ds-dark-theme] .ctfp-pill--warn{color:#ffd39a}
[data-ds-dark-theme] .ctfp-helpbox{background:var(--dsw-alias-bg-base,#18181b)}
/* 知识库二级分段（不复用主标签下划线，避免两排 tab 视觉混淆） */
.ctfp-seg{display:inline-flex;align-items:center;gap:4px;padding:3px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#eef1f6);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));align-self:flex-start;max-width:100%;flex-wrap:wrap}
.ctfp-seg-btn{font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;color:var(--dsw-alias-label-secondary,#667085);background:transparent;border:1px solid transparent;border-radius:999px;padding:4px 12px;display:inline-flex;align-items:center;gap:6px;transition:background-color .15s ease,color .15s ease,box-shadow .15s ease}
.ctfp-seg-btn:hover:not(.ctfp-seg-btn--on){color:var(--dsw-alias-label-primary,#1a1a1a);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.10))}
.ctfp-seg-btn--on{color:var(--dsw-alias-label-primary,#1a1a1a);background:var(--dsw-alias-bg-base,#fff);border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.28));box-shadow:0 1px 2px rgba(0,0,0,.06);font-weight:600}
.ctfp-seg-count{font-size:10.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#667085);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));border-radius:999px;padding:0 6px;font-variant-numeric:tabular-nums}
[data-ds-dark-theme] .ctfp-seg{background:var(--dsw-alias-bg-layer-2,#18181b)}
[data-ds-dark-theme] .ctfp-seg-btn--on{background:var(--dsw-alias-bg-layer-1,#27272a)}
/* 说明性提示条：虚线容器里的纯说明文字（非错误/非加载） */
.ctfp-note--hint{padding:9px 12px;border-style:dashed;border-radius:var(--ctfp-radius-sm);font-size:12.5px}
/* 角色分工说明：两处演进标签各放一条，明确「改什么、不改什么」 */
.ctfp-role-note{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#667085);background:var(--dsw-alias-bg-layer-1,#f7f8fa);border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.35));border-radius:var(--ctfp-radius-sm);padding:8px 10px;margin:0 0 10px;white-space:pre-wrap}
/* 诊断输出：等宽、可横向滚动、有界高度（AI 运维可直接整段复制） */
.ctfp-pre{font-family:var(--ctfp-mono);font-size:11.5px;line-height:1.55;background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:var(--ctfp-radius-sm);padding:9px 11px;margin:8px 0 0;max-height:320px;overflow:auto;white-space:pre-wrap;word-break:break-word}
[data-ds-dark-theme] .ctfp-pre{background:var(--dsw-alias-bg-base,#18181b);color:var(--dsw-alias-label-primary,#e5e7eb)}
/* 知识库卡片深色兜底（2026-12-22：DSW 变量注入失效时卡片 fallback 浅色，
   补 [data-ds-dark-theme] + prefers-color-scheme 双保险，fallback 深色值） */
[data-ds-dark-theme] .ctfp-kpi,[data-ds-dark-theme] .ctfp-row,[data-ds-dark-theme] .ctfp-lesson,[data-ds-dark-theme] .ctfp-ledger,[data-ds-dark-theme] .ctfp-lessons{background:var(--dsw-alias-bg-layer-1,#18181b)}
@media (prefers-color-scheme:dark){.ctfp-kpi,.ctfp-row,.ctfp-lesson,.ctfp-ledger,.ctfp-lessons{background:var(--dsw-alias-bg-layer-1,#1a1a1a)}}
/* 题目详情页 */
.ctfp-detail{display:flex;flex-direction:column;gap:14px;padding:4px 2px 8px}
.ctfp-back{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:13px;font-weight:500;color:var(--dsw-alias-state-business-primary,#3b82f6);background:none;border:none;padding:4px 0;font-family:inherit;text-align:left}
.ctfp-back:hover:not(:disabled){text-decoration:underline}
.ctfp-back:disabled{opacity:.55;cursor:default}
.ctfp-detail__hero{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:var(--ctfp-radius-lg);background:var(--dsw-alias-bg-layer-1,#f7f8fa);padding:14px 16px;display:flex;flex-direction:column;gap:6px}
.ctfp-detail__nm{font-size:17px;font-weight:680;line-height:1.4;letter-spacing:-.01em}
.ctfp-detail__meta{font-size:12.5px;color:var(--dsw-alias-label-secondary,#667085);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ctfp-flagbox{display:inline-flex;align-items:center;gap:6px;max-width:100%;flex-wrap:wrap}
.ctfp-detail__flag{font-family:var(--ctfp-mono);font-size:12.5px;background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));border-radius:6px;padding:2px 9px;display:inline-block;max-width:100%;vertical-align:bottom;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:ltr}
.ctfp-chipok{font-size:11.5px;color:var(--dsw-alias-state-success-primary,#16a34a);border:1px solid transparent;background:color-mix(in srgb, var(--dsw-alias-state-success-primary,#22c55e) 13%, transparent);border-radius:999px;padding:2px 9px;white-space:nowrap}
.ctfp-summary{margin:0;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary,#1a1a1a);background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:8px;padding:8px 10px;white-space:pre-wrap;word-break:break-all;max-height:220px;overflow:auto}
.ctfp-detail__secs h2{margin:0 0 8px;font-size:13.5px;font-weight:600}
.ctfp-attempt{display:grid;grid-template-columns:76px 1fr auto;gap:10px;align-items:start;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));padding:7px 2px;font-size:12.5px}
.ctfp-attempt:last-child{border-bottom:none}
.ctfp-att__det{font-weight:600;font-size:12px}
.ctfp-att__detid{color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-att__time{color:var(--dsw-alias-label-secondary,#667085);font-size:11.5px;white-space:nowrap}
.ctfp-att__body{display:flex;flex-direction:column;gap:3px;min-width:0;word-break:break-word}
/* 详情页长列表有界滚动：时间线/经验超出视口时内部滚动，不撑破面板 */
.ctfp-detail__list{display:flex;flex-direction:column;gap:6px;max-height:340px;overflow:auto;padding-right:2px}
.ctfp-att__detail{color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-att__verdict{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;align-self:flex-start;font-size:11.5px}
.ctfp-lesson{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f7f8fa);padding:7px 10px;font-size:12.5px;display:flex;flex-direction:column;gap:3px}
.ctfp-lesson--click{cursor:pointer;transition:border-color .12s}
.ctfp-lesson--click:hover,.ctfp-lesson--open{border-color:var(--dsw-alias-border-strong,#9aa2af)}
.ctfp-lesson--open{background:var(--dsw-alias-bg-layer-2,#eef1f5)}
.ctfp-lesson-detail{border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.3));border-top:none;border-radius:0 0 8px 8px;margin-bottom:6px;padding:8px 10px;display:flex;flex-direction:column;gap:6px;font-size:12px;background:var(--dsw-alias-bg-base,#fff)}
[data-ds-dark-theme] .ctfp-lesson-detail{background:var(--dsw-alias-bg-base,#18181b)}
.ctfp-lesson b{font-weight:600}
.ctfp-tagbox{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ctfp-tags{display:inline-flex;gap:5px;flex-wrap:wrap}
.ctfp-tag{font-size:11px;color:var(--dsw-alias-label-secondary,#667085);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));border-radius:999px;padding:0 8px}
.ctfp-ledger{display:flex;flex-direction:column;gap:6px;max-height:440px;overflow:auto;padding-right:2px}
.ctfp-row--click{cursor:pointer}
.ctfp-row--click:hover{border-color:var(--dsw-alias-state-business-primary,#3b82f6);background:var(--dsw-alias-card-fill-hover,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.07)))}
.ctfp-row{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:var(--ctfp-radius-sm);background:var(--dsw-alias-bg-layer-1,#f7f8fa);padding:8px 10px;display:flex;flex-direction:column;gap:5px;transition:background-color .15s ease,border-color .15s ease}
.ctfp-row--solved{background:color-mix(in srgb, var(--dsw-alias-state-success-primary,#22c55e) 10%, transparent);border-color:var(--dsw-alias-state-success-primary,#22c55e);box-shadow:inset 3px 0 0 var(--dsw-alias-state-success-primary,#22c55e)}
.ctfp-rowtop{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ctfp-rownm{font-weight:600;font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
/* 徽标：shadcn Badge secondary 口径——muted 实底替代描边，语义色仅在小元素上 */
.ctfp-badge{font-size:11px;font-weight:500;border-radius:999px;padding:2px 9px;border:1px solid transparent;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#667085);white-space:nowrap}
.ctfp-badge--mode{border-color:transparent;background:color-mix(in srgb, var(--dsw-alias-state-business-primary,#3b82f6) 13%, transparent);color:var(--dsw-alias-state-business-primary,#2563eb)}
.ctfp-badge--learn{border-color:transparent;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-tertiary,#667085);font-style:italic}
.ctfp-badge--off{opacity:.55}
.ctfp-badge--ok{color:var(--dsw-alias-state-success-primary,#16a34a);background:color-mix(in srgb, var(--dsw-alias-state-success-primary,#22c55e) 13%, transparent);border-color:transparent}
.ctfp-learn-toggle{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--dsw-alias-label-secondary,#667085);cursor:pointer;font-weight:400}
.ctfp-learn-toggle input{margin:0}
.ctfp-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-secondary,#98a2b3);flex:none}
.ctfp-dot--ok{background:var(--dsw-alias-state-success-primary,#22c55e)}
.ctfp-rowfoot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ctfp-flag{font-family:var(--ctfp-mono);font-size:12.5px;background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));border-radius:6px;padding:1px 7px;display:inline-block;max-width:100%;vertical-align:bottom;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:ltr}
.ctfp-time{font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085);margin-left:auto;white-space:nowrap}
.ctfp-dets{display:flex;flex-direction:column;gap:6px;font-size:12.5px}
/* 失败画像行：3 列网格；语义类（可行动信号）琥珀色强调 */
.ctfp-erow{display:grid;grid-template-columns:minmax(140px,1.6fr) 64px 56px;gap:8px;align-items:center;padding:5px 2px;font-size:12.5px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18))}
.ctfp-erow:last-child{border-bottom:none}
.ctfp-erow--sem{color:var(--dsw-alias-state-warning-primary,#b45309)}
.ctfp-detrow{display:grid;grid-template-columns:minmax(96px,1.6fr) 66px 56px 56px 72px;gap:8px;align-items:center;padding:5px 2px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18))}
.ctfp-detrow:last-child{border-bottom:none}
.ctfp-dethead{color:var(--dsw-alias-label-secondary,#667085);font-weight:600}
.ctfp-lessons{display:flex;flex-direction:column;gap:6px;max-height:320px;overflow:auto;padding-right:2px}
.ctfp-lesson-dim{color:var(--dsw-alias-label-secondary,#667085);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
/* 工具行：操作按钮 + 计数徽标的标准布局（收编三处 inline style） */
.ctfp-toolbar{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px}
.ctfp-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px}
@media (max-width:480px){.ctfp-root{padding:14px}.ctfp-head{flex-direction:column}.ctfp-kpi__v{font-size:19px}.ctfp-catrow{grid-template-columns:84px 1fr auto}.ctfp-detrow{grid-template-columns:1fr 52px 48px 54px 60px;font-size:11.5px}
/* 训练场窄屏：排行列收紧，表单仍整行堆叠 */
.ctfp-arena-head,.ctfp-arena-row{grid-template-columns:86px 64px 58px 60px;font-size:11px}}
/* —— 提交确认卡 —— */
.ctfc-wrap{max-width:560px;width:100%;margin:0 auto;padding:0 4px}
.ctfc-card{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));border-radius:var(--ctfp-radius-lg);background:var(--dsw-alias-bg-layer-1,#f7f8fa);box-shadow:var(--dsw-elevation-panel);padding:14px 16px;display:flex;flex-direction:column;gap:10px;min-width:0}
.ctfc-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ctfc-title{font-weight:650;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ctfc-chip{font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));border-radius:999px;padding:1px 9px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px}
.ctfc-hint{font-size:12.5px;color:var(--dsw-alias-label-secondary,#667085);margin:0}
.ctfc-flag{font-family:var(--ctfp-mono);font-size:12.5px;background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));border-radius:6px;padding:2px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:ltr}
.ctfc-meta{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin:0;font-size:12.5px;color:var(--dsw-alias-label-secondary,#667085)}
.ctfc-meta b{font-weight:600;color:var(--dsw-alias-label-primary,#1a1a1a);word-break:break-all}
.ctfc-footer{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ctfc-btn{font:inherit;font-size:13px;cursor:pointer;border-radius:var(--ctfp-radius-sm);padding:6px 16px;transition:background-color .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease,transform .1s ease}
.ctfc-btn:active:not(:disabled){transform:translateY(1px)}
.ctfc-btn--primary{border:1px solid transparent;background:var(--dsw-alias-state-business-primary,#3b82f6);color:#fff;font-weight:500}
.ctfc-btn--primary:hover:not(:disabled){filter:brightness(.95)}
/* 深色主题下强调色变浅（business-primary 在 dark 为浅蓝），按钮文字反转为深灰保证对比度。 */
body[data-ds-dark-theme] .ctfc-btn--primary{color:var(--dsw-static-neutral-bluish-900,#111318)}
.ctfc-btn--ghost{border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.45));background:transparent;color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfc-btn--ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14))}
.ctfc-btn:disabled{opacity:.55;cursor:default}
.ctfc-status{font-size:12.5px;border-radius:8px;padding:6px 10px;margin:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap;white-space:pre-wrap}
.ctfc-status__detail{opacity:.85;font-size:12px}
.ctfc-status--ok{background:color-mix(in srgb, var(--dsw-alias-state-success-primary,#22c55e) 12%, transparent);color:var(--dsw-alias-state-success-primary,#22c55e)}
.ctfc-status--bad{background:rgba(220,38,38,.10);color:#dc2626}
.ctfc-status--wait{color:var(--dsw-alias-label-secondary,#667085)}
.ctfc-status b{font-weight:650}
@media (max-width:390px){.ctfc-chip{max-width:140px}.ctfc-flag{font-size:12px}}

/* —— 三界面：解题表单 / 正在解题状态板 / 工具管理 —— */
.ctfp-dock-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;margin-top:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.25));border-radius:var(--ctfp-radius-lg);background:var(--dsw-alias-bg-layer-02,var(--dsw-alias-bg-layer-01,#fff))}
.ctfp-dock-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.ctfp-dock-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-formgrid{display:grid;grid-template-columns:104px 1fr;gap:6px 8px;align-items:start}
.ctfp-formgrid>span{font-size:12px;color:var(--dsw-alias-label-secondary,#667085);padding-top:4px}
.ctfp-formgrid textarea{min-height:58px;resize:vertical;line-height:1.6;font-family:inherit}
.ctfp-attrow{display:flex;align-items:center;gap:8px}
.ctfp-flags{display:flex;flex-wrap:wrap;gap:6px}
.ctfp-sflag{font-family:var(--ctfp-mono);font-size:12px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));color:var(--dsw-alias-label-primary,#1a1a1a);max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;overflow-wrap:anywhere}
.ctfp-boards{display:flex;flex-direction:column;gap:10px}
.ctfp-scard{border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.25));border-radius:var(--ctfp-radius-lg);padding:10px 12px;display:flex;flex-direction:column;gap:8px;cursor:pointer;transition:background-color .15s ease,border-color .15s ease}
.ctfp-scard:hover{border-color:var(--dsw-alias-state-brand-primary,var(--dsw-alias-brand-primary,#3b82f6));background:var(--dsw-alias-card-fill-hover,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.06)))}
.ctfp-scard__top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
/* 启动中 spinner：旋转圆环 + 步骤提示，观感 100 倍 */
.ctfp-spinner{width:14px;height:14px;border:2px solid var(--dsw-alias-border-l4,rgba(128,128,128,.3));border-top-color:var(--dsw-alias-state-warning-primary,#f59e0b);border-radius:50%;animation:ctfp-spin .8s linear infinite;flex:none}
@keyframes ctfp-spin{to{transform:rotate(360deg)}}
.ctfp-scard__step{font-size:11px;color:var(--dsw-alias-label-secondary,#667085);font-style:italic}
.ctfp-scard__meta{font-size:12.5px;color:var(--dsw-alias-label-secondary,#667085);overflow-wrap:anywhere}
.ctfp-scard__telemetry{display:flex;flex-direction:column;gap:5px;padding:7px 0;border-top:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.18));font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-scard__facts{display:flex;flex-wrap:wrap;gap:4px 12px}
.ctfp-scard__fact{white-space:nowrap}
.ctfp-scard__stop{overflow-wrap:anywhere;white-space:pre-wrap}
.ctfp-route-hint{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-left:2px solid var(--dsw-alias-state-business-primary,#3b82f6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 5%,transparent);font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-route-hint__title{font-weight:650;color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-route-hint__mode{color:var(--dsw-alias-state-warning-primary,#d97706)}
.ctfp-candidates{display:flex;flex-direction:column;gap:7px;padding:9px 10px;border-left:2px solid var(--dsw-alias-state-business-primary,#3b82f6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 5%,transparent);min-width:0}
.ctfp-candidates__head{display:flex;flex-direction:column;gap:2px;min-width:0}
.ctfp-candidates__title{font-size:12px;font-weight:650;color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-candidates__hint,.ctfp-candidates__empty{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-candidate-list{display:flex;flex-direction:column;gap:5px;min-width:0}
.ctfp-candidate{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;min-width:0}
.ctfp-candidate__value{font-family:var(--ctfp-mono);font-size:12px;line-height:1.5;padding:3px 7px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));border-radius:6px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);overflow-wrap:anywhere;word-break:break-all;min-width:0}
.ctfp-candidate__copy{white-space:nowrap;min-width:58px;justify-content:center}
.ctfp-candidates__error{font-size:11.5px;color:var(--dsw-alias-state-danger-primary,#dc2626)}
.ctfp-solved-flag{display:flex;flex-direction:column;align-items:stretch;gap:6px;margin:8px 0;font-size:12px}
.ctfp-solved-flag .ctfp-filter-sel,.ctfp-solved-flag .ctfp-search{width:100%;max-width:none;margin:0;box-sizing:border-box}
.ctfp-scard__acts{display:flex;gap:8px;flex-wrap:wrap}
.ctfp-actions-note{font-size:12px;color:var(--dsw-alias-label-secondary,#667085)}
/* 状态行：圆点 + 状态文字的组合容器（点归点、字归字，两者不可塞进同一元素） */
.ctfp-runstate{display:inline-flex;align-items:center;gap:6px;flex:none;white-space:nowrap}
.ctfp-dot--run{width:9px;height:9px;border-radius:50%;background:var(--dsw-alias-state-warning-primary,#f59e0b);animation:ctfp-pulse 1.8s ease-in-out infinite}
.ctfp-dot--off{background:var(--dsw-alias-label-secondary,#98a2b3)}
@keyframes ctfp-pulse{0%,100%{box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f59e0b) 22%,transparent)}50%{box-shadow:0 0 0 6px color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f59e0b) 8%,transparent)}}
.ctfp-toolhead{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:6px 0 4px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085);border-bottom:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.25))}
.ctfp-toolrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border-bottom:1px dashed var(--dsw-alias-border-l3,rgba(128,128,128,.18));padding:8px 0;font-size:12.5px}
.ctfp-toolbtn{padding:2px 10px;font-size:12px}
.ctfp-toolrow .ctfp-toolname{min-width:128px}
.ctfp-toolrow>.ctfp-badge{flex:none}
.ctfp-toolrow>span.ctfp-toolstate{flex:none;display:inline-flex;align-items:center;gap:6px}
.ctfp-toolrow>.ctfp-tooldetail{flex-basis:100%;margin-top:2px;opacity:.85;word-break:break-all}
@media (max-width:390px){.ctfp-formgrid{grid-template-columns:1fr}.ctfp-toolrow .ctfp-toolname{min-width:104px}.ctfp-sflag{max-width:170px}}
/* v3：状态卡整卡可点（同 dsh-context 卡片交互）；题面/flag 长文溢出收敛；历史删除键 */
.ctfp-scard{position:relative}
.ctfp-scard--done{cursor:default}
.ctfp-scard--done:hover{border-color:var(--dsw-alias-border-l3,rgba(128,128,128,.25))}
.ctfp-scard__del{position:absolute;top:8px;right:10px;font-size:11px;line-height:1;opacity:.5;padding:4px 6px}
.ctfp-scard__del:hover{opacity:1}
/* v3：开始解题表单深色跟随——.ctfp-formlab/.ctfp-input-area 原无样式规则，
 * 原生控件不受主题 token 管辖，补齐 token 化规则后才随深色模式切换 */
.ctfp-formlab{display:block;font-size:12px;color:var(--dsw-alias-label-secondary,#667085);margin-top:6px}
.ctfp-input-area{width:100%;min-height:58px;resize:vertical;line-height:1.6;font-family:inherit;font-size:13.5px;color:var(--dsw-alias-label-primary,#1a1a1a);background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.45));border-radius:var(--ctfp-radius-sm);padding:7px 10px;box-sizing:border-box;transition:border-color .15s ease}
.ctfp-input-area:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:1px}
/* v3 修复：深色模式强制覆盖——即使 DSW token 未在 dark 下重新赋值也能显式跟随。
 * 现有代码仅在 .ctfc-btn--primary 上有一条 data-ds-dark-theme 规则（line 676），
 * 表单其余原生控件缺少覆盖，导致深色下回退到 #fff 兜底白底。 */
[data-ds-dark-theme] .ctfp-dock-card{background:var(--dsw-alias-bg-layer-02,#1e1e2e);border-color:var(--dsw-alias-border-l3,#3f3f46)}
[data-ds-dark-theme] .ctfp-dock-title{color:var(--dsw-alias-label-primary,#e5e7eb)}
[data-ds-dark-theme] .ctfp-dock-note{color:var(--dsw-alias-label-secondary,#9ca3af)}
[data-ds-dark-theme] .ctfp-formlab{color:var(--dsw-alias-label-secondary,#9ca3af)}
[data-ds-dark-theme] .ctfp-formgrid>span{color:var(--dsw-alias-label-secondary,#9ca3af)}
[data-ds-dark-theme] .ctfp-input-area{background:var(--dsw-alias-bg-base,#1e1e2e);color:var(--dsw-alias-label-primary,#e5e7eb);border-color:var(--dsw-alias-border-l4,#3f3f46)}
[data-ds-dark-theme] .ctfp-input-area:focus-visible{outline-color:var(--dsw-alias-state-business-primary,#60a5fa)}
[data-ds-dark-theme] .ctfp-attrow .ctfp-search,[data-ds-dark-theme] .ctfp-filter-sel,[data-ds-dark-theme] .ctfp-search{background:var(--dsw-alias-bg-base,#1e1e2e);color:var(--dsw-alias-label-primary,#e5e7eb);border-color:var(--dsw-alias-border-l4,#3f3f46)}
[data-ds-dark-theme] .ctfp-attrow .ctfp-search:focus-visible,[data-ds-dark-theme] .ctfp-filter-sel:focus-visible,[data-ds-dark-theme] .ctfp-search:focus-visible{outline-color:var(--dsw-alias-state-business-primary,#60a5fa)}
[data-ds-dark-theme] .ctfp-flags code{background:var(--dsw-alias-bg-base,#1e1e2e);color:var(--dsw-alias-label-primary,#e5e7eb);border-color:var(--dsw-alias-border-l2,#3f3f46)}
[data-ds-dark-theme] .ctfp-tooldetail{color:var(--dsw-alias-label-secondary,#9ca3af)}
[data-ds-dark-theme] .ctfp-scard{border-color:var(--dsw-alias-border-l3,#3f3f46)}
[data-ds-dark-theme] .ctfp-scard--done:hover{border-color:var(--dsw-alias-border-l3,#3f3f46)}
[data-ds-dark-theme] .ctfp-scard__del{color:var(--dsw-alias-label-secondary,#9ca3af)}
[data-ds-dark-theme] .ctfp-scard__del:hover{color:var(--dsw-alias-label-primary,#e5e7eb)}
[data-ds-dark-theme] .ctfp-sflag{color:var(--dsw-alias-label-primary,#e5e7eb);border-color:var(--dsw-alias-border-l3,#3f3f46)}
/* —— 开始解题 · 2026-12-16 UI refresh：内容主区 + 设置侧栏，首屏只留必要决策 —— */
.ctfp-dock-card{gap:0;padding:0;overflow:hidden;border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:var(--dsw-alias-bg-layer-02,var(--dsw-alias-bg-layer-01,#fff))}
.ctfp-dock-head{align-items:center;justify-content:flex-start;gap:12px;flex-wrap:nowrap;padding:20px 22px 18px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:linear-gradient(120deg,color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 6%,transparent),transparent 58%)}
.ctfp-dock-head__identity{display:flex;align-items:center;gap:12px;min-width:0}
.ctfp-dock-head__icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:40px;height:40px;border-radius:10px;color:var(--dsw-alias-state-business-primary,#3b82f6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 11%,transparent)}
.ctfp-solve-eyebrow{font-size:10.5px;font-weight:650;line-height:1.4;letter-spacing:.09em;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-dock-title{margin:2px 0 0;font-size:20px;font-weight:680;line-height:1.3;letter-spacing:-.02em}
.ctfp-dock-note{margin:4px 0 0;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-solve-layout{display:grid;grid-template-columns:minmax(0,1fr) 286px;align-items:stretch}
.ctfp-solve-main{display:flex;flex-direction:column;gap:16px;min-width:0;padding:20px 22px}
.ctfp-solve-identity{display:grid;grid-template-columns:minmax(0,.85fr) minmax(0,1.15fr);gap:12px}
.ctfp-solve-identity .ctfp-search{margin:0;min-width:0}
.ctfp-solve-side{display:flex;flex-direction:column;gap:16px;min-width:0;padding:20px 18px;border-left:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-1,#f7f8fa)}
.ctfp-solve-field{display:flex;flex-direction:column;gap:7px;min-width:0}
.ctfp-solve-label{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-size:12.5px;font-weight:650;line-height:1.5;color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-solve-label small{font-size:11px;font-weight:400;line-height:1.5;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-input-area{min-height:136px;padding:11px 12px;border-color:var(--dsw-alias-border-l3,rgba(128,128,128,.34));border-radius:var(--ctfp-radius);line-height:1.65}
.ctfp-input-area::placeholder,.ctfp-solve-main .ctfp-search::placeholder,.ctfp-solve-more .ctfp-search::placeholder{color:var(--dsw-alias-label-tertiary,#98a2b3);opacity:1}
.ctfp-attrow{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px}
.ctfp-attrow .ctfp-search{min-width:0;margin:0;padding-top:8px;padding-bottom:8px}
.ctfp-attrow .ctfp-btn{min-width:92px;justify-content:center;white-space:nowrap;padding-top:8px;padding-bottom:8px}
.ctfp-solve-mode{margin:0;padding:0;border:0}
.ctfp-solve-mode legend{width:100%;padding:0}
.ctfp-mode-options{display:grid;gap:8px;margin-top:8px}
.ctfp-mode-option{display:flex;align-items:flex-start;gap:9px;min-width:0;padding:10px 11px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.30));border-radius:var(--ctfp-radius-sm);background:var(--dsw-alias-bg-base,#fff);cursor:pointer;transition:border-color .15s ease,background-color .15s ease,box-shadow .15s ease}
.ctfp-mode-option:hover{border-color:var(--dsw-alias-state-business-primary,#3b82f6)}
.ctfp-mode-option--on{border-color:var(--dsw-alias-state-business-primary,#3b82f6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 7%,var(--dsw-alias-bg-base,#fff));box-shadow:inset 3px 0 0 var(--dsw-alias-state-business-primary,#3b82f6)}
.ctfp-mode-option input{flex:none;margin:3px 0 0;accent-color:var(--dsw-alias-state-business-primary,#3b82f6)}
.ctfp-mode-option:focus-within{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:2px}
.ctfp-mode-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.ctfp-mode-name{font-size:13px;font-weight:650;line-height:1.45;color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-mode-desc{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-solve-more{padding-top:14px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22))}
.ctfp-solve-more summary{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#667085);cursor:pointer;user-select:none}
.ctfp-solve-more summary:hover{color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-solve-more__body{display:flex;flex-direction:column;gap:12px;padding-top:12px}
.ctfp-solve-more .ctfp-search{margin:0}
.ctfp-flag-format{padding-top:14px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22))}
.ctfp-flag-format summary{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#667085);cursor:pointer;user-select:none}
.ctfp-flag-format__body{display:flex;flex-direction:column;gap:12px;padding-top:12px}
.ctfp-flag-format__hint{margin:0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-flag-format__grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.ctfp-flag-format .ctfp-search{margin:0;min-width:0}
.ctfp-solve-actions{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 22px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-1,#f7f8fa)}
.ctfp-solve-launch{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-solve-submit{min-width:132px;justify-content:center;padding:8px 18px;white-space:nowrap}
.ctfp-solve-submit::after{content:'→';font-size:15px;line-height:1}
.ctfp-solve-submit:disabled::after{content:none}
.ctfp-solve-feedback{margin:0 22px 16px}
.ctfp-solve-feedback .ctfc-status{width:100%;box-sizing:border-box;white-space:pre-wrap}
.ctfp-solve-confirm{margin:0 22px 16px;padding:12px 14px;border:1px solid var(--dsw-alias-state-warning-primary,#d97706);border-radius:var(--ctfp-radius-sm);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#d97706) 8%,transparent)}
.ctfp-solve-confirm p{margin:0 0 10px;font-size:12.5px}
.ctfp-solve-confirm__actions{display:flex;gap:8px;flex-wrap:wrap}
.ctfp-solve-live{margin:0 22px 18px}
@media(max-width:900px){.ctfp-solve-layout{grid-template-columns:1fr}.ctfp-solve-side{border-left:0;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22))}.ctfp-mode-options{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:560px){.ctfp-dock-head{padding:16px}.ctfp-dock-head__icon{width:36px;height:36px}.ctfp-dock-title{font-size:18px}.ctfp-solve-main,.ctfp-solve-side{padding:16px}.ctfp-solve-identity{grid-template-columns:1fr}.ctfp-mode-options{grid-template-columns:1fr}.ctfp-attrow{grid-template-columns:1fr}.ctfp-attrow .ctfp-btn{width:100%}.ctfp-solve-actions{align-items:stretch;flex-direction:column;gap:10px;padding:14px 16px}.ctfp-solve-submit{width:100%}.ctfp-solve-feedback,.ctfp-solve-confirm,.ctfp-solve-live{margin-left:16px;margin-right:16px}}
@media(prefers-reduced-motion:reduce){.ctfp-mode-option{transition:none}}
/* —— CTF2 平台看板（侧栏面板，复用 DSW 主题变量）—— */
.ctfp-ctf2panel{padding:14px;display:flex;flex-direction:column;gap:12px}
.ctfp-kpi-row{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.ctfp-kpi{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:10px;padding:9px 11px;background:var(--dsw-alias-bg-elevated,#fff)}
.ctfp-kpi-label{font-size:11px;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-kpi-num{font-size:20px;font-weight:700;margin-top:2px;font-variant-numeric:tabular-nums}
.ctfp-tabbar{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));overflow-x:auto}
.ctfp-tabbar .ctfp-tab{padding:7px 11px;font-size:12.5px;border-bottom:2px solid transparent}
.ctfp-tbl-wrap{overflow:auto;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:10px}
.ctfp-tbl{width:100%;border-collapse:collapse;font-size:12px;min-width:420px}
.ctfp-tbl th{position:sticky;top:0;background:var(--dsw-alias-bg-elevated,#f7f7f8);color:var(--dsw-alias-label-secondary,#667085);font-weight:600;text-align:left;padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));font-size:11px}
.ctfp-tbl td{padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-divider,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#1a1a1a);vertical-align:middle}
.ctfp-tbl tr:last-child td{border-bottom:none}
.ctfp-num{text-align:right;font-variant-numeric:tabular-nums}
.ctfp-mono{font-family:var(--dsw-alias-font-mono,'Cascadia Code',Consolas,monospace);font-size:11.3px;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.ctfp-comp-list{display:flex;flex-direction:column;gap:8px}
.ctfp-comp-card{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:10px;padding:11px 13px;background:var(--dsw-alias-bg-elevated,#fff)}
.ctfp-comp-name{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-comp-meta{font-size:11px;color:var(--dsw-alias-label-secondary,#667085);margin-top:4px}
/* —— Agent 竞技场（CTF2 平台，复用 dock-card 范式）—— */
.ctfp-arena-card{margin-bottom:14px}
.ctfp-arena-kpi{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding:0 16px 12px}
.ctfp-arena-kpi__cell{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:9px;padding:8px 10px;background:var(--dsw-alias-bg-layer-1,#f7f8fa)}
[data-ds-dark-theme] .ctfp-arena-kpi__cell{background:var(--dsw-alias-bg-base,#18181b)}
.ctfp-arena-kpi__label{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.ctfp-arena-kpi__num{font-size:17px;font-weight:700;margin-top:1px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#1a1a1a)}
.ctfp-arena-start{margin:0 16px 10px}
.ctfp-arena-list{display:flex;flex-direction:column;gap:5px;padding:0 16px 12px;max-height:240px;overflow:auto}
.ctfp-arena-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border:1px solid var(--dsw-alias-border-divider,rgba(128,128,128,.14));border-radius:8px}
.ctfp-arena-row__name{font-size:12px;color:var(--dsw-alias-label-primary,#1a1a1a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.ctfp-arena-row__cat{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#98a2b3);white-space:nowrap}
.ctfp-arena-comps{display:flex;flex-direction:column;gap:5px;padding:0 16px 14px;border-top:1px solid var(--dsw-alias-border-divider,rgba(128,128,128,.14))}
.ctfp-arena-comp{font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085)}
.ctfp-arena-empty{padding:0 16px 14px;color:var(--dsw-alias-label-secondary,#667085);font-size:12px}
.ctfp-arena-actions{display:flex;gap:8px;padding:0 16px 12px}
.ctfp-arena-fold{border-top:1px solid var(--dsw-alias-border-divider,rgba(128,128,128,.14));padding:4px 0 0}
.ctfp-arena-fold__head{width:100%;display:flex;justify-content:space-between;align-items:center;gap:8px;background:none;border:none;padding:9px 16px;font:inherit;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1a1a);cursor:pointer;text-align:left}
.ctfp-arena-fold__head:hover{background:var(--dsw-alias-bg-layer-1,#f7f8fa)}
.ctfp-arena-fold__arrow{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.ctfp-arena-compfold{border-top:1px solid var(--dsw-alias-border-divider,rgba(128,128,128,.14))}
.ctfp-arena-comp__body{padding:4px 16px 10px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#667085);display:flex;flex-direction:column;gap:8px}
.ctfp-arena-row__name--solved{color:var(--dsw-alias-state-success,#12996b);text-decoration:line-through;opacity:.7}
.ctfp-btn--danger{color:var(--dsw-alias-state-error,#d34a4a);border-color:var(--dsw-alias-state-error,#d34a4a)}
.ctfp-btn--danger:hover:not(:disabled){background:var(--dsw-alias-state-error,#d34a4a);color:#fff}
.ctfp-arena-modal{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;background:rgba(16,35,60,.45);padding:16px}
.ctfp-arena-modal__card{width:min(420px,100%);background:var(--dsw-alias-bg-layer-1,#f7f8fa);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));border-radius:14px;padding:18px 20px;box-shadow:0 20px 60px rgba(10,30,60,.25)}
[data-ds-dark-theme] .ctfp-arena-modal__card{background:var(--dsw-alias-bg-base,#18181b)}
.ctfp-arena-modal__title{font-size:15px;font-weight:700;color:var(--dsw-alias-label-primary,#1a1a1a);margin-bottom:8px}
.ctfp-arena-modal__body{font-size:12.5px;color:var(--dsw-alias-label-secondary,#667085);line-height:1.6;margin-bottom:16px}
.ctfp-arena-modal__actions{display:flex;gap:8px;justify-content:flex-end}
.ctfp-auto-mode__preset{display:flex;align-items:center;gap:8px;margin-bottom:16px}
.ctfp-auto-mode__preset-label{font-size:12.5px;color:var(--dsw-alias-label-secondary,#667085);white-space:nowrap}
.ctfp-auto-mode__preset-btn{padding:6px 14px;border-radius:8px;font-size:12px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));background:transparent;color:var(--dsw-alias-label-secondary,#667085);cursor:pointer;transition:.15s}
.ctfp-auto-mode__preset-btn--active{border-color:var(--dsw-alias-accent,#2b7de9);color:var(--dsw-alias-accent,#2b7de9);background:rgba(43,125,233,.08)}
.ctfp-auto-mode__preset-btn:hover{border-color:var(--dsw-alias-border-l3,rgba(128,128,128,.4))}
`

    /* <style> 描述同一元素在各树间复用：内容幂等，多份渲染无副作用。 */
    let styleElement = null
    function Styles() {
      if (styleElement === null) {
        styleElement = h('style', { id: STYLE_ID, 'data-plugin': 'dsh-ctfpilot' }, STYLE_TEXT)
      }
      return styleElement
    }

    /* ============================================================
     * 侧栏面板图标：雷达罗盘 + 旗帜/终端混合标记（纯填充图形）
     * ============================================================ */

    function CtfpilotPanelIcon(props) {
      const size = props && props.size ? num(props.size, 24) : 24
      // currentColor 跟随宿主图标配色：亮暗主题自动适配（原先硬编码 #3b82f6 不随主题）。
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', style: { color: 'inherit' } },
        // 罗盘外圈
        h('circle', { cx: 12, cy: 12, r: 8.6, stroke: 'currentColor', 'stroke-width': 2 }),
        // 雷达扇形扫描（当前色降透明度）
        h('path', { d: 'M12 12L16.45 7.55A6.3 6.3 0 0 1 16.45 16.45Z', fill: 'currentColor', opacity: 0.22 }),
        // 扫描回波亮点
        h('circle', { cx: 14.8, cy: 10.4, r: 1, fill: 'currentColor' }),
        h('circle', { cx: 10.2, cy: 14.8, r: 1.25, fill: 'currentColor' }),
        // 旗杆 + 三角旗（终端窗口意象）
        h('rect', { x: 14.8, y: 5.2, width: 1.5, height: 11, rx: 0.75, fill: 'currentColor' }),
        h('path', { d: 'M16.35 6.6L19.6 8.15L16.35 9.7Z', fill: 'currentColor' }),
      )
    }

    /** Agent 竞技场图标：奖杯（纯填充图形，currentColor 跟随主题）。 */
    function ArenaIcon(props) {
      const size = props && props.size ? num(props.size, 24) : 24
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', style: { color: 'inherit' } },
        h('path', { d: 'M7 4h10v2h3v3a4 4 0 0 1-4 4h-.5a6 6 0 0 1-3 3.46V18h3v2H8v-2h3v-1.54a6 6 0 0 1-3-3.46H5a4 4 0 0 1-4-4V6h3V4Z', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linejoin': 'round' }),
        h('path', { d: 'M5 6h14v1a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V6Z', fill: 'currentColor', opacity: 0.22 }),
        h('path', { d: 'M10 20h4', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round' }),
      )
    }
    /* ============================================================
     * 看板数据归一（Host /ctf-dashboard 结果的防御性解析）
     * ============================================================ */

    function normalizeBlob(raw) {
      const root = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const rawStats = root.stats && typeof root.stats === 'object' ? root.stats : {}
      const challs = Array.isArray(root.challs)
        ? root.challs
            .filter((c) => c && typeof c === 'object')
            .map((c) => ({
              id: str(c.id, ''),
              name: str(c.name, str(c.id, '')),
              cat: str(c.cat, ''),
              mode: str(c.mode, ''),
              solved: truthy(c.solved),
              flag: str(c.flag, ''),
              time: str(c.time, ''),
              // 'learn' = 只有学 writeup 的导入记录，不是真实解题；台账默认隐藏。
              kind: c.kind === 'learn' ? 'learn' : 'solve',
            }))
        : []
      const bycat = Array.isArray(root.bycat)
        ? root.bycat
            .filter((c) => c && typeof c === 'object')
            .map((c) => ({ cat: str(c.cat, ''), total: num(c.total, 0), solved: num(c.solved, 0) }))
        : []
      const lessons = Array.isArray(root.lessons)
        ? root.lessons
            .filter((l) => l && typeof l === 'object')
            .map((l) => ({
              id: str(l.id, ''),
              cat: str(l.cat, ''),
              tech: str(l.tech, ''),
              src: str(l.src, ''),
              snippet: str(l.snippet, ''),
              time: str(l.time, ''),
            }))
        : []
      const detectors = Array.isArray(root.detectors)
        ? root.detectors
            .filter((d) => d && typeof d === 'object')
            .map((d) => ({
              phase: str(d.phase, ''),
              detector: str(d.detector, ''),
              attempts: num(d.attempts, 0),
              hits: num(d.hits, 0),
            }))
        : []
      const modes = Array.isArray(root.modes)
        ? root.modes.filter((m) => m && typeof m === 'object')
        : []
      const errors = Array.isArray(root.errors)
        ? root.errors
            .filter((e) => e && typeof e === 'object')
            .map((e) => ({
              cls: str(e.cls, e.class || ''),
              count: num(e.count, 0),
              ok: num(e.ok, 0),
            }))
        : []

      // 缺项兜底：总数/已解从台账回填；通过率缺失时按已解/总数计算。
      const fallbackSolved = challs.reduce((n, c) => n + (c.solved ? 1 : 0), 0)
      const total = num(rawStats.total, challs.length)
      const solved = num(rawStats.solved, fallbackSolved)
      const rate =
        rawStats.rate === undefined || rawStats.rate === null || rawStats.rate === ''
          ? total > 0
            ? (solved / total) * 100
            : 0
          : num(rawStats.rate, 0)
      const stats = {
        total,
        solved,
        rate,
        checkpoints: num(rawStats.checkpoints, 0),
        lessons: num(rawStats.lessons, lessons.length),
        attempts: num(rawStats.attempts, 0),
        distinct: num(rawStats.distinct, 0),
        challs: num(rawStats.challs, challs.length),
      }
      // 待补战绩队列（0.4.3）：write-ahead 队列的面板视图，防御性归一化——
      // 缺失/形状不对时回 { count: 0, items: [] }（旧缓存/旧 Host 均安全）。
      const rawPW = root.pendingWins && typeof root.pendingWins === 'object' ? root.pendingWins : null
      const pendingWins = rawPW
        ? {
            count: num(rawPW.count, 0),
            items: (Array.isArray(rawPW.items) ? rawPW.items : [])
              .filter((p) => p && typeof p === 'object')
              .map((p) => ({ ts: str(p.ts, ''), name: str(p.name, ''), category: str(p.category, ''), flag: str(p.flag, ''), attempts: num(p.attempts, 0), stuck: truthy(p.stuck) })),
          }
        : { count: 0, items: [] }
      // —— 知识体系（evolve-20261201-01）：领域→题型两级映射，随看板下发。
      // 旧 Host / 旧缓存无该字段时归一化为 null，面板退回平铺下拉（兼容）。 */
      const rawTax = root.taxonomy && typeof root.taxonomy === 'object'
        && root.taxonomy.domains && typeof root.taxonomy.domains === 'object'
        ? root.taxonomy : null
      const taxonomy = rawTax
        ? {
            domains: Object.fromEntries(
              Object.entries(rawTax.domains)
                .filter(([, d]) => d && typeof d === 'object')
                .map(([dId, d]) => {
                  const cats = d.categories && typeof d.categories === 'object' ? d.categories : {}
                  return [dId, {
                    label: d.label && typeof d.label === 'object' ? d.label : {},
                    categories: Object.fromEntries(
                      Object.entries(cats)
                        .filter(([, c]) => c && typeof c === 'object')
                        .map(([cId, c]) => [cId, {
                          label: c.label && typeof c.label === 'object'
                            ? c.label
                            : { zh: str(c.zh, ''), en: str(c.en, '') },
                        }]),
                    ),
                  }]
                }),
            ),
          }
        : null
      refreshTaxLabelMap(taxonomy)
      return { stats, bycat, challs, lessons, detectors, modes, errors, pendingWins, taxonomy }
    }

    /* ===== 界面层题型翻译器（evolve-20261201-03：「界面给人看，功能给 AI 看」）
     * 数据层/引擎接口统一用高效 id（api-datasec——AI 读得快、路由/过滤/导出
     * 都是它），界面渲染时人看到中文标签（接口与 API 数据安全）；英文 id 退到
     * title 悬停对照。未注册/孤儿的 id 原样返回——让问题显形，不是掩盖。 */
    const TAX_LABEL_MAP = new Map()
    function refreshTaxLabelMap(taxonomy) {
      TAX_LABEL_MAP.clear()
      if (!taxonomy || !taxonomy.domains) return
      for (const d of Object.values(taxonomy.domains)) {
        for (const [cId, c] of Object.entries(d.categories || {})) {
          if (c && c.label && (c.label.zh || c.label.en)) TAX_LABEL_MAP.set(cId, c.label)
        }
      }
    }
    /** 界面显示文本：中文标签优先，无 label 的 id 原样返回。 */
    function catDisp(cat) {
      if (!cat) return ''
      const lab = TAX_LABEL_MAP.get(cat)
      if (!lab) return cat
      return lab[currentPanelLang] || lab.zh || lab.en || cat
    }
    /** 悬停对照：中文（id）双呈现，供需要 id 的场景（导出/排查）对照。 */
    function catTitle(cat) {
      const disp = catDisp(cat)
      return disp === cat ? cat : `${disp}（${cat}）`
    }

    /** 台账搜索串缓存：每行 name/cat/mode/flag 只小写拼接一次，输入时纯
     *  includes；WeakMap 不改数据形状，归一化对象被替换后自动回收。 */
    const challSearchCache = new WeakMap()
    function challSearchText(c) {
      let s = challSearchCache.get(c)
      if (s === undefined) {
        // 混合 id 与中文标签：显示层中文、数据层 id（双语都能搜到）。
        s = [c.name, c.cat, catDisp(c.cat), c.mode, c.flag].join('\n').toLowerCase()
        challSearchCache.set(c, s)
      }
      return s
    }

    /** 经验卡搜索串缓存：技术/分类/来源/摘要只拼接一次；输入时纯 includes。 */
    const lessonSearchCache = new WeakMap()
    function lessonSearchText(les) {
      let s = lessonSearchCache.get(les)
      if (s === undefined) {
        // 同台账：id 与中文标签都进搜索串（显示层是人可读的中文）。
        s = [les.cat, catDisp(les.cat), les.tech, les.src, les.snippet].join('\n').toLowerCase()
        lessonSearchCache.set(les, s)
      }
      return s
    }

    // 模块加载即恢复持久化看板：UI 重启后首帧直接渲染上次数据（stale-while-
    // revalidate 首步），后台再校验由 loadPanel 节流控制。注意必须放在
    // num/str/truthy 等 const 小工具与 normalizeBlob 定义之后执行——
    // normalizeBlob 内部引用它们，提前调用会踩 TDZ（浏览器二次启动必炸）。
    dashboardCache = readPersistedDashboard()

    // —— 通用面板数据缓存（2026-11-20 全界面推广：官方 sidebar-files 的
    // ready+refreshing 语义——数据在模块级 store 不在组件状态，重挂只读快照；
    // stale-while-revalidate：缓存命中立即上屏，节流窗口外后台静默再校验，
    // 内容级比较替换；有缓存时后台失败保留旧数据显示，无缓存才 error 显形）。
    // research-list / rsi-list / arena-stats / tools-status 持久化到 localStorage
    // （UI 重启后首帧直接渲染）；detail:<题> 仅内存（数据大且点击式进入）。
    const PANEL_REVALIDATE_MS = 30_000
    const PANELS_STORE_KEY = 'ctfpilot.panels.v1'
    const PERSISTED_PANEL_KEYS = new Set(['research-list', 'rsi-list', 'arena-stats', 'tools-status'])
    /** 主标签持久化键：交付级体验——重开面板落在上次所在屏；首访默认「开始解题」。 */
    const TAB_STORE_KEY = 'ctfpilot.tab.v1'
    const TAB_KEYS = new Set(['solve', 'solving', 'tools', 'knowledge', 'refinery', 'evolution'])
    /** key → { data: 归一化结果, fingerprint: string, at: number }。 */
    const panelCache = readPersistedPanels()
    /** 各 key 在途请求防重入。 */
    const panelInFlight = new Set()
    /** 工具动作跨挂载状态（2026-12-01 交付问题②）：busy/回执原本是
     *  ToolsPanel 的组件 state，切到其他标签即卸载丢失，按钮复位可再点
     *  （实锤冲突路——Host 侧另有在途锁兜底）。提升模块级：在途集合 +
     *  最近一次回执 + 完成广播；挂载实例订阅变更，切回时按钮仍禁用直到
     *  完成，回执也不丢。 */
    const toolActionState = { inflight: new Set(), last: null }
    let toolActionListeners = []
    function notifyToolActionChanged() {
      for (const fn of [...toolActionListeners]) fn()
    }
    /** 面板缓存订阅者：主面板标签角标（运行中/缺装/考核/待审）据此即时刷新。 */
    let panelCacheListeners = []
    function notifyPanelCacheChanged() {
      for (const fn of [...panelCacheListeners]) fn()
    }
    function subscribePanelCache(fn) {
      panelCacheListeners.push(fn)
      return () => { panelCacheListeners = panelCacheListeners.filter((x) => x !== fn) }
    }
    function readPersistedTab() {
      try {
        const v = localStorage.getItem(TAB_STORE_KEY)
        return TAB_KEYS.has(String(v)) ? String(v) : 'solve'
      } catch { return 'solve' }
    }
    function persistTab(key) {
      try { localStorage.setItem(TAB_STORE_KEY, String(key)) } catch { /* 隐私模式：仅本次会话 */ }
    }

    function readPersistedPanels() {
      try {
        const raw = localStorage.getItem(PANELS_STORE_KEY)
        const saved = raw ? JSON.parse(raw) : null
        const out = new Map()
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
          for (const [k, v] of Object.entries(saved)) {
            if (!PERSISTED_PANEL_KEYS.has(k) || !v || typeof v !== 'object') continue
            const data = v.data
            const shapeOk = Array.isArray(data) || (data && typeof data === 'object')
            if (!shapeOk || typeof v.at !== 'number' || !Number.isFinite(v.at)) continue
            out.set(k, {
              data,
              fingerprint: typeof v.fingerprint === 'string' ? v.fingerprint : JSON.stringify(data),
              at: v.at,
            })
          }
        }
        return out
      } catch {
        return new Map() // localStorage 不可用（Node 测试/隐私模式）：仅内存缓存
      }
    }

    function persistPanels() {
      try {
        const out = {}
        for (const key of PERSISTED_PANEL_KEYS) {
          const cur = panelCache.get(key)
          if (cur !== undefined) out[key] = { data: cur.data, fingerprint: cur.fingerprint, at: cur.at }
        }
        localStorage.setItem(PANELS_STORE_KEY, JSON.stringify(out))
      } catch { /* 配额/隐私模式：内存缓存仍有效 */ }
    }

    /** 读缓存：命中返回 { data, fingerprint, at }，无则 null。 */
    function panelCacheGet(key) {
      const cur = panelCache.get(key)
      return cur === undefined ? null : cur
    }

    /** 写缓存并持久化；返回内容是否变化（未变时调用方跳过 setState 防抖动）。 */
    function panelCacheSet(key, data) {
      const fingerprint = JSON.stringify(data)
      const prev = panelCache.get(key)
      const changed = prev === undefined || prev.fingerprint !== fingerprint
      panelCache.set(key, { data, fingerprint, at: Date.now() })
      if (changed) notifyPanelCacheChanged()
      persistPanels()
      return changed
    }

    // 测试钩子（verify-client 专用）：清空面板缓存 + 持久层，模拟「无缓存
    // 首挂」场景。真实环境无人调用；挂 window（client.js 无导出面），
    // 与 lib/index.js 的 resetPkgManagerCache 同款「仅测试用」惯例。
    try {
      window.__ctfpilotPanelCacheReset__ = () => {
        panelCache.clear()
        try { localStorage.removeItem(PANELS_STORE_KEY) } catch (_e) { /* localStorage 不可用 */ }
      }
    } catch (_e2) { /* window 不可用：跳过 */ }

    /* ============================================================
     * Feature 1 —— 侧栏全局面板（CtfpilotPanel）
     * ============================================================ */

    function KpiCard(props) {
      // 数字与单位基线对齐分排：大数字 23px + 单位 11.5px 灰（原先 `${value}${unit}`
      // 同字号同字重拼在一起，是排版最丑的一处）。title：指标释义悬停（交付
      // 整改：数字必须自带「算的是什么」）。
      return h(
        'div',
        { className: 'ctfp-kpi', title: props.title || undefined },
        h(
          'div',
          { className: 'ctfp-kpi__v' },
          props.value,
          props.unit ? h('span', { className: 'ctfp-kpi__u' }, props.unit) : null,
        ),
        h('span', { className: 'ctfp-kpi__l' }, props.label),
      )
    }

    function ModeRow(props) {
      const row = props.row
      const t = props.t
      const lang = cheatsheetLang(t)
      const raw = str(row.mode, '')
      const info = MODE_INFO[raw]
      const label = info ? (lang === 'zh' ? info.zh : info.en) : (raw || t('colMode'))
      const hint = info ? (lang === 'zh' ? info.hint.zh : info.hint.en) : ''
      const count = num(row.count, 0)
      const pct = Math.min(100, (count / Math.max(1, num(props.total, 0))) * 100)
      return h(
        'div',
        { className: 'ctfp-catrow', title: `${raw || ''}${hint ? '：' + hint : ''}` },
        h('span', { className: 'ctfp-catname' }, label),
        h('div', { className: 'ctfp-bar' }, h('div', { className: 'ctfp-barfill', style: { width: `${pct}%` } })),
        h('span', { className: 'ctfp-catcount' }, `${count}（${num(props.sharePct, 0)}%）`),
      )
    }

    function ErrorRow(props) {
      const er = props.er
      const t = props.t
      const lang = cheatsheetLang(t)
      const raw = str(er.cls, '')
      const info = ERR_CLASS_INFO[raw]
      const label = info ? (lang === 'zh' ? info.zh : info.en) : raw
      const hint = info ? (lang === 'zh' ? info.hint.zh : info.hint.en) : ''
      const count = num(er.count, 0)
      const share = num(props.sharePct, 0)
      // 语义类（semantic:*）是引擎 taxonomy v2 的可行动信号，用琥珀色；
      // 纯过程类（exec:* 等）为浅灰，视觉上区分优先级。
      const semantic = raw.indexOf('semantic:') === 0
      const merged = raw !== str(er.mergedInto, '') && str(er.mergedInto, '')
      return h(
        'div',
        {
          className: 'ctfp-erow' + (semantic ? ' ctfp-erow--sem' : ''),
          title: [raw, hint, merged ? `（已与 ${merged} 合并计数）` : '', t('errClassTitle')].filter(Boolean).join('\n'),
        },
        h('span', null, label),
        h('span', null, String(count)),
        h('span', null, `${share}%`),
      )
    }

    function LedgerRow(props) {
      const ch = props.ch
      const t = props.t
      const clickable = typeof props.onClick === 'function'
      return h(
        'div',
        {
          className:
            (ch.solved ? 'ctfp-row ctfp-row--solved' : 'ctfp-row') +
            (clickable ? ' ctfp-row--click' : ''),
          onClick: clickable ? () => { props.onClick(ch) } : undefined,
          role: clickable ? 'button' : undefined,
          tabIndex: clickable ? 0 : undefined,
          onKeyDown: clickable
            ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onClick(ch) } }
            : undefined,
        },
        h(
          'div',
          { className: 'ctfp-rowtop' },
          h('span', { className: ch.solved ? 'ctfp-dot ctfp-dot--ok' : 'ctfp-dot', 'aria-label': ch.solved ? t('solved') : t('unsolvedMark') }),
          h('span', { className: 'ctfp-rownm', title: ch.name }, ch.name),
          ch.cat ? h('span', { className: 'ctfp-badge', title: `${t('colCat')}: ${catTitle(ch.cat)}` }, catDisp(ch.cat)) : null,
          ch.mode ? h('span', { className: 'ctfp-badge ctfp-badge--mode', title: t('colMode') }, ch.mode) : null,
          ch.kind === 'learn' ? h('span', { className: 'ctfp-badge ctfp-badge--learn', title: t('learnOnlyTitle') }, t('learnBadge')) : null,
        ),
        h(
          'div',
          { className: 'ctfp-rowfoot' },
          ch.flag
            ? h('code', { className: 'ctfp-flag', title: ch.flag }, ch.flag)
            : h('span', { className: 'ctfp-flag' }, '—'),
          ch.time ? h('span', { className: 'ctfp-time' }, ch.time) : null,
        ),
      )
    }

    function DetectorRow(props) {
      const det = props.det
      const t = props.t
      const attempts = det.attempts
      const hits = det.hits
      const hitRate = attempts > 0 ? `${Math.round((hits / attempts) * 100)}%` : t('noHitRate')
      return h(
        'div',
        { className: 'ctfp-detrow' },
        h('span', { title: det.detector }, det.detector || '—'),
        h('span', { title: t('colPhase') }, det.phase || '—'),
        h('span', null, String(attempts)),
        h('span', null, String(hits)),
        h('span', { className: 'ctfp-catcount' }, hitRate),
      )
    }

    function LessonItem(props) {
      const les = props.les
      const t = props.t
      const clickable = typeof props.onClick === 'function' && String(les.id || '') !== ''
      const head = [catDisp(les.cat) || null, les.tech].filter(Boolean).join(' · ') || les.src || '—'
      const detail = [les.src, les.time].filter(Boolean).join(' · ')
      return h(
        'div',
        {
          className: 'ctfp-lesson' + (clickable ? ' ctfp-lesson--click' : '') + (props.expanded ? ' ctfp-lesson--open' : ''),
          onClick: clickable ? () => { props.onClick(les) } : undefined,
          role: clickable ? 'button' : undefined,
          tabIndex: clickable ? 0 : undefined,
          title: clickable ? t('lessonDetailHint') : undefined,
          onKeyDown: clickable
            ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onClick(les) } }
            : undefined,
        },
        h('div', null, h('b', null, head),
          props.expanded === true ? h('span', { className: 'ctfp-catcount' }, '▾') : h('span', { className: 'ctfp-catcount' }, '▸')),
        detail ? h('div', { className: 'ctfp-lesson-dim' }, detail) : null,
        les.snippet ? h('div', { className: 'ctfp-lesson-dim' }, les.snippet) : null,
      )
    }

    /* ============================================================
     * 经验卡详情展开块（0.4.6 交付整改：经验卡只能看 300 字截断简摘，
     * 无法看全文与 writeup 本体）。数据来自 /ctf-lesson-detail --id N；
     * 正文分两段折叠：默认前 60 行 + 「展开全文」；writeup 无本地本体
     * 文件时显式占位（远程源只有摘要），有则附绝对路径一键复制。
     * ============================================================ */
    function normalizeLessonDetail(raw) {
      const root = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const wu = root.writeup && typeof root.writeup === 'object' ? root.writeup : {}
      const ch = root.challenge && typeof root.challenge === 'object' ? root.challenge : null
      return {
        id: str(root.id, ''),
        cat: str(root.cat, ''),
        tech: str(root.tech, ''),
        whenToUse: str(root.when_to_use, ''),
        snippet: str(root.snippet, ''),
        tags: str(root.tags, ''),
        hitCount: num(root.hit_count, 0),
        successCount: num(root.success_count, 0),
        lastUsed: str(root.last_used, ''),
        time: str(root.time, ''),
        challenge: ch
          ? { id: str(ch.id, ''), name: str(ch.name, ''), solved: truthy(ch.solved), mode: str(ch.mode, '') }
          : null,
        writeup: {
          title: str(wu.title, ''),
          path: str(wu.path, ''),
          bytes: num(wu.bytes, 0),
          body: str(wu.body, ''),
        },
      }
    }

    function LessonDetailCard(props) {
      const t = props.t
      const rec = props.record
      const status = props.status
      const bodyFull = props.bodyFull === true
      if (status === 'loading') {
        return h('div', { className: 'ctfp-lesson-detail' }, h('span', { className: 'ctfp-lesson-dim', role: 'status' }, t('lessonDetailLoading')))
      }
      if (status === 'error' || !rec) {
        return h('div', { className: 'ctfp-lesson-detail' }, h('span', { className: 'ctfp-lesson-dim', role: 'alert' }, t('lessonDetailFailed')))
      }
      const statLine = t('lessonDetailStats', { hits: rec.hitCount, ok: rec.successCount }) +
        (rec.lastUsed ? ' · ' + t('lessonDetailLastUsed', { t: rec.lastUsed }) : '')
      const bodyLines = rec.writeup.body ? rec.writeup.body.split('\n') : []
      const shown = bodyFull ? bodyLines : bodyLines.slice(0, 60)
      return h(
        'div',
        { className: 'ctfp-lesson-detail' },
        // 适用时机（何时该召回这张卡）
        rec.whenToUse ? h('div', null, h('b', null, t('lessonDetailWhenToUse')), h('div', { className: 'ctfp-lesson-dim', style: { whiteSpace: 'normal' } }, rec.whenToUse)) : null,
        // 经验原文（库内 snippet 全文，不再 300 字截断）
        rec.snippet ? h('div', null, h('b', null, t('lessonDetailSnippet')), h('div', { className: 'ctfp-lesson-dim', style: { whiteSpace: 'normal' } }, rec.snippet)) : null,
        // 标签
        rec.tags ? h('div', null, h('b', null, t('lessonDetailTags')), ' ', h('span', { className: 'ctfp-badge' }, rec.tags)) : null,
        // 召回统计
        h('div', { className: 'ctfp-lesson-dim' }, statLine),
        // 来源题
        rec.challenge && rec.challenge.name
          ? h('div', { className: 'ctfp-lesson-dim' }, t('lessonDetailSource') + '：' + rec.challenge.name + (rec.challenge.solved ? '（' + t('solved') + '）' : ''))
          : null,
        // writeup 本体
        h('div', null,
          h('b', null, t('lessonDetailWriteup')),
          rec.writeup.path
            ? h('span', { className: 'ctfp-lesson-dim', style: { marginLeft: '6px', whiteSpace: 'normal' } },
                `${rec.writeup.title} · ${(rec.writeup.bytes / 1024).toFixed(1)}KB`,
                h('button', {
                  className: 'ctfp-btn', type: 'button',
                  style: { marginLeft: '6px' },
                  title: rec.writeup.path,
                  onClick: () => { void props.onCopyPath(rec.writeup.path) },
                }, props.pathCopied ? t('lessonCopyPathDone') : t('lessonCopyPath')))
            : h('span', { className: 'ctfp-lesson-dim', style: { marginLeft: '6px' } },
                rec.writeup.title ? `${rec.writeup.title} · ` + t('lessonDetailNoBody') : t('lessonDetailNoWriteup'))),
        bodyLines.length
          ? h('div', null,
              h('pre', { className: 'ctfp-pre', style: { maxHeight: bodyFull ? 'none' : '260px', overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, shown.join('\n') + (bodyFull || bodyLines.length <= 60 ? '' : '\n…')),
              bodyLines.length > 60
            ? h('button', { className: 'ctfp-btn', type: 'button', onClick: () => { props.onToggleBody() } },
                bodyFull ? t('lessonBodyCollapse') : t('lessonBodyExpand') + `（${bodyLines.length} 行）`)
            : null)
          : null,
      )
    }

    /**
     * 单题详情归一化：/ctf-challenge-detail 返回的原始记录的防御性解析。
     */
    function normalizeRecord(raw) {
      const root = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const attempts = Array.isArray(root.attempts)
        ? root.attempts
            .filter((a) => a && typeof a === 'object')
            .map((a) => ({
              phase: str(a.phase, ''),
              detector: str(a.detector, ''),
              detail: str(a.detail, ''),
              success: truthy(a.success),
              flag: str(a.flag, ''),
              error_class: str(a.error_class, ''),
              time: str(a.time, ''),
            }))
        : []
      const lessons = Array.isArray(root.lessons)
        ? root.lessons
            .filter((l) => l && typeof l === 'object')
            .map((l) => ({
              tech: str(l.tech, ''),
              src: str(l.src, ''),
              snippet: str(l.snippet, ''),
              tags: str(l.tags, ''),
              time: str(l.time, ''),
            }))
        : []
      return {
        id: str(root.id, ''),
        name: str(root.name, ''),
        category: str(root.category, ''),
        mode: str(root.mode, ''),
        solved: truthy(root.solved),
        flag: str(root.flag, ''),
        summary: str(root.summary, ''),
        createdAt: str(root.created_at, ''),
        attempts,
        lessons,
        attemptCount: num(root.attempt_count, attempts.length),
      }
    }

    /**
     * 题目详情页：该题元数据 + 解题时间线 + 本题经验。
     * 数据来自 /ctf-challenge-detail 命令（按 id 或 name 取最新一条记录），
     * 显式 loading / error 状态面；返回看板由 onBack 驱动。
     */
    function ChallengeDetail(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      const ch = props.challenge && typeof props.challenge === 'object' ? props.challenge : null
      const [record, setRecord] = useState(null)
      const [status, setStatus] = useState('loading') // loading | error | ok
      // 重取计数器：失败后点「重试」递增，驱动 useEffect 重跑。
      const [attempt, setAttempt] = useState(0)

      useEffect(() => {
        let alive = true
        // 详情缓存（仅内存）：返回看板再进同一题零等待；重试（attempt 递增）强制再校验。
        const cacheKey = `detail:${isNonEmptyString(ch.id) ? 'id:' + ch.id : 'name:' + String(ch.name || '')}`
        const cached = panelCacheGet(cacheKey)
        if (cached !== null) {
          setRecord(cached.data)
          setStatus('ok')
        }
        const force = attempt > 0
        if (!force && cached !== null && Date.now() - cached.at < PANEL_REVALIDATE_MS) {
          return () => { alive = false }
        }
        ;(async () => {
          try {
            const cmd = isNonEmptyString(ch.id)
              ? `/ctf-challenge-detail --id ${ch.id}`
              : `/ctf-challenge-detail --name "${String(ch.name || '').replace(/"/g, '')}"`
            const out = await panelDataFetch(cmd, { method: 'GET' })
            if (!alive) return
            const value = out && out.ok === true && out.value && typeof out.value === 'object' ? out.value : null
            const result = value && value.result && typeof value.result === 'object' ? value.result : null
            if (result && result.kind === 'success' && result.text !== undefined) {
              const parsed = JSON.parse(result.text)
              const rec = normalizeRecord(parsed)
              const changed = panelCacheSet(cacheKey, rec)
              if (!alive) return
              if (changed) setRecord(rec)
              setStatus('ok')
            } else {
              // 无缓存：失败显形；有缓存：保留旧数据（后台校验失败不打断显示）。
              if (alive && cached === null) setStatus('error')
            }
          } catch (_err) {
            if (alive) {
              if (cached === null) setStatus('error')
              else { try { console.error('[ctfpilot] detail revalidate failed:', _err) } catch (_c) { /* console 不可用 */ } }
            }
          }
        })()
        return () => { alive = false }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [ch, attempt])

      if (status === 'loading' && !record) {
        return h(
          'div',
          { className: 'ctfp-note', role: 'status' },
          h(
            'button',
            { className: 'ctfc-btn ctfc-btn--ghost', type: 'button', onClick: () => { if (props.onBack) props.onBack() } },
            t('detailBack'),
          ),
        )
      }
      if (status === 'error' && !record) {
        return h(
          'div',
          { className: 'ctfp-note', role: 'alert' },
          h(
            'button',
            { className: 'ctfc-btn ctfc-btn--ghost', type: 'button', onClick: () => { if (props.onBack) props.onBack() } },
            t('detailBack'),
          ),
          h('div', null, t('detailFailed')),
          h(
            'button',
            { className: 'ctfp-btn', style: { marginLeft: '10px' }, type: 'button', onClick: () => { setAttempt((n) => n + 1) } },
            t('retry'),
          ),
        )
      }

      const rec = record
      return h(
        'div',
        { className: 'ctfp-detail' },
        h(
          'button',
          {
            className: 'ctfp-back',
            type: 'button',
            onClick: () => { if (props.onBack) props.onBack() },
          },
          t('detailBack'),
        ),
        h(
          'div',
          { className: 'ctfp-detail__hero' },
          h('div', { className: 'ctfp-detail__nm' }, rec.name || ch.name || t('detailTitle')),
          h(
            'div',
            { className: 'ctfp-detail__meta' },
            rec.category ? h('span', { className: 'ctfp-badge', title: `${t('colCat')}: ${catTitle(rec.category)}` }, catDisp(rec.category)) : null,
            rec.mode ? h('span', { className: 'ctfp-badge ctfp-badge--mode' }, `${t('detailModeLabel')}: ${rec.mode}`) : null,
            rec.createdAt ? h('span', null, t('detailMeta', { t: rec.createdAt })) : null,
            rec.solved ? h('span', { className: 'ctfp-chipok' }, `✓ ${t('solved')}`) : null,
          ),
          rec.flag
            ? h('div', { className: 'ctfp-flagbox' },
                h('code', { className: 'ctfp-detail__flag' }, rec.flag))
            : null,
          rec.summary ? h('p', { className: 'ctfp-summary' }, rec.summary) : null,
        ),
        h(
          'section',
          { className: 'ctfp-section' },
          h(
            'h2',
            null,
            t('attemptsTitle'),
            h('span', { className: 'ctfp-catcount' }, t('attemptsCount', { n: rec.attemptCount })),
          ),
          rec.attempts.length === 0
            ? h('div', { className: 'ctfp-empty' }, t('noAttempts'))
            : h(
                'div',
                { className: 'ctfp-detail__list' },
                rec.attempts.map((a, i) =>
                h(
                  'div',
                  { key: `att-${i}-${a.detector || 'x'}`, className: 'ctfp-attempt' },
                  h('div', null,
                    h('span', { className: 'ctfp-att__det' }, a.detector || '—'),
                    h('div', { className: 'ctfp-att__detid' }, a.phase || '—')),
                  h('div', { className: 'ctfp-att__body' },
                    a.detail ? h('span', { className: 'ctfp-att__detail' }, a.detail) : null,
                    h('span', { className: 'ctfp-att__verdict' },
                      a.success
                        ? h('span', { className: 'ctfp-badge ctfp-badge--ok' }, `✓ ${t('attemptHit')}`)
                        : h('span', { className: 'ctfp-badge' }, `✗ ${t('attemptMiss')}`),
                      a.error_class ? h('span', { className: 'ctfp-badge' }, a.error_class) : null,
                      a.flag ? h('code', { className: 'ctfp-flag' }, a.flag) : null)),
                  a.time ? h('span', { className: 'ctfp-att__time' }, a.time) : null,
                ),
              ),
              ),
        ),
        h(
          'section',
          { className: 'ctfp-section' },
          h('h2', null, t('lessonsForTitle')),
          rec.lessons.length === 0
            ? h('div', { className: 'ctfp-empty' }, t('noLessons'))
            : h(
                'div',
                { className: 'ctfp-detail__list' },
                rec.lessons.map((les, i) =>
                h(
                  'div',
                  { key: `dles-${i}-${les.tech || 'x'}`, className: 'ctfp-lesson' },
                  h('div', null, h('b', null, les.tech || t('lessonsTitle'))),
                  les.src ? h('div', { className: 'ctfp-lesson-dim' }, les.src) : null,
                  les.snippet ? h('div', { className: 'ctfp-lesson-dim' }, les.snippet) : null,
                  les.tags ? h('div', { className: 'ctfp-tagbox' },
                    h('span', { className: 'ctfp-tags' },
                      parseLessonTags(les.tags).map((tag) => h('span', { key: `tag-${tag}`, className: 'ctfp-tag' }, tag)))) : null,
                ),
              ),
              ),
          ),
      )
    }

    /** 研究专题状态 → i18n 键（queued/drafting/ready-ingest/ingested，research.py TOPIC_STATUSES）。 */
    const RESEARCH_STATUSES = {
      queued: 'researchStQueued',
      drafting: 'researchStDrafting',
      'ready-ingest': 'researchStReady',
      ingested: 'researchStIngested',
    }

    /** RSI 提案状态 → 生命周期配色类（灰→黄→绿；rejected 划线红）。 */
    const RSI_STATUSES = {
      proposed: 'rsiStProposed',
      approved: 'rsiStApproved',
      adopted: 'rsiStAdopted',
      rejected: 'rsiStRejected',
    }
    function rsiBadgeCls(status) {
      if (status === 'proposed') return 'ctfp-sev ctfp-sev--off'
      if (status === 'approved') return 'ctfp-sev ctfp-sev--yel'
      if (status === 'adopted') return 'ctfp-sev ctfp-sev--grn'
      if (status === 'rejected') return 'ctfp-sev ctfp-sev--rej'
      return 'ctfp-sev ctfp-sev--off'
    }

    /** 归一化 /ctf-research list 输出：- [id] topic | 分类 | evidence N/2 | 状态 */
    function normalizeResearch(rawText) {
      const text = String(rawText == null ? '' : rawText)
      const items = []
      for (const line of text.split(/\r?\n/)) {
        const hit = line.match(
          /^\s*-\s*\[([^\]]+)\]\s*(.*?)\s*\|\s*(.*?)\s*\|\s*evidence\s*(\d+)\/(\d+)\s*\|\s*([\w-]+)/i,
        )
        if (!hit) continue
        items.push({
          id: hit[1],
          topic: hit[2],
          category: String(hit[3] || '').toLowerCase(),
          evidence: +hit[4],
          evidenceNeed: +hit[5],
          status: hit[6],
        })
      }
      return items
    }

    /** 归一化 /ctf-rsi list 输出：- [id] type | target -> status | why（why 截断保留，供悬停提示）。 */
    function normalizeRsi(rawText) {
      const text = String(rawText == null ? '' : rawText)
      const items = []
      for (const line of text.split(/\r?\n/)) {
        const head = line.match(/^\s*-\s*\[([^\]]+)\]\s*(.*)$/)
        if (!head) continue
        const segs = String(head[2]).split(/\s*\|\s*/)
        const mid = segs[1] || ''
        const arrow = mid.match(/^(.*?)\s*->\s*([\w-]+)$/)
        items.push({
          id: head[1],
          type: segs[0] || '',
          target: arrow ? arrow[1] : mid,
          status: arrow ? arrow[2] : '',
          why: segs.slice(2).join(' | ').trim().slice(0, 200),
        })
      }
      return items
    }

    /**
     * 系统演进（第六标签）：工装体检 + RSI 提案流 + 知识研究队列。
     * 定位：只演进工装本身（插件 / 预设 / 运行时接线），题库资产的优化在
     * 「题库精炼」。数据来自 /ctf-doctor、/ctf-rsi list、/ctf-research list；
     * 人审决策走 /ctf-rsi approve|reject|adopt PID --note …（采纳强制附带 eval-suite 提示）。
     * 自加载组件（ArenaPanel/ChallengeDetail 同款模式），不扰动主面板拉取；
     * 决策按钮走 state+ref 双写防双击；任一数据源失败只该卡内联报错，另一卡照常渲染；
     * 决策失败显式上屏引擎返回信息并附同动作重试（lastDecision）。
     */
    /* ============================================================
     * AblationFlow（2026-12-01 题库精炼/系统演进共用工作流组件）：
     * 统一的消融工作台——plan → gen（专职预设派发）→ ablate（refine:
     * ctf-quick 会话 × 影子库逐变体；evolve: 引擎 eval-suite 机器口径 +
     * 可选会话口径复测）→ eval（评价官派发）→ verdict/finalize|adopt。
     * 与引擎 ablation.py 的阶段状态机一一对应；所有动作都走
     * /ctf-refine|/ctf-evolve 命令桥（POST），派发类动作先
     * ensureSolveSession 建专用 worker 会话再注入，成功才跳转。
     * ============================================================ */

    function parseAbJson(text) {
      try {
        const v = JSON.parse(String(text))
        return v && typeof v === 'object' ? v : null
      } catch (_e) { return null }
    }

    /** ctf-refine/ctf-evolve 命令的通用调用面：返回 {ok, blob|text}。 */
    async function abCall(cmdLine, opts) {
      const out = await panelDataFetch(cmdLine, { method: 'POST', ...(opts && opts.sid ? { sid: opts.sid } : {}) })
      return remoteOutcome(out)
    }

    const AB_FINAL_LABEL = {
      champion: 'ablFinalChampion',
      alternate: 'ablFinalAlternate',
      dropped: 'ablFinalDropped',
      rejected: 'ablFinalRejected',
      hold: 'ablFinalHold',
      champion_missing: 'ablFinalMissing',
      incumbent: 'ablFinalIncumbent',
    }

    const AB_SWARM_STATUS_LABEL = {
      pending: 'ablSwarmPending', queued: 'ablSwarmQueued', dispatching: 'ablSwarmDispatching',
      preparing: 'ablSwarmPreparing', running: 'ablSwarmRunning', settling: 'ablSwarmSettling',
      completed: 'ablSwarmCompleted', succeeded: 'ablSwarmSucceeded', failed: 'ablSwarmFailed',
      error: 'ablSwarmError',
    }

    /** 三个题库精炼功能共用的全库选题器：筛选在 SQLite 服务端完成，选择跨页保留。 */
    function ChallengePicker(props) {
      const t = props.t
      const multiple = props.multiple === true
      const fixedStatus = ['solved', 'unsolved', 'all'].includes(props.status) ? props.status : 'all'
      const selected = Array.isArray(props.selected) ? props.selected.filter(Boolean) : []
      const selectedSet = new Set(selected)
      const pageSize = Math.max(5, Math.min(100, Number(props.pageSize) || 25))
      const [draftQuery, setDraftQuery] = useState('')
      const [query, setQuery] = useState('')
      const [category, setCategory] = useState('')
      const [sort, setSort] = useState('recent')
      const [page, setPage] = useState(0)
      const [data, setData] = useState({ items: [], total: 0, library_total: 0, categories: [] })
      const [status, setStatus] = useState('loading')
      const [error, setError] = useState('')
      const requestRef = useRef(0)
      const selectedRef = useRef(selected)
      const selectionVersionRef = useRef(0)
      const filterIdentity = JSON.stringify([query, category, sort, fixedStatus, props.requireFlag !== false])
      const filterRef = useRef(filterIdentity)
      selectedRef.current = selected
      filterRef.current = filterIdentity

      function commitSelection(next) {
        selectionVersionRef.current += 1
        props.onChange(next)
      }

      function command(offset, namesOnly) {
        const parts = ['/ctf-challenge-catalog --kind solve', '--status ' + fixedStatus,
          '--sort ' + sort, '--limit ' + (namesOnly ? 0 : pageSize), '--offset ' + (namesOnly ? 0 : offset)]
        if (query) parts.push('--query ' + shellArg(query))
        if (category) parts.push('--category ' + shellArg(category))
        if (props.requireFlag !== false && fixedStatus === 'solved') parts.push('--require-flag')
        if (namesOnly) parts.push('--names-only')
        return parts.join(' ')
      }

      async function load(offset) {
        const request = ++requestRef.current
        setStatus('loading'); setError('')
        try {
          const out = await panelDataFetch(command(offset, false), { method: 'POST' })
          const oc = remoteOutcome(out)
          if (!oc.ok) throw new Error(oc.text || t('errorState'))
          const blob = JSON.parse(oc.text)
          if (request !== requestRef.current) return
          setData({ items: Array.isArray(blob.items) ? blob.items : [], total: Number(blob.total) || 0,
            library_total: Number(blob.library_total) || 0,
            categories: Array.isArray(blob.categories) ? blob.categories : [],
            modes: Array.isArray(blob.modes) ? blob.modes : [] })
          setStatus('ok')
        } catch (err) {
          if (request !== requestRef.current) return
          setStatus('error'); setError(String((err && err.message) || err))
        }
      }

      useEffect(() => { void load(page * pageSize) }, [query, category, sort, page, fixedStatus])

      function choose(name) {
        if (!name) return
        if (!multiple) { commitSelection([name]); return }
        const next = new Set(selected)
        if (next.has(name)) next.delete(name)
        else next.add(name)
        commitSelection([...next])
      }
      function selectPage() {
        const next = new Set(selected)
        for (const row of data.items || []) next.add(row.name)
        commitSelection([...next])
      }
      async function selectAllFiltered() {
        const request = ++requestRef.current
        const filterAtStart = filterRef.current
        const selectionAtStart = selectionVersionRef.current
        setStatus('loading'); setError('')
        try {
          const out = await panelDataFetch(command(0, true), { method: 'POST' })
          const oc = remoteOutcome(out)
          if (!oc.ok) throw new Error(oc.text || t('errorState'))
          const blob = JSON.parse(oc.text)
          if (request !== requestRef.current || filterAtStart !== filterRef.current || selectionAtStart !== selectionVersionRef.current) return
          const names = Array.isArray(blob.names) ? blob.names.filter(Boolean) : []
          commitSelection(multiple ? [...new Set(selectedRef.current.concat(names))] : names.slice(0, 1))
          setStatus('ok')
        } catch (err) {
          if (request !== requestRef.current || filterAtStart !== filterRef.current) return
          setStatus('error'); setError(String((err && err.message) || err))
        }
      }
      function applySearch() { setPage(0); setQuery(String(draftQuery || '').trim()) }
      const pages = Math.max(1, Math.ceil((data.total || 0) / pageSize))
      const safePage = Math.min(page, pages - 1)

      return h('div', { className: 'ctfp-picker' },
        h('div', { className: 'ctfp-picker__filters' },
          h('input', {
            className: 'ctfp-search', value: draftQuery, ref: props.firstRef,
            placeholder: t('pickerSearchPh'), 'aria-label': t('pickerSearchPh'),
            onChange: (e) => setDraftQuery(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); applySearch() } },
          }),
          h('button', { className: 'ctfp-btn', type: 'button', onClick: applySearch }, t('pickerSearch')),
          h('select', {
            className: 'ctfp-filter-sel', value: category, 'aria-label': t('pickerCategory'),
            onChange: (e) => { setCategory(e.target.value); setPage(0) },
          }, [h('option', { key: 'all', value: '' }, t('filterAll'))].concat(
            (data.categories || []).map((c) => h('option', { key: c.id, value: c.id }, `${catDisp(c.id)} (${c.count})`)))),
          h('select', {
            className: 'ctfp-filter-sel', value: sort, 'aria-label': t('pickerSort'),
            onChange: (e) => { setSort(e.target.value); setPage(0) },
          }, [['recent', 'pickerSortRecent'], ['name', 'pickerSortName'], ['category', 'pickerSortCategory']].map(([v, k]) =>
            h('option', { key: v, value: v }, t(k))))),
        h('div', { className: 'ctfp-picker__meta' },
          h('span', null, t('pickerScope', { total: data.library_total || 0, matched: data.total || 0 })),
          h('b', null, t('pickerSelected', { n: selected.length }))),
        multiple ? h('div', { className: 'ctfp-actions ctfp-picker__bulk' },
          h('button', { className: 'ctfp-btn ctfp-btn--sm', type: 'button', disabled: !(data.items || []).length, onClick: selectPage }, t('pickerSelectPage')),
          h('button', { className: 'ctfp-btn ctfp-btn--sm', type: 'button', disabled: !data.total, onClick: () => { void selectAllFiltered() } }, t('pickerSelectFiltered', { n: data.total || 0 })),
          h('button', { className: 'ctfp-btn ctfp-btn--sm', type: 'button', disabled: !selected.length, onClick: () => commitSelection([]) }, t('pickerClear'))) : null,
        selected.length ? h('div', { className: 'ctfp-picker__chips' }, selected.slice(0, 40).map((name) =>
          h('button', { key: name, className: 'ctfp-picker__chip', type: 'button', title: t('pickerRemove'), onClick: () => {
            if (multiple) commitSelection(selected.filter((x) => x !== name))
            else commitSelection([])
          } }, name + ' ×')).concat(selected.length > 40 ? [h('span', { key: 'more' }, `+${selected.length - 40}`)] : [])) : null,
        status === 'error' ? h('div', { className: 'ctfc-status ctfc-status--bad', role: 'alert' },
          h('span', null, error), h('button', { className: 'ctfp-btn ctfp-btn--sm', type: 'button', onClick: () => { void load(safePage * pageSize) } }, t('retry'))) : null,
        status === 'loading' && !(data.items || []).length ? h('div', { className: 'ctfp-empty', role: 'status' }, t('loadingState')) :
          (data.items || []).length ? h('div', { className: 'ctfp-picker__rows' }, data.items.map((row) =>
            h('label', { key: row.id + ':' + row.name, className: 'ctfp-picker__row' + (selectedSet.has(row.name) ? ' ctfp-picker__row--on' : '') },
              h('input', { type: multiple ? 'checkbox' : 'radio', name: multiple ? undefined : 'ctfp-refine-target', checked: selectedSet.has(row.name), onChange: () => choose(row.name) }),
              h('span', { className: 'ctfp-picker__name' }, row.name),
              h('span', { className: 'ctfp-picker__cat' }, catDisp(row.cat)),
              h('span', { className: 'ctfp-picker__mode' }, row.mode || '—'),
              h('span', { className: 'ctfp-picker__time' }, row.time || '—')))) :
            h('div', { className: 'ctfp-empty' }, t('pickerEmpty')),
        h('div', { className: 'ctfp-picker__pager' },
          h('button', { className: 'ctfp-btn ctfp-btn--sm', type: 'button', disabled: safePage <= 0, onClick: () => setPage(Math.max(0, safePage - 1)) }, t('pickerPrev')),
          h('span', null, t('pickerPage', { page: safePage + 1, pages })),
          h('button', { className: 'ctfp-btn ctfp-btn--sm', type: 'button', disabled: safePage + 1 >= pages, onClick: () => setPage(Math.min(pages - 1, safePage + 1)) }, t('pickerNext'))))
    }

    /** 统一档案外观；kind/product 明确区分三类产物，内部存储仍可各自演进。 */
    function ArchiveShelf(props) {
      const items = Array.isArray(props.items) ? props.items : []
      if (!items.length) return null
      const t = props.t
      return h('details', { className: 'ctfp-fold ctfp-historyfold ctfp-archive-shelf' },
        h('summary', null, t('archiveShelfTitle', { product: props.product, n: items.length })),
        h('div', { className: 'ctfp-archive-list' }, items.map((x) => {
          const id = x.id || x.trial
          const counts = x.kind === 'drill'
            ? t('archiveDrillCounts', { solved: x.solved || 0, reported: x.reported || 0, total: x.total || 0, knowledge: x.knowledge || 0 })
            : x.kind === 'redrill'
              ? t('archiveRedrillCounts', { pass: x.pass || 0, total: (x.slots || []).length })
              : `${x.variants || 0} variants · ${x.runs || 0} runs`
          return h('button', {
            key: id, type: 'button', className: 'ctfp-archive-item' + (id === props.activeId ? ' ctfp-archive-item--on' : ''),
            onClick: () => props.onSelect(x),
          }, h('span', { className: 'ctfp-archive-item__id' }, id),
            h('span', { className: 'ctfp-archive-item__target' }, x.target || ''),
            h('span', { className: 'ctfp-pill ' + (x.status === 'done' ? 'ctfp-pill--ok' : x.status === 'aborted' || x.status === 'abandoned' ? 'ctfp-pill--bad' : 'ctfp-pill--wait') }, x.status || 'unknown'),
            h('span', { className: 'ctfp-archive-item__counts' }, counts))
        })))
    }

    function AblationFlow(props) {
      const t = props.t
      const mode = props.mode === 'evolve' ? 'evolve' : 'refine'
      const blob = props.blob || null
      const [targets, setTargets] = useState([])
      const [targetsStatus, setTargetsStatus] = useState('loading') // loading | ok | empty | error
      const [targetsError, setTargetsError] = useState('')
      const [list, setList] = useState([])
      const [activeId, setActiveId] = useState('')
      const [detail, setDetail] = useState(null)
      const [verdictRows, setVerdictRows] = useState(null)
      const [pickedName, setPickedName] = useState('')
      const [rounds, setRounds] = useState(2)
      const [targetKey, setTargetKey] = useState('')
      const [freeze, setFreeze] = useState([])
      const [prompt, setPrompt] = useState('')
      const [msg, setMsg] = useState('')
      const [msgKind, setMsgKind] = useState('')
      const [planOpen, setPlanOpen] = useState(false)
      const [planStep, setPlanStep] = useState(1)
      const [planError, setPlanError] = useState('')
      const [busy, setBusy] = useState(false)
      const busyRef = useRef(false)
      const [swarmRuns, setSwarmRuns] = useState({})
      const [swarmLimit, setSwarmLimit] = useState(3)
      const swarmRunsRef = useRef({})
      const swarmQueueRef = useRef([])
      const swarmActiveRef = useRef(new Map())
      const swarmLimitRef = useRef(3)
      swarmRunsRef.current = swarmRuns
      swarmLimitRef.current = swarmLimit
      const reloadRef = useRef(null)
      const activeIdRef = useRef('')
      const detailRequestRef = useRef(0)
      const planDialogRef = useRef(null)
      const planFirstRef = useRef(null)
      const planTriggerRef = useRef(null)
      const planStepTitleRef = useRef(null)
      activeIdRef.current = activeId

      const solved = (blob && Array.isArray(blob.challs) ? blob.challs : [])
        .filter((c) => c && c.solved === true)

      function note(kind2, text) { setMsgKind(kind2); setMsg(text) }

      async function load(force) {
        const cmd = mode === 'refine' ? 'ctf-refine' : 'ctf-evolve'
        const cacheKey = 'ablation-' + mode
        const cached = panelCacheGet(cacheKey)
        if (cached !== null && cached.data && Array.isArray(cached.data.list)) {
          setList((prev) => (prev === cached.data.list ? prev : cached.data.list))
          if (!activeIdRef.current && cached.data.activeId) {
            activeIdRef.current = cached.data.activeId
            setActiveId(cached.data.activeId)
          }
        }
        if (!force && cached !== null && Date.now() - cached.at < PANEL_REVALIDATE_MS) return
        try {
          const oc = await abCall('/' + cmd + ' status --as-json')
          const obj = parseAbJson(oc.text)
          if (!oc.ok || !obj) { if (cached === null) note('bad', oc.text); return }
          setList((prev) => (JSON.stringify(prev) === JSON.stringify(obj.trials || []) ? prev : (obj.trials || [])))
          let pick = activeIdRef.current || (cached && cached.data && cached.data.activeId) || ''
          if (!pick && Array.isArray(obj.trials) && obj.trials.length) {
            const live = obj.trials.find((x) => x.status !== 'done' && x.status !== 'aborted') || obj.trials[0]
            pick = live.id
          }
          panelCacheSet(cacheKey, { list: obj.trials || [], activeId: pick })
          if (pick && pick !== activeIdRef.current) {
            activeIdRef.current = pick
            setActiveId(pick)
          }
        } catch (e) {
          if (cached === null) note('bad', String((e && e.message) || e))
        }
      }

      async function loadDetail(force) {
        const trialId = activeIdRef.current
        const requestId = ++detailRequestRef.current
        if (!trialId) { setDetail(null); setVerdictRows(null); return }
        const cmd = mode === 'refine' ? 'ctf-refine' : 'ctf-evolve'
        try {
          const oc = await abCall('/' + cmd + ' status --trial ' + shellArg(trialId) + ' --as-json')
          // 轮询与手动切换可能并发：只有“仍是最新请求且仍选中该档案”的
          // 响应才能落屏，防止旧档案迟到后覆盖新选择。
          if (requestId !== detailRequestRef.current || trialId !== activeIdRef.current) return
          if (!oc.ok) return
          const d = parseAbJson(oc.text)
          if (d) {
            setDetail(d)
            reconcileSwarmRuns(d)
            if (d.verdict && d.verdict.rows) setVerdictRows((prev) => (prev === d.verdict.rows ? prev : d.verdict.rows))
          }
        } catch (_e) { /* 网络面失败：保留旧 detail 不闪屏 */ }
      }

      async function loadTargets(force) {
        if (mode !== 'evolve') return
        const cached = panelCacheGet('evolve-targets')
        if (cached !== null && Array.isArray(cached.data)) {
          setTargets((prev) => (prev === cached.data ? prev : cached.data))
          setTargetsStatus(cached.data.length ? 'ok' : 'empty')
          setTargetsError('')
        } else {
          setTargetsStatus('loading')
        }
        if (!force && cached !== null && Date.now() - cached.at < 10 * 60 * 1000) return
        try {
          const oc = await abCall('/ctf-evolve targets --as-json')
          if (!oc.ok) throw new Error(oc.text || t('errorState'))
          const obj = parseAbJson(oc.text)
          if (!obj || !Array.isArray(obj.targets)) {
            throw new Error(t('ablTargetsBadShape'))
          }
          panelCacheSet('evolve-targets', obj.targets)
          setTargets(obj.targets)
          setTargetsStatus(obj.targets.length ? 'ok' : 'empty')
          setTargetsError('')
        } catch (e) {
          // 旧数据可继续展示，但失败必须显形；无缓存时绝不能永久停在 loading。
          setTargetsStatus('error')
          setTargetsError(String((e && e.message) || e))
        }
      }

      async function reconcileActiveSwarmTrials() {
        if (mode !== 'refine' || !swarmActiveRef.current.size) return
        const trialIds = [...new Set([...swarmActiveRef.current.values()].map((task) => task.trial))]
        // The selected trial is already covered by loadDetail. Keep reconciling
        // other trials as well so changing archives cannot strand their slots or
        // stop the shared bounded queue from admitting the next runnable cell.
        await Promise.all(trialIds.filter((trialId) => trialId && trialId !== activeIdRef.current).map(async (trialId) => {
          try {
            const oc = await abCall('/ctf-refine status --trial ' + shellArg(trialId) + ' --as-json')
            if (!oc.ok) return
            const detailNow = parseAbJson(oc.text)
            if (detailNow) reconcileSwarmRuns(detailNow)
          } catch (_e) { /* retain slots and retry on the next poll */ }
        }))
      }

      useEffect(() => {
        void load()
        void loadTargets()
        const iv = setInterval(() => { void load(); void loadDetail(); void reconcileActiveSwarmTrials() }, mode === 'refine' ? 5000 : 15000)
        return () => { clearInterval(iv) }
      }, [])
      useEffect(() => { void loadDetail(true) }, [activeId])
      useEffect(() => {
        if (!planOpen || typeof document === 'undefined') return undefined
        const previous = document.activeElement
        const first = planFirstRef.current
        const dialog = planDialogRef.current
        if (first && typeof first.focus === 'function') first.focus()
        else if (dialog && typeof dialog.focus === 'function') dialog.focus()
        return () => {
          const target = planTriggerRef.current || previous
          if (target && typeof target.focus === 'function') target.focus()
        }
      }, [planOpen])
      useEffect(() => {
        if (!planOpen || planStep === 1 || typeof document === 'undefined') return
        const heading = planStepTitleRef.current
        if (heading && typeof heading.focus === 'function') heading.focus()
      }, [planOpen, planStep])

      function openPlan() {
        setPlanError('')
        setPlanStep(1)
        setPlanOpen(true)
        if (mode === 'evolve') void loadTargets()
      }

      function closePlan() {
        if (busyRef.current) return
        setPlanOpen(false)
        setPlanError('')
      }

      function onPlanDialogKey(e) {
        if (!e) return
        if (e.key === 'Escape' || e.key === 'Esc') {
          e.preventDefault()
          closePlan()
          return
        }
        if (e.key !== 'Tab' || typeof document === 'undefined') return
        const root = planDialogRef.current
        if (!root || typeof root.querySelectorAll !== 'function') return
        const nodes = [...root.querySelectorAll('button,input,select,textarea,[tabindex]:not([tabindex="-1"])')]
          .filter((el) => el && !el.disabled && typeof el.focus === 'function')
        if (!nodes.length) return
        const first = nodes[0]
        const last = nodes[nodes.length - 1]
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
      }

      function nextPlanStep() {
        if (planStep === 1) {
          if (mode === 'refine' && !String(pickedName || '').trim()) {
            setPlanError(t('ablPickChallengeRequired'))
            return
          }
          if (mode === 'evolve' && !targetKey) {
            setPlanError(t('ablPickTargetRequired'))
            return
          }
        }
        setPlanError('')
        setPlanStep(Math.min(3, planStep + 1))
      }

      async function withBusy(fn) {
        if (busyRef.current) return
        busyRef.current = true; setBusy(true)
        try { await fn() } finally { busyRef.current = false; setBusy(false) }
      }

      /** 派发类动作：建 worker 会话 → POST 命令（host 内切预设+注入）。 */
      async function dispatchToWorkerEx(workerKind, cmdLine, opts = {}) {
        let targetSid = ''
        let wsNote = ''
        try {
          const ensured = await ensureSolveSession(currentSessionId, t, workerKind)
          targetSid = ensured.sid
          wsNote = ensured.note || ''
        } catch (e2) {
          const message = String((e2 && e2.message) || e2)
          if (opts.requireNew) return { ok: false, sid: '', text: t('ablSwarmSessionRequired', { err: message.slice(0, 180) }) }
          wsNote = t('formWsFallback', { err: message.slice(0, 120) })
        }
        if (opts.requireNew && (!isNonEmptyString(targetSid) || targetSid === currentSessionId)) {
          return { ok: false, sid: '', text: t('ablSwarmSessionRequired', { err: wsNote || 'sessions.create fallback rejected' }) }
        }
        const routeSid = isNonEmptyString(targetSid) ? targetSid : currentSessionId
        try {
          const oc = await abCall(cmdLine, { sid: routeSid })
          return { ok: oc.ok, sid: targetSid || routeSid, note: wsNote, text: oc.text || '' }
        } catch (error) {
          return { ok: false, sid: targetSid || routeSid, note: wsNote, text: String((error && error.message) || error) }
        }
      }

      async function dispatchToWorker(workerKind, cmdLine) {
        const result = await dispatchToWorkerEx(workerKind, cmdLine)
        if (result.ok) {
          note('ok', (result.note ? result.note + '\n' : '') + t('ablDispatchOk'))
          if (isNonEmptyString(result.sid) && result.sid !== currentSessionId) {
            currentSessionId = result.sid
            notifySessionChanged()
            void openTargetSession(result.sid)
          }
          return true
        }
        note('bad', t('ablDispatchFailed') + result.text)
        return false
      }

      async function doPlan() {
        await withBusy(async () => {
          note('', '')
          setPlanError('')
          const failPlan = (text) => { setPlanError(text); note('bad', text) }
          let createdId = ''
          if (mode === 'refine') {
            const name = String(pickedName || '').trim()
            if (!name) { failPlan(t('ablPickChallengeRequired')); return }
            const oc = await abCall(`/ctf-refine plan --name ${shellArg(name)} --rounds ${rounds}` +
              (prompt ? ` --prompt ${shellArg(prompt)}` : ''))
            if (!oc.ok) { failPlan(oc.text); return }
            createdId = String((parseAbJson(oc.text) || {}).trial || '')
            note('ok', oc.text)
          } else {
            if (!targetKey) { failPlan(t('ablPickTargetRequired')); return }
            const frz = freeze.filter(Boolean).join(',') || ''
            const oc = await abCall(`/ctf-evolve plan --target ${shellArg(targetKey)}` +
              (frz ? ` --freeze ${shellArg(frz)}` : '') +
              (prompt ? ` --prompt ${shellArg(prompt)}` : '') +
              ` --rounds ${rounds}`)
            if (!oc.ok) { failPlan(oc.text); return }
            createdId = String((parseAbJson(oc.text) || {}).trial || '')
            note('ok', oc.text)
          }
          if (createdId) {
            // plan 的 JSON 首行是权威 trial ID；建档后直接进入新档案，
            // 不让既有 activeId 把用户留在旧实验。显式失效旧详情请求。
            detailRequestRef.current += 1
            activeIdRef.current = createdId
            setActiveId(createdId)
            setDetail(null)
            setVerdictRows(null)
          }
          panelCacheDeleteOnly('ablation-' + mode)
          await load(true)
          if (createdId) await loadDetail(true)
          setPlanOpen(false)
          setPlanStep(1)
          setPlanError('')
        })
      }

      function panelCacheDeleteOnly(key) {
        try { if (typeof window !== 'undefined' && window.__ctfpilotPanelCacheReset__) { /* 全重置太重：跳过 */ } } catch (_e) { /* 不适用 */ }
        panelCacheSet(key, null) // null 指纹变化 → 下次 load 必重验
      }

      async function doGen() {
        await withBusy(async () => {
          if (!activeId) return
          const cmd = mode === 'refine'
            ? `/ctf-refine gen --trial ${shellArg(activeId)}`
            : `/ctf-evolve gen --trial ${shellArg(activeId)}`
          await dispatchToWorker(mode === 'refine' ? 'CTF-refine-worker' : 'CTF-evolve-worker', cmd)
          await load(true); await loadDetail(true)
        })
      }

      function swarmTaskKey(task) {
        return `${task.trial}/${task.variant}/r${task.round}`
      }

      function updateSwarmRun(key, patch) {
        const previous = swarmRunsRef.current[key] || {}
        const next = { ...swarmRunsRef.current, [key]: { ...previous, ...patch, key, updated_at: Date.now() } }
        swarmRunsRef.current = next
        setSwarmRuns(next)
      }

      function reconcileSwarmRuns(detailNow) {
        if (mode !== 'refine' || !detailNow) return
        const live = Array.isArray(detailNow.live_runs) ? detailNow.live_runs : []
        const recorded = Array.isArray(detailNow.runs) ? detailNow.runs : []
        // Adopt every Host-active cell, including a run whose command response
        // was lost after injection or whose panel was remounted. This restores
        // both the concurrency slot and session link before pumpSwarm() runs.
        for (const host of live) {
          if (!['preparing', 'running', 'settling'].includes(host.phase)) continue
          const key = host.key || `${detailNow.trial}/${host.variant}/r${host.round}`
          if (swarmActiveRef.current.has(key)) continue
          const task = {
            key, trial: String(host.trial || detailNow.trial), variant: String(host.variant),
            round: Number(host.round) || 1, retry: true,
          }
          swarmActiveRef.current.set(key, task)
          updateSwarmRun(key, {
            phase: host.phase, sid: host.sid || '', error: host.error || '',
            trial: task.trial, variant: task.variant, round: task.round,
          })
        }
        let released = false
        for (const [key, task] of [...swarmActiveRef.current.entries()]) {
          if (task.trial !== detailNow.trial) continue
          const host = live.find((row) => row.key === key) || null
          const result = recorded.find((row) => row.vid === task.variant && Number(row.round) === Number(task.round)) || null
          const hostActive = host && ['preparing', 'running', 'settling'].includes(host.phase)
          if (hostActive || (!host && !result)) continue
          swarmActiveRef.current.delete(key)
          updateSwarmRun(key, {
            phase: (host && host.phase) || 'completed',
            error: (host && host.error) || '',
            reported: !!result || !!(host && host.reported),
          })
          released = true
        }
        if (released) pumpSwarm()
      }

      async function executeSwarmRun(task) {
        const key = task.key
        let keepSlot = false
        updateSwarmRun(key, { phase: 'dispatching', error: '', trial: task.trial, variant: task.variant, round: task.round })
        try {
          const cmd = `/ctf-refine ablate --trial ${shellArg(task.trial)} --variant ${shellArg(task.variant)} --round ${task.round}${task.retry ? ' --retry' : ''}`
          const result = await dispatchToWorkerEx('CTF-ablation-worker', cmd, { requireNew: true })
          if (!result.ok) {
            updateSwarmRun(key, { phase: 'error', sid: result.sid || '', error: t('ablDispatchFailed') + result.text })
            return
          }
          keepSlot = true
          updateSwarmRun(key, {
            phase: 'running', sid: result.sid || '', error: '', note: result.note || '',
            trial: task.trial, variant: task.variant, round: task.round,
          })
        } catch (error) {
          updateSwarmRun(key, { phase: 'error', error: String((error && error.message) || error) })
        } finally {
          if (!keepSlot) swarmActiveRef.current.delete(key)
          if (activeIdRef.current === task.trial) await loadDetail(true)
          if (!keepSlot) pumpSwarm()
        }
      }

      function pumpSwarm() {
        while (swarmActiveRef.current.size < swarmLimitRef.current && swarmQueueRef.current.length) {
          const task = swarmQueueRef.current.shift()
          if (!task || swarmActiveRef.current.has(task.key)) continue
          swarmActiveRef.current.set(task.key, task)
          void executeSwarmRun(task)
        }
      }

      function queueSwarmRuns(rows) {
        const queuedKeys = new Set(swarmQueueRef.current.map((task) => task.key))
        const tasks = []
        for (const row of rows) {
          if (!row || !row.retryable || queuedKeys.has(row.key) || swarmActiveRef.current.has(row.key)) continue
          queuedKeys.add(row.key)
          const task = {
            key: row.key, trial: activeIdRef.current, variant: row.vid,
            round: row.round, retry: !!row.hasResult || ['failed', 'error'].includes(row.phase),
          }
          tasks.push(task)
          updateSwarmRun(row.key, {
            phase: 'queued', error: '', trial: task.trial, variant: row.vid, round: row.round,
          })
        }
        if (!tasks.length) { note('bad', t('ablSwarmNoStartable')); return }
        swarmQueueRef.current.push(...tasks)
        note('ok', t('ablSwarmBatchQueued', { n: tasks.length, limit: swarmLimitRef.current }))
        pumpSwarm()
      }

      function doAblateAll() {
        queueSwarmRuns(swarmRows.filter((row) => row.retryable))
      }

      function doAblateOne(row) {
        queueSwarmRuns([row])
      }

      function cancelQueuedSwarmRun(row) {
        swarmQueueRef.current = swarmQueueRef.current.filter((task) => task.key !== row.key)
        const next = { ...swarmRunsRef.current }
        delete next[row.key]
        swarmRunsRef.current = next
        setSwarmRuns(next)
      }

      async function doAblateEngine() {
        await withBusy(async () => {
          const oc = await abCall(`/ctf-evolve ablate --trial ${shellArg(activeId)}`)
          note(oc.ok ? 'ok' : 'bad', oc.text)
          await load(true); await loadDetail(true)
        })
      }

      async function doBench(vid) {
        await withBusy(async () => {
          const cand = vid || ((detail && detail.variants || []).find((v) => v.role === 'candidate') || {}).vid
          if (!cand) return
          const roundsN = Math.max(1, (detail && detail.rounds) || 1)
          const done = ((detail && detail.variants.find((v) => v.vid === cand)) || {}).stats || {}
          const round = Math.min((done.runs || 0) + 1, roundsN)
          const ok = await dispatchToWorker('CTF-ablation-worker',
            `/ctf-evolve bench --trial ${shellArg(activeId)} --variant ${shellArg(cand)} --round ${round}`)
          if (ok) { await load(true); await loadDetail(true) }
        })
      }

      async function doRelease() {
        await withBusy(async () => {
          const oc = await abCall(`/ctf-evolve release --trial ${shellArg(activeId)}`)
          note(oc.ok ? 'ok' : 'bad', oc.text)
          await loadDetail(true)
        })
      }

      async function doEval() {
        await withBusy(async () => {
          const cmd = mode === 'refine'
            ? `/ctf-refine eval --trial ${shellArg(activeId)}`
            : `/ctf-evolve eval --trial ${shellArg(activeId)}`
          await dispatchToWorker('CTF-eval-worker', cmd)
          await load(true); await loadDetail(true)
        })
      }

      async function doVerdict() {
        await withBusy(async () => {
          const cmd = mode === 'refine' ? 'ctf-refine' : 'ctf-evolve'
          const oc = await abCall('/' + cmd + ' verdict --trial ' + shellArg(activeId) + ' --as-json')
          if (!oc.ok) { note('bad', oc.text); return }
          const obj = parseAbJson(oc.text)
          if (obj && obj.rows) setVerdictRows(obj.rows)
          await loadDetail(true)
          await load(true)
        })
      }

      async function doFinalize(confirm) {
        await withBusy(async () => {
          const oc = await abCall(`/ctf-refine finalize --trial ${shellArg(activeId)}` + (confirm ? ' --confirm' : ''))
          note(oc.ok ? 'ok' : 'bad', oc.text)
          await load(true); await loadDetail(true)
        })
      }

      async function doAdopt(confirm) {
        await withBusy(async () => {
          const oc = await abCall(`/ctf-evolve adopt --trial ${shellArg(activeId)}` + (confirm ? ' --confirm' : ''))
          note(oc.ok ? 'ok' : 'bad', oc.text)
          await load(true); await loadDetail(true)
        })
      }

      async function doRevert() {
        await withBusy(async () => {
          const oc = await abCall(`/ctf-evolve revert --trial ${shellArg(activeId)}`)
          note(oc.ok ? 'ok' : 'bad', oc.text)
          await loadDetail(true); await load(true)
        })
      }

      async function doAbort() {
        await withBusy(async () => {
          const cmd = mode === 'refine' ? 'ctf-refine' : 'ctf-evolve'
          const oc = await abCall('/' + cmd + ' abort --trial ' + shellArg(activeId))
          note(oc.ok ? 'ok' : 'bad', oc.text)
          await load(true); await loadDetail(true)
        })
      }

      // ---- 派生渲染状态 ----
      const d = detail
      const status = d ? d.status : ''
      const cands = d ? (d.variants || []).filter((v) => v.role === 'candidate') : []
      const roundsN = d ? Math.max(1, d.rounds || 1) : 1
      const runFull = d ? (d.runs_total >= d.runs_planned && d.runs_planned > 0) : false
      const evalFull = d ? (d.evals_done >= Math.max(cands.length, 1) && cands.length > 0) : false
      const localSwarm = Object.values(swarmRuns).filter((row) => row && row.trial === (d && d.trial))
      const hostSwarm = d && Array.isArray(d.live_runs) ? d.live_runs : []
      const recordedSwarm = d && Array.isArray(d.runs) ? d.runs : []
      const swarmRows = mode === 'refine' && d ? (d.variants || []).flatMap((variant) => (
        Array.from({ length: roundsN }, (_unused, index) => {
          const round = index + 1
          const key = `${d.trial}/${variant.vid}/r${round}`
          const local = localSwarm.find((row) => row.key === key) || null
          const host = hostSwarm.find((row) => row.key === key) || null
          const result = recordedSwarm.find((row) => row.vid === variant.vid && Number(row.round) === round) || null
          const localPhase = String(local && local.phase || '')
          const hostPhase = String(host && host.phase || '')
          let phase = ['queued', 'dispatching'].includes(localPhase)
            ? localPhase : (hostPhase || localPhase || (result ? 'completed' : 'pending'))
          const active = ['queued', 'dispatching', 'preparing', 'running', 'settling'].includes(phase)
          if (!active && result && result.correct) phase = 'succeeded'
          else if (!active && result && !['failed', 'error'].includes(phase)) phase = 'completed'
          return {
            key, vid: variant.vid, round, name: variant.name, role: variant.role,
            direction: variant.direction || '', phase, result, hasResult: !!result,
            active, sid: (local && local.sid) || (host && host.sid) || '',
            error: String((host && host.error) || (local && local.error) || ''),
            retryable: !active && !(result && result.correct) && status !== 'done' && status !== 'aborted',
          }
        })
      )) : []
      const swarmStartable = swarmRows.filter((row) => row.retryable)
      const swarmActiveCount = swarmRows.filter((row) => ['dispatching', 'preparing', 'running', 'settling'].includes(row.phase)).length
      const swarmQueuedCount = swarmRows.filter((row) => row.phase === 'queued').length
      const swarmIssueCount = swarmRows.filter((row) => row.retryable && (row.hasResult || ['failed', 'error'].includes(row.phase))).length
      const swarmGridStyle = { gridTemplateColumns: `minmax(150px,1.15fr) repeat(${roundsN}, minmax(168px,1fr))` }
      const vRows = verdictRows || (d && d.verdict && d.verdict.rows) || []
      const championRow = vRows.find((r) => r.final === 'champion') || null
      const doneAll = status === 'done'

      const stepState = (i) => {
        if (doneAll) return 'done'
        if (i === 0) return d ? 'done' : 'on'
        if (i === 1) return !d ? '' : (cands.length ? 'done' : 'on')
        if (i === 2) return runFull ? 'done' : (cands.length ? 'on' : '')
        if (i === 3) return evalFull ? 'done' : (runFull ? 'on' : '')
        if (i === 4) return championRow ? 'done' : (evalFull ? 'on' : '')
        return ''
      }

      // 变体表合并行：stats（进行中）+ verdict rows（判优后）
      const rowsMerged = (d ? d.variants : []).map((v) => {
        const vr = vRows.find((r) => r.vid === v.vid) || {}
        return {
          vid: v.vid, role: v.role, name: v.name, direction: v.direction || vr.direction || '',
          stats: v.stats || {}, runs: vr.runs !== undefined ? vr.runs : (v.stats || {}).runs || 0,
          correct: vr.correct_n,
          rate: vr.correct_rate, dur: vr.duration_ms_avg, tokens: vr.cost_tokens_avg,
          steps: vr.steps_avg, complexity: vr.complexity_first || '', score: vr.score,
          final: vr.final || (v.verdict === 'pending' ? '' : v.verdict), reason: vr.reason || '',
          paired_n: vr.paired_n, evidence_level: vr.evidence_level,
          duration_delta_ms: vr.duration_delta_ms, duration_delta_ci95: vr.duration_delta_ci95,
          interpretation: vr.interpretation || '',
          paired_n: vr.paired_n, evidence_level: vr.evidence_level,
          duration_delta_ms: vr.duration_delta_ms, duration_delta_ci95: vr.duration_delta_ci95,
          interpretation: vr.interpretation || '',
        }
      })

      const btn = (label, onClick, opts2) => h('button', {
        className: 'ctfp-btn' + (opts2 && opts2.primary ? ' ctfp-btn--primary' : ''), type: 'button',
        disabled: busy || (!(opts2 && opts2.noTrial) && !activeId) || (opts2 && opts2.disabled),
        title: (opts2 && opts2.title) || undefined,
        onClick: () => { void onClick() },
      }, label)

      let primaryAction = null
      if (d && status !== 'done' && status !== 'aborted') {
        if (mode === 'evolve' && d.hold) primaryAction = { label: t('ablBtnRelease'), run: doRelease, disabled: false }
        else if (!cands.length) primaryAction = { label: mode === 'refine' ? t('ablBtnGenRefine') : t('ablBtnGenEvolve'), run: doGen, disabled: runFull }
        else if (!runFull) {
          if (mode === 'refine') primaryAction = { label: t('ablSwarmStart', { n: swarmStartable.length }), run: doAblateAll, disabled: !swarmStartable.length }
          else if (mode === 'evolve') primaryAction = { label: t('ablBtnAblateEngine'), run: doAblateEngine, disabled: false }
        } else if (!evalFull) primaryAction = { label: t('ablBtnEval'), run: doEval, disabled: false }
        else if (!championRow) primaryAction = { label: t('ablBtnVerdict'), run: doVerdict, disabled: false }
      }
      const reviewTarget = mode === 'refine'
        ? pickedName
        : ((targets.find((g) => g.key === targetKey) || {}).label || targetKey)
      const reviewFreeze = freeze.filter(Boolean)
      const wizardStepLabels = [t('ablWizardStepTarget'), t('ablWizardStepConfig'), t('ablWizardStepReview')]

      return h(React.Fragment, null,
        h('div', { className: 'ctfp-actionbar' },
          h('button', {
            className: 'ctfp-btn ctfp-btn--primary', type: 'button', ref: planTriggerRef,
            onClick: openPlan, disabled: busy,
          }, t('ablNewArchive'))),
        // —— 当前档案：首屏保留状态、当前阶段和推荐下一步；并行矩阵逐格操作 ——
        d ? h('section', { className: 'ctfp-workbench', 'aria-label': t('ablTrialLabel') },
            h('div', { className: 'ctfp-workbench__head' },
              h('div', { className: 'ctfp-workbench__identity' },
                h('div', { className: 'ctfp-workbench__title' }, d.trial),
                h('div', { className: 'ctfp-workbench__meta' }, d.target_label || d.target)),
              h('span', { className: 'ctfp-pill ' + (status === 'done' ? 'ctfp-pill--ok' : status === 'aborted' ? 'ctfp-pill--bad' : 'ctfp-pill--wait') }, status)),
            h('div', { className: 'ctfp-workbench__meta' },
              `${t('ablRunProgress', { done: d.runs_total, want: d.runs_planned })} · ${t('ablEvalProgress', { n: d.evals_done, m: Math.max(cands.length, 0) })}`),
            d.environment ? h('div', { className: 'ctfp-workbench__meta' }, t('ablEnvironmentLine', {
              hash: String(d.environment.knowledge_sha256 || 'legacy').slice(0, 12),
              trajectory: (d.environment.isolation && d.environment.isolation.trajectory) || 'legacy-live',
            })) : null,
            d.environment ? h('div', { className: 'ctfp-workbench__meta' }, t('ablEnvironmentLine', {
              hash: String(d.environment.knowledge_sha256 || 'legacy').slice(0, 12),
              trajectory: (d.environment.isolation && d.environment.isolation.trajectory) || 'legacy-live',
            })) : null,
            h('div', { className: 'ctfp-flow', role: 'list', 'aria-label': t('ablFlowLabel') },
              [t('ablStepPlan'), t('ablStepGen'), t('ablStepAblate'), t('ablStepEval'), t('ablStepVerdict')]
                .map((label, i) => h('span', {
                  key: 'st' + i, role: 'listitem',
                  className: 'ctfp-flow__step ' + (stepState(i) === 'done' ? 'ctfp-flow__step--done' : stepState(i) === 'on' ? 'ctfp-flow__step--on' : ''),
                  'aria-current': stepState(i) === 'on' ? 'step' : undefined,
                }, stepState(i) === 'done' ? '✓ ' + label : label))),
            d.hint ? h('p', { className: 'ctfp-sub ctfp-workbench__hint' }, `${t('ablHintLabel')}：${d.hint}`) : null,
            d.hold ? h('div', { className: 'ctfc-status ctfc-status--wait', role: 'status' }, t('ablHoldNote')) : null,
            primaryAction
              ? h('div', { className: 'ctfp-actions ctfp-primary-actions' },
                  btn(primaryAction.label, primaryAction.run, { disabled: primaryAction.disabled, primary: true }))
              : h('p', { className: 'ctfp-sub ctfp-workbench__hint' }, t('ablNoPrimary')),
            mode === 'refine' && cands.length ? h('section', { className: 'ctfp-swarm', 'aria-labelledby': 'ctfp-swarm-title' },
              h('div', { className: 'ctfp-swarm__head' },
                h('div', { className: 'ctfp-swarm__intro' },
                  h('h3', { id: 'ctfp-swarm-title' }, t('ablSwarmTitle')),
                  h('p', null, t('ablSwarmSub'))),
                h('div', { className: 'ctfp-swarm__controls' },
                  h('label', { className: 'ctfp-swarm__limit' },
                    h('span', null, t('ablSwarmLimit')),
                    h('select', {
                      className: 'ctfp-filter-sel', value: String(swarmLimit),
                      'aria-label': t('ablSwarmLimit'),
                      onChange: (e) => {
                        const next = Math.max(1, Math.min(6, Number(e.target.value) || 3))
                        swarmLimitRef.current = next
                        setSwarmLimit(next)
                        pumpSwarm()
                      },
                    }, [1, 2, 3, 4, 5, 6].map((n) => h('option', { key: n, value: String(n) }, String(n))))),
                  h('button', {
                    className: 'ctfp-btn ctfp-btn--primary ctfp-btn--sm', type: 'button',
                    disabled: !swarmStartable.length, onClick: doAblateAll,
                  }, t('ablSwarmStart', { n: swarmStartable.length })))),
              h('div', { className: 'ctfp-swarm__pulse', role: 'status', 'aria-live': 'polite' },
                h('span', null, t('ablSwarmActive', { n: swarmActiveCount })),
                h('span', null, t('ablSwarmQueuedCount', { n: swarmQueuedCount })),
                h('span', { className: swarmIssueCount ? 'ctfp-swarm__issue' : '' }, t('ablSwarmFailures', { n: swarmIssueCount }))),
              h('div', { className: 'ctfp-swarm__scroll' },
                h('div', { className: 'ctfp-swarm__matrix', style: { minWidth: `${190 + roundsN * 184}px` } },
                  h('div', { className: 'ctfp-swarm__matrixhead', style: swarmGridStyle },
                    h('span', null, t('ablSwarmVariantLane')),
                    Array.from({ length: roundsN }, (_unused, i) => h('span', { key: `rh${i}` }, `r${i + 1}`))),
                  (d.variants || []).map((variant) => h('div', {
                    key: variant.vid, className: 'ctfp-swarm__lane', style: swarmGridStyle,
                  },
                    h('div', { className: 'ctfp-swarm__identity' },
                      h('b', null, variant.vid),
                      h('span', null, variant.role === 'incumbent' ? t('ablFinalIncumbent') : (variant.direction || variant.name))),
                    swarmRows.filter((row) => row.vid === variant.vid).map((row) => {
                      const stateClass = row.phase === 'succeeded' ? ' ctfp-swarm__cell--ok'
                        : ['failed', 'error'].includes(row.phase) ? ' ctfp-swarm__cell--bad'
                          : row.active ? ' ctfp-swarm__cell--live' : ''
                      return h('article', { key: row.key, className: 'ctfp-swarm__cell' + stateClass },
                        h('div', { className: 'ctfp-swarm__celltop' },
                          h('span', { className: 'ctfp-swarm__round' }, `${variant.vid} / r${row.round}`),
                          h('span', { className: 'ctfp-swarm__state' }, t(AB_SWARM_STATUS_LABEL[row.phase] || 'ablSwarmPending'))),
                        row.result ? h('div', { className: 'ctfp-swarm__metrics' },
                          `${t('ablColCorrect')} ${row.result.correct ? '1' : '0'} · ${row.result.steps || 0} ${t('ablColSteps')} · ${row.result.cost_tokens || 0} tokens`) : null,
                        row.error ? h('p', { className: 'ctfp-swarm__error', role: 'alert' }, row.error) : null,
                        h('div', { className: 'ctfp-swarm__actions' },
                          row.sid ? h('button', {
                            className: 'ctfp-btn ctfp-btn--sm', type: 'button',
                            onClick: () => { void openTargetSession(row.sid) },
                          }, t('ablSwarmOpenSession')) : null,
                          row.phase === 'queued' ? h('button', {
                            className: 'ctfp-btn ctfp-btn--sm', type: 'button',
                            onClick: () => cancelQueuedSwarmRun(row),
                          }, t('ablSwarmCancelQueue')) : null,
                          row.retryable ? h('button', {
                            className: 'ctfp-btn ctfp-btn--sm', type: 'button',
                            onClick: () => doAblateOne(row),
                          }, t(row.hasResult || ['failed', 'error'].includes(row.phase) ? 'ablSwarmRetry' : 'ablSwarmStartOne')) : null))
                    })))))
            ) : null,
            h('details', { className: 'ctfp-fold' },
              h('summary', null, t('ablMoreControls')),
              h('div', { className: 'ctfp-foldbody' },
                h('div', { className: 'ctfp-actions' },
                  status !== 'done' && status !== 'aborted' ? h(React.Fragment, null,
                    btn(mode === 'refine' ? t('ablBtnGenRefine') : t('ablBtnGenEvolve'), doGen, { disabled: runFull }),
                    mode === 'refine'
                      ? btn(t('ablSwarmStart', { n: swarmStartable.length }), doAblateAll, { disabled: !cands.length || !swarmStartable.length })
                      : h(React.Fragment, null,
                          btn(t('ablBtnAblateEngine'), doAblateEngine, { disabled: !cands.length }),
                          btn(t('ablBtnBench'), () => doBench(''), { disabled: !cands.length }),
                          btn(t('ablBtnRelease'), doRelease)),
                    btn(t('ablBtnEval'), doEval, { disabled: !cands.length }),
                  ) : null,
                  btn(t('ablBtnVerdict'), doVerdict, { disabled: !(runFull && d) }),
                  mode === 'refine'
                    ? (championRow
                        ? h(React.Fragment, null,
                            btn(t('ablBtnFinalize'), () => doFinalize(false)),
                            btn(t('ablBtnFinalizeConfirm'), () => doFinalize(true)))
                        : null)
                    : (championRow
                        ? h(React.Fragment, null,
                            btn(t('ablBtnAdopt'), () => doAdopt(false)),
                            btn(t('ablBtnAdoptConfirm'), () => doAdopt(true)))
                        : null),
                  mode === 'evolve' && status !== 'done' ? btn(t('ablBtnRevert'), doRevert) : null,
                  status !== 'done' && status !== 'aborted' ? btn(t('ablBtnAbort'), doAbort) : null,
                ),
                h('p', { className: 'ctfp-sub ctfp-workbench__hint' }, t('ablGateLegend')))),
            h('details', { className: 'ctfp-fold' },
              h('summary', null, t('ablMetricsFold', { n: rowsMerged.length })),
              h('div', { className: 'ctfp-foldbody' },
                rowsMerged.length ? h('div', { className: 'ctfp-vt' },
                  h('div', { className: 'ctfp-vt-head' }, [
                    t('ablColVid'), t('ablColDirection'), t('ablColRuns'), t('ablColDur'),
                    t('ablColTokens'), t('ablColSteps'), t('ablColCorrect'), t('ablColComplexity'),
                    t('ablColScore'), t('ablColVerdict'),
                  ].map((x, i) => h('span', { key: 'h' + i }, x))),
                  rowsMerged.map((r) => h('div', {
                    key: r.vid,
                    className: 'ctfp-vt-row ' + (r.final === 'champion' ? 'ctfp-vt-row--champ' : (r.final === 'rejected' ? 'ctfp-vt-row--rej' : '')),
                  },
                    h('b', null, r.vid),
                    h('span', { className: 'ctfp-vt__note', title: r.reason || r.name || '' },
                      r.role === 'incumbent' ? t('ablFinalIncumbent') : (r.direction || r.name || '')),
                    h('span', { className: 'ctfp-mut' }, String(r.runs)),
                    h('span', { className: 'ctfp-mut' }, r.dur ? (r.dur >= 1000 ? (r.dur / 1000).toFixed(1) + 's' : r.dur + 'ms') : '—'),
                    h('span', { className: 'ctfp-mut' }, r.tokens ? String(r.tokens) : '—'),
                    h('span', { className: 'ctfp-mut' }, r.steps ? String(r.steps) : '—'),
                    h('span', { className: 'ctfp-mut' }, r.rate !== undefined ? (Math.round(r.rate * 100) + '%') : (r.stats && r.stats.correct !== undefined ? (r.stats.correct + '/' + (r.stats.runs || 0)) : '—')),
                    h('span', { className: 'ctfp-mut' }, r.complexity || '—'),
                    h('span', { className: 'ctfp-mut' }, r.score !== undefined && r.score !== null ? r.score.toFixed(3) : '—'),
                    h('span', { title: `${r.reason || ''}${r.paired_n !== undefined ? `\n${t('ablPairedEvidence', { n: r.paired_n || 0, level: r.evidence_level || 'unknown' })}${r.interpretation ? '\n' + r.interpretation : ''}` : ''}` }, t(AB_FINAL_LABEL[r.final] || r.final || 'ablFinalHold')),
                  ))) : h('div', { className: 'ctfp-empty' }, t('ablNoCandidates')),
                vRows.length ? h('p', { className: 'ctfp-role-note ctfp-workbench__hint' }, t('ablVerdictNotes')) : null,
                vRows.length ? h('p', { className: 'ctfp-role-note ctfp-workbench__hint' }, t('ablEvidenceNote')) : null)),
          )
          : h('div', { className: 'ctfp-note ctfp-note--hint' }, t('ablTrialEmpty')),
        // —— 动作回执不被折叠；后台刷新不抢焦点 ——
        msg || busy ? h('div', {
          className: msgKind === 'bad' ? 'ctfc-status ctfc-status--bad' : msgKind === 'ok' ? 'ctfc-status ctfc-status--ok' : 'ctfc-status ctfc-status--wait',
          role: msgKind === 'bad' ? 'alert' : 'status',
          style: { whiteSpace: 'pre-wrap' },
        }, (busy ? t('ablBusy') + (msg ? '\n' : '') : '') + msg) : null,
        // —— 三类产物共用同一档案外观；精炼仍使用原 trial 状态机 ——
        h(ArchiveShelf, {
          items: list, activeId, product: t(mode === 'refine' ? 'ablSegRefine' : 'ablSegBench'), t,
          onSelect: (x) => {
            const id = x.id || x.trial
            if (!id || id === activeIdRef.current) return
            detailRequestRef.current += 1
            activeIdRef.current = id
            setActiveId(id)
            setVerdictRows(null)
          },
        }),
        // —— 三步建档：短任务弹窗，不承载运行日志或完整指标 ——
        planOpen ? h('div', {
          className: 'ctfp-helpmask', role: 'presentation',
          onClick: (e) => { if (e.target === e.currentTarget) closePlan() },
          onKeyDown: onPlanDialogKey,
        },
          h('section', {
            className: 'ctfp-helpbox ctfp-wizard', role: 'dialog', 'aria-modal': 'true',
            'aria-labelledby': 'ctfp-plan-title', tabIndex: -1, ref: planDialogRef,
            onClick: (e) => { e.stopPropagation() },
          },
            h('div', { className: 'ctfp-helpbox__head' },
              h('h2', { className: 'ctfp-helpbox__title', id: 'ctfp-plan-title' }, t(mode === 'refine' ? 'ablWizardTitleRefine' : 'ablWizardTitleEvolve')),
              h('button', { className: 'ctfp-btn', type: 'button', 'aria-label': t('ablWizardClose'), onClick: closePlan, disabled: busy }, '×')),
            h('div', { className: 'ctfp-wizard__body' },
              h('ol', { className: 'ctfp-wizard__steps', 'aria-label': t('ablWizardProgress', { step: planStep }) },
                wizardStepLabels.map((label, i) => h('li', {
                  key: label,
                  className: 'ctfp-wizard__step' + (i + 1 === planStep ? ' ctfp-wizard__step--on' : i + 1 < planStep ? ' ctfp-wizard__step--done' : ''),
                  'aria-current': i + 1 === planStep ? 'step' : undefined,
                }, `${i + 1}. ${label}`))),
              h('h3', { className: 'ctfp-wizard__steptitle', tabIndex: -1, ref: planStepTitleRef },
                t('ablWizardStepProgress', { step: planStep, label: wizardStepLabels[planStep - 1] })),
              planStep === 1
                ? (mode === 'refine'
                    ? h('div', { className: 'ctfp-field' },
                        h('label', null, t('ablPickChallenge')),
                        h(ChallengePicker, {
                          t, status: 'solved', requireFlag: true, multiple: false,
                          selected: pickedName ? [pickedName] : [], firstRef: planFirstRef,
                          onChange: (names) => { setPickedName(names[0] || ''); setPlanError('') },
                        }))
                    : h('div', { className: 'ctfp-field' },
                        h('div', { className: 'ctfp-goal', role: 'group', 'aria-label': t('ablPickTarget') },
                          targetsStatus === 'loading' && targets.length === 0
                            ? h('div', { className: 'ctfp-empty', role: 'status' }, t('loadingState'))
                            : targetsStatus === 'error' && targets.length === 0
                              ? h('div', { className: 'ctfp-note', role: 'alert' },
                                  h('div', null, `${t('ablTargetsFailed')}${targetsError}`),
                                  h('button', { className: 'ctfp-btn', type: 'button', onClick: () => { void loadTargets(true) } }, t('retry')))
                              : targets.length === 0
                                ? h('div', { className: 'ctfp-empty' }, t('ablTargetsEmpty'))
                                : targets.map((g, index) => h('button', {
                                    key: g.key, type: 'button', ref: index === 0 ? planFirstRef : undefined,
                                    className: g.key === targetKey ? 'ctfp-goal--on' : '',
                                    'aria-pressed': g.key === targetKey,
                                    onClick: () => { setTargetKey(g.key); if (g.key) setRounds(1); setPlanError('') },
                                  },
                                    h('span', { className: 'ctfp-goal__k' }, g.label, h('span', {
                                      className: 'ctfp-pill ' + (g.warm ? 'ctfp-pill--wait' : 'ctfp-pill--ok'),
                                      title: g.files ? g.files.join('\n') : '',
                                    }, g.warm ? t('ablGoalWarm') : t('ablGoalHot'))),
                                    h('span', { className: 'ctfp-goal__m' }, g.desc || '')))),
                        targetsStatus === 'error' && targets.length > 0
                          ? h('div', { className: 'ctfp-note', role: 'alert' },
                              h('span', null, `${t('ablTargetsStale')}${targetsError}`),
                              h('button', { className: 'ctfp-btn', type: 'button', onClick: () => { void loadTargets(true) } }, t('retry')))
                          : null))
                : null,
              planStep === 2 ? h(React.Fragment, null,
                h('div', { className: 'ctfp-field' },
                  h('label', { htmlFor: 'ctfp-plan-rounds' }, t('ablRounds')),
                  h('select', {
                    id: 'ctfp-plan-rounds', className: 'ctfp-filter-sel ctfp-field__select', value: String(rounds),
                    onChange: (e) => setRounds(Math.max(1, Math.min(mode === 'refine' ? 9 : 3, Number(e.target.value) || (mode === 'refine' ? 2 : 1)))),
                  }, [1, 2, 3].map((n) => h('option', { key: n, value: String(n) }, String(n))))),
                mode === 'evolve' ? h('div', { className: 'ctfp-field' },
                  h('span', { className: 'ctfp-field__label' }, t('ablGoalFreeze')),
                  h('div', { className: 'ctfp-freeze-grid' },
                    [1, 2, 3].map((i) => h('select', {
                      key: 'fz' + i, className: 'ctfp-filter-sel', value: freeze[i - 1] || '',
                      'aria-label': `${t('ablGoalFreeze')} ${i}`,
                      onChange: (e) => {
                        const next = [...freeze]
                        next[i - 1] = e.target.value
                        setFreeze(next)
                      },
                    }, [h('option', { key: 'n', value: '' }, `题${i} · ${t('ablFreezeNone')}`)]
                      .concat(solved.slice(0, 80).map((c) => h('option', { key: c.name, value: c.name }, c.name))))))) : null,
                h('div', { className: 'ctfp-field' },
                  h('label', { htmlFor: 'ctfp-plan-prompt' }, t('ablPromptLegend')),
                  h('textarea', {
                    id: 'ctfp-plan-prompt', value: prompt, placeholder: t('ablPromptPh'),
                    onChange: (e) => setPrompt(e.target.value),
                  })),
              ) : null,
              planStep === 3 ? h(React.Fragment, null,
                h('dl', { className: 'ctfp-review' },
                  h('dt', null, t('ablWizardReviewTarget')), h('dd', null, reviewTarget),
                  h('dt', null, t('ablRounds')), h('dd', null, String(rounds)),
                  mode === 'evolve' ? h(React.Fragment, null,
                    h('dt', null, t('ablWizardReviewFreeze')),
                    h('dd', null, reviewFreeze.length ? reviewFreeze.join('、') : t('ablWizardFreezeEmpty'))) : null,
                  h('dt', null, t('ablWizardReviewPrompt')),
                  h('dd', null, prompt.trim() ? t('ablWizardPromptSet') : t('ablWizardPromptEmpty'))),
                h('p', { className: 'ctfp-sub ctfp-wizard__create-note' }, t('ablWizardCreateNote')),
              ) : null,
              planError ? h('div', { className: 'ctfc-status ctfc-status--bad ctfp-wizard__error', role: 'alert' }, planError) : null,
            ),
            h('div', { className: 'ctfp-wizard__footer' },
              h('button', { className: 'ctfp-btn', type: 'button', onClick: closePlan, disabled: busy }, t('ablWizardCancel')),
              h('div', { className: 'ctfp-actions' },
                planStep > 1 ? h('button', {
                  className: 'ctfp-btn', type: 'button', disabled: busy,
                  onClick: () => { setPlanError(''); setPlanStep(planStep - 1) },
                }, t('ablWizardBack')) : null,
                planStep < 3 ? h('button', {
                  className: 'ctfp-btn ctfp-btn--primary', type: 'button', onClick: nextPlanStep,
                }, t(planStep === 1 ? 'ablWizardNextConfig' : 'ablWizardNextReview')) : null,
                planStep === 3 ? h('button', {
                  className: 'ctfp-btn ctfp-btn--primary', type: 'button', disabled: busy,
                  onClick: () => { void doPlan() },
                }, busy ? t('ablBusy') : t(mode === 'refine' ? 'ablNewTrialBtn' : 'ablNewEvolveBtn')) : null))),
        ) : null,
      )
    }

      function SelfEvoPanel(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      // 子分段（2026-12-01 重做）：演进工作台为默认主入口；提案/研究/体检保留。
      const [seg, setSeg] = useState('bench')
      const [researchRows, setResearchRows] = useState([])
      const [rsiRows, setRsiRows] = useState([])
      const [researchErr, setResearchErr] = useState('')
      const [rsiErr, setRsiErr] = useState('')
      const [loaded, setLoaded] = useState(false)
      const [okMsg, setOkMsg] = useState('')
      const [adoptedNote, setAdoptedNote] = useState('')
      const [busy, setBusy] = useState(false)
      const busyRef = useRef(false) // 一次性守卫：state+ref 双写，不随闭包过期
      const lastDecision = useRef(null) // {action, pid}：失败后同动作重试
      // 工装体检（只读）：doctor / 错误日志 / 预设检查三键共用一块摘要输出区。
      const [opsText, setOpsText] = useState('')
      const [opsReport, setOpsReport] = useState(null)
      const [opsBusy, setOpsBusy] = useState(false)
      const [opsCopied, setOpsCopied] = useState(false)

      async function runOps(cmd, label, action) {
        if (opsBusy) return
        setOpsBusy(true)
        setOpsReport(null)
        setOpsText('')
        setOpsCopied(false)
        try {
          // 带当前会话：预设检查能读到 turnBoundary 锁定态；doctor/logs 无副作用。
          const out = await panelDataFetch(cmd, { sid: currentSessionId, method: 'GET' })
          const oc = remoteOutcome(out)
          const view = buildOpsView(oc.text || '(no output)', action, oc.ok, t)
          setOpsText(view.raw)
          setOpsReport(view)
        } catch (e) {
          const view = buildOpsView(String((e && e.message) || e), action, false, t)
          setOpsText(view.raw)
          setOpsReport(view)
        } finally {
          setOpsBusy(false)
          try { console.log('[ctfpilot] ops action:', label) } catch (_c) { /* console 不可用 */ }
        }
      }

      async function copyOps() {
        if (!opsText) return
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(opsText)
            setOpsCopied(true)
            setTimeout(() => { try { setOpsCopied(false) } catch (_e) { /* 已卸载 */ } }, 2000)
          }
        } catch (_e) { /* 剪贴板不可用：文本仍可直接选中复制 */ }
      }

      async function loadCard(cmd, setRows, setErr, force) {
        const key = cmd === '/ctf-research list' ? 'research-list'
          : cmd === '/ctf-rsi list' ? 'rsi-list' : cmd
        // 缓存命中：立即上屏归一化行并清该卡错误条（旧数据已可见）。
        const cached = panelCacheGet(key)
        if (cached !== null) {
          setRows((prev) => (prev === cached.data ? prev : cached.data))
          setErr('')
        }
        // 节流窗口内跳过（防订阅风暴）；force（决策/重试后）绕过。
        if (!force && cached !== null && Date.now() - cached.at < PANEL_REVALIDATE_MS) {
          return cached.data
        }
        if (panelInFlight.has(key)) return cached !== null ? cached.data : []
        panelInFlight.add(key)
        try {
          const out = await panelDataFetch(cmd, { method: 'POST' })
          const value = out && out.ok === true && out.value && typeof out.value === 'object' ? out.value : null
          const result = value && value.result && typeof value.result === 'object' ? value.result : null
          // 非 success 视为拉取失败：无缓存时该卡内联报错，绝不静默清空另一卡的数据。
          if (!result || result.kind !== 'success') throw new Error(String(result && result.text ? result.text : 'self-evolution call failed'))
          const text = result.text
          const norm = String(cmd).startsWith('/ctf-research') ? normalizeResearch(text) : normalizeRsi(text)
          const changed = panelCacheSet(key, norm)
          if (changed) setRows(norm)
          return norm
        } catch (err) {
          // 有缓存：保留已上屏数据，失败记 console（Host 侧 logError 已落盘双通道）；
          // 无缓存：单源失败只亮该卡错误条，另一卡照常渲染。
          if (cached === null) setErr(err && err.message ? err.message : t('errorState'))
          else { try { console.error('[ctfpilot] ' + key + ' revalidate failed:', err) } catch (_c) { /* console 不可用 */ } }
          return []
        } finally {
          panelInFlight.delete(key)
        }
      }

      async function loadBoth(force) {
        // 缓存先行：任一卡有缓存即立即出标签内容（loaded），后台静默校验。
        const hasCache = panelCacheGet('research-list') !== null || panelCacheGet('rsi-list') !== null
        if (hasCache) setLoaded(true)
        // 不闪屏：刷新路径不清空已上屏数据（离线桩下每次渲染都会重跑 effect，
        // 若刷新前先置 loading，任意中间渲染都会把面板打回 loading 帧）。
        // 两卡独立拉取：Promise.all 下任一失败不阻断另一卡（各自 setErr 已兜住）。
        await Promise.all([
          loadCard('/ctf-research list', setResearchRows, setResearchErr, force),
          loadCard('/ctf-rsi list', setRsiRows, setRsiErr, force),
        ])
        setLoaded(true)
      }

      useEffect(() => { void loadBoth() }, [])

      async function doDecide(actionName) {
        if (busyRef.current) return // 反双击
        const decision = lastDecision.current
        const pid = decision && decision.pid
        if (!pid) return
        busyRef.current = true
        setBusy(true)
        setOkMsg('')
        try {
          // 显式 --pid 形式：位置词解析在桥接里历史上会把动词误当 PID（生产实锤
          // '[error] no such proposal: adopt'），显式 flag 无歧义且人眼可读；
          // shellArg 防注入/引号断裂。
          const out = await panelDataFetch(
            `/ctf-rsi ${actionName} --pid ${shellArg(pid)} --note ${shellArg('from-panel')}`,
            { method: 'POST' },
          )
          const value = out && out.ok === true && out.value && typeof out.value === 'object' ? out.value : null
          const result = value && value.result && typeof value.result === 'object' ? value.result : null
          if (!result || result.kind !== 'success') {
            lastDecision.current = decision // 保留决策上下文供重试
            throw new Error(String(result && result.text ? result.text : 'rsi decision call failed'))
          }
          lastDecision.current = null
          setAdoptedNote(actionName === 'adopt' ? t('rsiAdoptedNote') : '')
          setOkMsg(t('rsiDecisionOk'))
          void loadBoth(true) // 决策后强制刷新提案流（绕节流；Host 侧已作废重查）
        } catch (_err) {
          lastDecision.current = decision // 重试同动作
          setAdoptedNote('')
          setRsiErr(_err.message || t('rsiDecisionFailed'))
        } finally {
          busyRef.current = false
          setBusy(false)
        }
      }

      if (!loaded) {
        return h('div', { className: 'ctfp-note ctfp-note--loading', role: 'status' }, t('loadingState'))
      }
      return h(React.Fragment, null,
        h(
          'section',
          { className: 'ctfp-section' },
          h('h2', null, t('evolutionTitle')),
          h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('evolutionSub')),
          h('p', { className: 'ctfp-role-note' }, t('evolutionRoleNote')),
          h('div', { className: 'ctfp-seg', role: 'tablist' },
            [['bench', 'ablSegBench'], ['rsi', 'ablSegRsi'], ['research', 'ablSegResearch'], ['ops', 'ablSegOps']].map(([k, lk]) =>
              h('button', {
                key: 'seg-' + k, type: 'button', role: 'tab',
                'aria-selected': seg === k,
                className: seg === k ? 'ctfp-seg-btn ctfp-seg-btn--on' : 'ctfp-seg-btn',
                onClick: () => setSeg(k),
              }, t(lk)))),
        ),
        // —— 演进工作台（新增主入口）：万物皆可演进 + 消融采纳 ——
        seg === 'bench'
          ? h(
              'section',
              { className: 'ctfp-section' },
              h('h2', null, t('ablEvolutionTitle')),
              h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('ablEvolutionSub')),
              h(AblationFlow, { t, blob: props.blob, mode: 'evolve' }),
            )
          : null,
        // —— 工装体检：只读诊断，三键共用输出区（AI 运维可直接复制）——
        seg === 'ops' ? h(
          'section',
          { className: 'ctfp-section' },
          h('h2', null, t('opsTitle')),
          h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('opsSub')),
          h('div', { className: 'ctfp-actions', style: { marginTop: '0' } }, [
            h('button', {
              className: 'ctfp-btn', type: 'button', disabled: opsBusy,
              onClick: () => { void runOps('/ctf-doctor', t('opsBtnDoctor'), 'doctor') },
              title: t('opsDoctorHint'),
            }, opsBusy ? t('opsBusy') : t('opsBtnDoctor')),
            h('button', {
              className: 'ctfp-btn', type: 'button', disabled: opsBusy,
              onClick: () => { void runOps('/ctf-logs tail 40', t('opsBtnLogs'), 'logs') },
              title: t('opsLogHint'),
            }, t('opsBtnLogs')),
            h('button', {
              className: 'ctfp-btn', type: 'button', disabled: opsBusy,
              onClick: () => { void runOps('/ctf-preset-audit', t('opsBtnPreset'), 'preset') },
              title: t('opsPresetHint'),
            }, t('opsBtnPreset')),
            opsText
              ? h('button', {
                  className: 'ctfp-btn', type: 'button', disabled: opsBusy,
                  onClick: () => { void copyOps() },
                }, opsCopied ? t('opsCopied') : t('opsBtnCopy'))
              : null,
          ]),
          opsReport
            ? h('div', {
                className: 'ctfc-status ' + (opsReport.kind === 'bad' ? 'ctfc-status--bad' : opsReport.kind === 'wait' ? 'ctfc-status--wait' : 'ctfc-status--ok'),
                role: opsReport.kind === 'bad' ? 'alert' : 'status',
              },
              h('strong', null, opsReport.title),
              h('p', { style: { margin: '6px 0', whiteSpace: 'normal' } }, opsReport.note),
              opsReport.lines.length
                ? h('ul', { style: { margin: '6px 0', paddingLeft: '20px', whiteSpace: 'normal' } },
                    opsReport.lines.map((line, i) => h('li', { key: `ops-line-${i}` }, line)))
                : null,
              h('details', { className: 'ctfp-fold' },
                h('summary', null, t('opsRaw')),
                h('pre', { className: 'ctfp-pre' }, opsReport.raw)))
            : h('div', { className: 'ctfp-empty' }, t('opsEmpty')),
        ) : null,
        okMsg ? h('div', { className: 'ctfc-status ctfc-status--ok', role: 'status' }, okMsg) : null,
        adoptedNote ? h('div', { className: 'ctfc-status ctfc-status--wait', role: 'alert' }, adoptedNote) : null,
        seg === 'rsi' ? h(
          'section',
          { className: 'ctfp-section' },
          h('h2', null, t('rsiTitle')),
          h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('rsiSub')),
          rsiErr
            ? h('div', { className: 'ctfp-note', role: 'alert' }, [
                h('div', null, rsiErr),
                // 运营细节：重试 = 先重载提案流再重发刚才失败的那个决策（引擎若已变化，
                // 决策会再次以引擎返回的信息显式报错，绝不静默吞掉）。
                h('button', {
                  className: 'ctfp-btn',
                  style: { marginLeft: '10px' },
                  type: 'button',
                  onClick: async () => {
                    await loadBoth(true)
                    const dec = lastDecision.current
                    if (dec) void doDecide(dec.action)
                  },
                }, t('retry')),
              ])
            : null,
          rsiRows.length === 0
            ? h('div', { className: 'ctfp-empty' }, t('rsiEmpty'))
            : h(
                'div',
                { className: 'ctfp-sev-rows' },
                rsiRows.map((row) => {
                  // 已决策的提案不再显示三键；仅 proposed 状态可审批（引擎状态机单向前进）。
                  const pending = row.status === 'proposed'
                  return h('div', { key: `sev-p-${row.id}`, className: 'ctfp-sev-row' }, [
                    h('b', null, row.target),
                    h('span', { className: 'ctfp-catcount' }, row.type + ' · ' + row.id),
                    h('span', { className: rsiBadgeCls(row.status), title: row.why || undefined }, t(RSI_STATUSES[row.status] || row.status)),
                    pending
                      ? h('span', { className: 'ctfp-sev-btns' }, [
                          h('button', { className: 'ctfp-btn', type: 'button', onClick: () => { lastDecision.current = { action: 'approve', pid: row.id }; void doDecide('approve') } }, t('rsiBtnApprove')),
                          h('button', { className: 'ctfp-btn', type: 'button', onClick: () => { lastDecision.current = { action: 'reject', pid: row.id }; void doDecide('reject') } }, t('rsiBtnReject')),
                          h('button', { className: 'ctfp-btn', type: 'button', onClick: () => { lastDecision.current = { action: 'adopt', pid: row.id }; void doDecide('adopt') } }, t('rsiBtnAdopt')),
                        ])
                      : null,
                  ])
                }),
              ),
        ) : null,
        seg === 'research' ? h(
          'section',
          { className: 'ctfp-section' },
          h('h2', null, t('researchTitle')),
          h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('researchSub')),
          h('div', { className: 'ctfp-note', style: { marginBottom: '10px' } },
            h('strong', null, t('researchHowTitle')),
            h('p', { className: 'ctfp-sub', style: { margin: '6px 0' } }, t('researchHow')),
            h('ol', { style: { margin: '6px 0 0', paddingLeft: '22px' } },
              ['researchStep1', 'researchStep2', 'researchStep3'].map((key) =>
                h('li', { key, style: { margin: '4px 0' } }, t(key))))),
          researchErr
            ? h('div', { className: 'ctfp-note', role: 'alert' }, [
                h('div', null, researchErr),
                h('button', {
                  className: 'ctfp-btn',
                  style: { marginLeft: '10px' },
                  type: 'button',
                  onClick: () => { void loadBoth(true) },
                }, t('retry')),
              ])
            : null,
          researchRows.length === 0
            ? h('div', { className: 'ctfp-empty' }, t('researchEmpty'))
            : h(
                'div',
                { className: 'ctfp-sev-rows' },
                researchRows.map((row) =>
                  h('div', { key: `sev-r-${row.id}`, className: 'ctfp-sev-row' }, [
                    h('b', null, row.topic),
                    h('span', { className: 'ctfp-catcount' }, t('researchEvidence') + ' ' + row.evidence + '/' + row.evidenceNeed),
                    h('span', { className: 'ctfp-badge' }, t(RESEARCH_STATUSES[row.status] || row.status)),
                  ]),
                ),
              ),
        ) : null,
      )
    }

    /** 工装诊断结论先行：有效 FAIL 原样保留，原始输出只折叠、不删减。 */
    function buildOpsView(raw, action, transportOk, t) {
      const text = String(raw == null ? '' : raw) || '(no output)'
      const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      const failure = (title) => ({ kind: 'bad', title: title || t('opsRunError'), note: t('opsRunErrorSub'), lines: [], raw: text })
      if (!transportOk) return failure()

      if (action === 'doctor') {
        const verdict = /结论\s*[：:]\s*(PASS|FAIL)\b/i.exec(text)
        if (!verdict) return failure(t('opsDoctorError'))
        const checks = lines.filter((line) => /^[✓△✗]/.test(line))
        const problems = checks.filter((line) => /^[△✗]/.test(line))
        const failed = String(verdict[1]).toUpperCase() === 'FAIL'
        const warned = !failed && (problems.some((line) => line.startsWith('△')) || /[1-9]\d*\s*警告/.test(verdict[0]))
        const terminalWait = /waiting for terminals/i.test(text)
        return {
          kind: failed ? 'bad' : warned ? 'wait' : 'ok',
          title: failed ? t('opsDoctorFail') : warned ? t('opsDoctorWarn') : t('opsDoctorPass'),
          note: t('opsDoctorNote') + (terminalWait ? ' ' + t('opsTerminalNote') : ''),
          lines: [verdict[0]].concat(problems.length ? problems : checks).slice(0, 12),
          raw: text,
        }
      }

      if (action === 'preset') {
        const auditLines = lines.filter((line) => /^(?:service|roster(?:\(\d+\))?|resolve\([^)]+\)|turnBoundary)\s*:/i.test(line))
        if (!auditLines.length) return failure()
        const problems = auditLines.filter((line) =>
          /unreachable|\[broken|list failed|read failed/i.test(line) ||
          (/^resolve\(/i.test(line) && !/\)\s*:\s*ok\b/i.test(line)))
        return {
          kind: problems.length ? 'bad' : 'ok',
          title: problems.length ? t('opsPresetFail') : t('opsPresetPass'),
          note: t('opsPresetNote'),
          lines: problems.length ? problems : auditLines,
          raw: text,
        }
      }

      if (action === 'logs') {
        const hasErrors = lines.slice(1).some((line) => !/^(?:（空）|（尚无错误记录）|\(empty\))$/i.test(line))
        return {
          kind: hasErrors ? 'wait' : 'ok',
          title: hasErrors ? t('opsLogsWithErrors') : t('opsLogsEmpty'),
          note: t('opsLogsNote'),
          lines: [],
          raw: text,
        }
      }
      return failure()
    }

    /** 将 eval-suite 原始日志整理成结论先行的人话摘要；原始文本一行不丢，折叠备查。 */
    function buildEvalSuiteView(raw, transportOk, t) {
      const text = String(raw == null ? '' : raw)
      const verdict = /RESULT\s*:\s*(PASS|FAIL)\b/i.exec(text)
      const hasVerdict = Boolean(verdict)
      const verdictPass = hasVerdict && String(verdict[1]).toUpperCase() === 'PASS'
      // outcome() 会把真实质量 FAIL 归为 kind:error；它不是传输或命令执行失败。
      // 只有无 RESULT，或“RESULT:PASS 但传输失败”这种矛盾响应才按执行异常处理。
      const executionFailed = !hasVerdict || (verdictPass && transportOk === false)
      const passed = hasVerdict && verdictPass && transportOk !== false
      const keyLines = text.split(/\r?\n/).filter((line) =>
        /^\s*\[eval-suite\]\s+(?:smoke\s+set\s*:|BASELINE\s*:\s*MISSING)/i.test(line) ||
        /^\s*(?:smoke(?:\s+floor|_pass_rate)?|metrics_baseline|retrieval(?:_top[13]|_cohort)?|knowledge(?:\s+cases|_cases)?|cases_with_signals)\s*(?::|base=)/i.test(line))
      const failures = keyLines.filter((line) => /\b(?:REGRESSION|FAIL)\b|INCOMPARABLE|-\d+(?:\.\d+)?pp/i.test(line))
      return {
        ok: passed,
        title: executionFailed ? t('arenaEvalError') : passed ? t('arenaEvalPass') : t('arenaEvalFail'),
        note: executionFailed ? t('arenaEvalErrorSub') : passed ? t('arenaEvalPassSub') : t('arenaEvalFailSub'),
        lines: (failures.length ? failures : keyLines).slice(0, 10),
        raw: text || '(no output)',
      }
    }

    /**
     * 题库精炼：知识精炼 / 知识效用报告 / 未解题成果档案。
     * 三个子页共用全库选题器与档案外观；无独立练兵台账或手工记练界面。
     */
    function ArenaPanel(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      // 子分段（2026-12-01 重做）：知识精炼工作流为默认主入口。
      const [seg, setSeg] = useState('refine')
      const [busy, setBusy] = useState(false)
      const busyRef = useRef(false)
      // 未解题成果档案：全库多选、持久档案列表与当前档案详情。
      const [drillMsg, setDrillMsg] = useState('')
      const [drillKind, setDrillKind] = useState('')
      const [drillNames, setDrillNames] = useState([])
      const [drillArchives, setDrillArchives] = useState([])
      const [activeDrillId, setActiveDrillId] = useState('')
      const [drillArchiveDetail, setDrillArchiveDetail] = useState(null)
      const drillArchiveIdRef = useRef('')
      const drillDetailRequestRef = useRef(0)
      drillArchiveIdRef.current = activeDrillId
      const [evalReport, setEvalReport] = useState(null)

      async function loadDrillArchiveDetail(id) {
        const request = ++drillDetailRequestRef.current
        if (!id) { setDrillArchiveDetail(null); return }
        try {
          const out = await panelDataFetch('/ctf-drill-archive status --archive ' + shellArg(id), { method: 'POST' })
          const oc = remoteOutcome(out)
          if (!oc.ok) throw new Error(oc.text)
          const blob = JSON.parse(oc.text)
          if (request === drillDetailRequestRef.current && id === drillArchiveIdRef.current) setDrillArchiveDetail(blob.detail || blob)
        } catch (err) {
          if (request === drillDetailRequestRef.current && id === drillArchiveIdRef.current) setDrillArchiveDetail({ id, status: 'error', error: String((err && err.message) || err), items: [] })
        }
      }

      async function loadDrillArchives(force) {
        if (!force && panelInFlight.has('drill-archives')) return
        panelInFlight.add('drill-archives')
        try {
          const out = await panelDataFetch('/ctf-drill-archive status --limit 0', { method: 'POST' })
          const oc = remoteOutcome(out)
          if (!oc.ok) throw new Error(oc.text)
          const blob = JSON.parse(oc.text)
          const rows = Array.isArray(blob.archives) ? blob.archives : []
          setDrillArchives(rows)
          let id = drillArchiveIdRef.current
          if (!id || !rows.some((x) => x.id === id)) id = rows.length ? rows[0].id : ''
          if (id !== drillArchiveIdRef.current) {
            drillArchiveIdRef.current = id
            setActiveDrillId(id)
          }
          if (id) await loadDrillArchiveDetail(id)
          else setDrillArchiveDetail(null)
        } catch (err) {
          if (!drillArchives.length) setDrillKind('bad')
        } finally { panelInFlight.delete('drill-archives') }
      }

      useEffect(() => {
        if (seg !== 'drill') return undefined
        void loadDrillArchives(true)
        const iv = setInterval(() => { void loadDrillArchives(true) }, 5000)
        return () => clearInterval(iv)
      }, [seg])

      /** 未解题成果档案：必须先精准/批量选题，再建档案并启动快解会话。 */
      async function startDrill() {
        if (busyRef.current) return
        if (!drillNames.length) {
          setDrillMsg(t('drillSelectionRequired'))
          setDrillKind('bad')
          return
        }
        busyRef.current = true
        setBusy(true)
        setDrillMsg('')
        setDrillKind('')
        try {
          let targetSid = ''
          let wsNote = ''
          try {
            const ensured = await ensureSolveSession(currentSessionId, t)
            targetSid = ensured.sid
            wsNote = ensured.note
          } catch (e2) {
            targetSid = ''
            wsNote = t('formWsFallback', { err: String((e2 && e2.message) || e2).slice(0, 120) })
          }
          const routeSid = isNonEmptyString(targetSid) ? targetSid : currentSessionId
          const targetArgs = drillNames.map((name) => ' --name ' + shellArg(name)).join('')
          const out = await panelDataFetch('/ctf-drill-start --status unsolved --limit 0' + targetArgs, { method: 'POST', sid: routeSid })
          const oc = remoteOutcome(out)
          if (oc.ok) {
            setDrillMsg(wsNote ? `${oc.text}\n（新建会话降级备注：${wsNote}）` : oc.text)
            setDrillKind(wsNote ? 'bad' : 'ok')
            const aid = (oc.text.match(/dr-[0-9]{8}-[0-9]{6}-[a-f0-9]{6}/) || [])[0] || ''
            if (aid) { drillArchiveIdRef.current = aid; setActiveDrillId(aid) }
            void loadDrillArchives(true)
            // 成功才跳新对话页——agent 正在那里逐题执行重刷协议。
            if (isNonEmptyString(targetSid) && targetSid !== currentSessionId) {
              currentSessionId = targetSid
              notifySessionChanged()
              void openTargetSession(targetSid)
            }
          } else {
            setDrillMsg(oc.text || t('arenaDrillFailed'))
            setDrillKind('bad')
          }
        } catch (_err) {
          setDrillMsg(t('arenaDrillFailed'))
          setDrillKind('bad')
        } finally {
          busyRef.current = false
          setBusy(false)
        }
      }

      /** 只读题库质量检查：PASS/FAIL 都是有效检查结论；执行失败与质量失败分开呈现。 */
      async function runEvalSuite() {
        if (busyRef.current) return
        busyRef.current = true
        setBusy(true)
        setEvalReport(null)
        try {
          const out = await panelDataFetch('/ctf-eval-suite', { method: 'POST' })
          const oc = remoteOutcome(out)
          setEvalReport(buildEvalSuiteView(oc.text, oc.ok, t))
        } catch (err) {
          setEvalReport(buildEvalSuiteView(String((err && err.message) || err), false, t))
        } finally {
          busyRef.current = false
          setBusy(false)
        }
      }

      /** 面板动作（审计/收尾）：独立命令，不经 control。 */
      async function redrillMisc(cmd, label) {
        if (rdBusyRef.current) return
        rdBusyRef.current = true
        setRdMsg('')
        try {
          const out = await panelDataFetch(`/ctf-redrill-${cmd}`, { method: 'POST' })
          const value = out && out.ok === true && out.value && typeof out.value === 'object' ? out.value : null
          const result = value && value.result && typeof value.result === 'object' ? value.result : null
          if (result && result.kind === 'success') {
            setRdMsg(`${label} ✓\n${String(result.text || '').slice(0, 1500)}`)
            setRdKind('ok')
          } else {
            setRdMsg(`${label} 失败：${result ? String(result.text || '').slice(0, 600) : '无响应'}`)
            setRdKind('bad')
          }
          await loadRedrill()
        } catch (e) {
          setRdMsg(`${label} 失败：${String((e && e.message) || e).slice(0, 120)}`)
          setRdKind('bad')
        } finally {
          rdBusyRef.current = false
        }
      }

      const disabledBtn = busy

      // —— 交叉重刷（k-fold 闭卷，2026-11-26）：campaign 状态轮询 + 干预。 ——
      const [rdState, setRdState] = useState(null) // status blob（null = 无）
      const [rdMsg, setRdMsg] = useState('')
      const [rdKind, setRdKind] = useState('')
      const [rdErr, setRdErr] = useState('')
      const [rdNames, setRdNames] = useState([])
      const [rdArchives, setRdArchives] = useState([])
      const [rdArchiveDetail, setRdArchiveDetail] = useState(null)
      const rdArchiveDetailRequestRef = useRef(0)
      const rdArchiveSelectedRef = useRef('')
      const rdBusyRef = useRef(false)

      async function loadRedrillArchive(id) {
        const request = ++rdArchiveDetailRequestRef.current
        rdArchiveSelectedRef.current = id
        if (!id) { setRdArchiveDetail(null); return }
        try {
          const out = await panelDataFetch('/ctf-redrill-archive --campaign ' + shellArg(id), { method: 'POST' })
          const oc = remoteOutcome(out)
          if (!oc.ok) throw new Error(oc.text)
          if (request === rdArchiveDetailRequestRef.current && id === rdArchiveSelectedRef.current) setRdArchiveDetail(JSON.parse(oc.text))
        } catch (err) {
          if (request === rdArchiveDetailRequestRef.current && id === rdArchiveSelectedRef.current) setRdArchiveDetail({ id, status: 'error', error: String((err && err.message) || err), slots: [] })
        }
      }

      async function loadRedrillArchives() {
        try {
          const out = await panelDataFetch('/ctf-redrill-archives --limit 0', { method: 'POST' })
          const oc = remoteOutcome(out)
          if (!oc.ok) return
          const blob = JSON.parse(oc.text)
          setRdArchives(Array.isArray(blob.archives) ? blob.archives : [])
        } catch (_err) { /* 当前 campaign 主状态仍可用；档案读取失败在详情操作显形 */ }
      }

      async function loadRedrill() {
        // 缓存先行：切回标签页立刻显示上次状态；后台仍会刷新。
        const cached = panelCacheGet('redrill-status')
        if (cached !== null) {
          setRdState((prev) => (JSON.stringify(prev) === JSON.stringify(cached.data) ? prev : cached.data))
        }
        try {
          const out = await panelDataFetch('/ctf-redrill-status', { method: 'POST' })
          const value = out && out.ok === true && out.value && typeof out.value === 'object' ? out.value : null
          const result = value && value.result && typeof value.result === 'object' ? value.result : null
          if (!result || result.kind !== 'success' || !isNonEmptyString(result.text)) {
            if (cached === null) setRdErr(result && isNonEmptyString(result.text) ? String(result.text).slice(0, 200) : t('errorState'))
            return
          }
          const blob = JSON.parse(result.text)
          setRdErr('')
          panelCacheSet('redrill-status', blob)
          setRdState((prev) => (JSON.stringify(prev) === result.text ? prev : blob))
        } catch (e) {
          // 后台轮询失败不闪屏，但状态面上必须可见（AI 运维可据此定位网关/引擎）。
          if (cached === null) setRdErr(String((e && e.message) || e).slice(0, 200))
          else { try { console.error('[ctfpilot] redrill status revalidate failed:', e) } catch (_c) { /* console 不可用 */ } }
        }
      }

      useEffect(() => {
        void loadRedrill()
        void loadRedrillArchives()
        const iv = setInterval(() => { void loadRedrill(); void loadRedrillArchives() }, 30000)
        return () => clearInterval(iv)
      }, [])


      async function redrillControl(flag, label) {
        if (rdBusyRef.current) return
        rdBusyRef.current = true
        setRdMsg('')
        try {
          const out = await panelDataFetch(`/ctf-redrill-control ${flag}`, { method: 'POST' })
          const value = out && out.ok === true && out.value && typeof out.value === 'object' ? out.value : null
          const result = value && value.result && typeof value.result === 'object' ? value.result : null
          if (result && result.kind === 'success') setRdMsg(`${label} ✓ ${String(result.text || '').slice(0, 120)}`)
          else setRdMsg(`${label} 失败：${result ? String(result.text || '').slice(0, 160) : '无响应'}`)
          await loadRedrill()
        } catch (e) {
          setRdMsg(`${label} 失败：${String((e && e.message) || e).slice(0, 120)}`)
        } finally {
          rdBusyRef.current = false
        }
      }

      /** 开始/恢复交叉重刷：三层链（新开 CTF-redrill-worker 会话 → stage 盲副本→
       *  切预设+注入协议）。与 startDrill 同款：成功才跳新对话。 */
      /** 从工作区快照推导 CTF-redrill-worker 目录（ensure 刚建过，快照可查）。
      *  浏览器环境无 os/path 模块——与 ensureSolveSession 同源不引入新依赖。 */
      function redrillWorkspacePath() {
        try {
          const wssvc = workspacesHolder
          const snap = wssvc && wssvc.list && typeof wssvc.list.getSnapshot === 'function' ? wssvc.list.getSnapshot() : null
          const items = snap && Array.isArray(snap.items) ? snap.items : []
          const hit = items.find((it) => isNonEmptyString(it && it.path) && /[\\/]CTF-redrill-worker$/i.test(String(it.path).trim()))
          return hit ? String(hit.path).trim() : ''
        } catch { return '' }
      }

      async function startRedrill(resume) {
        if (busyRef.current) return
        busyRef.current = true
        setBusy(true)
        setRdMsg('')
        try {
          let targetSid = ''
          let wsNote = ''
          let wsDirHint = ''
          try {
            const ensured = await ensureSolveSession(currentSessionId, t, 'CTF-redrill-worker')
            targetSid = ensured.sid
            wsNote = ensured.note
            wsDirHint = isNonEmptyString(ensured.dir) ? ensured.dir : ''
          } catch (e2) {
            targetSid = ''
            wsNote = t('formWsFallback', { err: String((e2 && e2.message) || e2).slice(0, 120) })
          }
          const routeSid = isNonEmptyString(targetSid) ? targetSid : currentSessionId
          // ensure 返回的目录优先（建区后快照可能有毫秒级时序空窗）；旧快照推导兜底。
          const wsDir = wsDirHint || redrillWorkspacePath()
          if (!wsDir) {
            setRdMsg(t('redrillNoWsDir'))
            setRdKind('bad')
            return
          }
          const selectedArgs = !resume ? rdNames.map((name) => ' --name ' + shellArg(name)).join('') : ''
          const out = await panelDataFetch(`/ctf-redrill-start ${resume ? '--resume' : ''}${selectedArgs} --workspace ${shellArg(wsDir)}`, { method: 'POST', sid: routeSid })
          const oc = remoteOutcome(out)
          if (oc.ok) {
            setRdMsg(wsNote ? `${oc.text}\n（降级备注：${wsNote}）` : oc.text)
            setRdKind(wsNote ? 'bad' : 'ok')
            if (isNonEmptyString(targetSid) && targetSid !== currentSessionId) {
              currentSessionId = targetSid
              notifySessionChanged()
              void openTargetSession(targetSid)
            }
          } else {
            setRdMsg(oc.text || t('redrillFailed'))
            setRdKind('bad')
          }
        } catch (_err) {
          setRdMsg(t('redrillFailed'))
          setRdKind('bad')
        } finally {
          busyRef.current = false
          setBusy(false)
          void loadRedrill()
        }
      }
      const drillItems = drillArchiveDetail && Array.isArray(drillArchiveDetail.items) ? drillArchiveDetail.items : []
      const drillCard = h(
        'section',
        { className: 'ctfp-section' },
        h('h2', null, t('arenaDrillTitle')),
        h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('arenaDrillSub')),
        h(ChallengePicker, { t, status: 'unsolved', multiple: true, selected: drillNames, onChange: setDrillNames }),
        h('div', { className: 'ctfp-actions' },
          h('button', {
            className: 'ctfp-btn ctfp-btn--primary', type: 'button',
            onClick: () => { void startDrill() }, disabled: busy || !drillNames.length,
            title: t('arenaDrillHint'),
          }, busy ? t('arenaDrillBusy') : t('arenaDrillBtn', { n: drillNames.length }))),
        drillMsg ? h('div', {
          className: drillKind === 'ok' ? 'ctfc-status ctfc-status--ok' : 'ctfc-status ctfc-status--bad',
          role: drillKind === 'ok' ? 'status' : 'alert',
        }, drillMsg) : null,
        activeDrillId ? h('section', { className: 'ctfp-workbench', 'aria-label': t('drillArchiveDetail') },
          h('div', { className: 'ctfp-workbench__head' },
            h('div', { className: 'ctfp-workbench__identity' },
              h('div', { className: 'ctfp-workbench__title' }, activeDrillId),
              h('div', { className: 'ctfp-workbench__meta' }, t('drillArchiveProducts'))),
            h('span', { className: 'ctfp-pill ' + ((drillArchiveDetail && drillArchiveDetail.status) === 'done' ? 'ctfp-pill--ok' : 'ctfp-pill--wait') }, (drillArchiveDetail && drillArchiveDetail.status) || 'loading')),
          drillArchiveDetail && drillArchiveDetail.error ? h('div', { className: 'ctfc-status ctfc-status--bad', role: 'alert' }, drillArchiveDetail.error) : null,
          drillItems.length ? h('div', { className: 'ctfp-drill-results' }, drillItems.map((item) =>
            h('details', { key: item.name, className: 'ctfp-drill-result' },
              h('summary', null, h('span', null, item.name), h('b', { className: 'ctfp-pill ' + (item.status === 'solved' ? 'ctfp-pill--ok' : item.status === 'pending' ? 'ctfp-pill--wait' : 'ctfp-pill--bad') }, item.status)),
              (item.solution_records || []).map((record, i) => h('div', { key: 'sr' + i, className: 'ctfp-drill-record' },
                h('b', null, t('drillSolutionRecord')), h('p', null, record.summary || '—'))),
              (item.knowledge || []).map((knowledge, i) => h('div', { key: 'kn' + i, className: 'ctfp-drill-record' },
                h('b', null, t('drillKnowledgeArtifact')), h('p', null, knowledge.summary || '—'),
                h('code', null, knowledge.writeup || '')))))) : h('div', { className: 'ctfp-empty' }, t('drillArchiveEmpty')),
          drillArchiveDetail && drillArchiveDetail.notes ? h('p', { className: 'ctfp-role-note' }, drillArchiveDetail.notes) : null) : null,
        h(ArchiveShelf, {
          items: drillArchives, activeId: activeDrillId, product: t('ablSegDrill'), t,
          onSelect: (x) => { drillArchiveIdRef.current = x.id; setActiveDrillId(x.id); void loadDrillArchiveDetail(x.id) },
        }),
      )

      const qualityCard = h(
        'section',
        { className: 'ctfp-section' },
        h('h2', null, t('arenaEvalTitle')),
        h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('arenaEvalSub')),
        h('button', {
          className: 'ctfp-btn', type: 'button', disabled: busy,
          onClick: () => { void runEvalSuite() }, title: t('arenaEvalHint'),
        }, busy ? t('arenaEvalBusy') : t('arenaEvalBtn')),
        evalReport
          ? h('div', {
              className: evalReport.ok ? 'ctfc-status ctfc-status--ok' : 'ctfc-status ctfc-status--bad',
              role: evalReport.ok ? 'status' : 'alert',
            },
            h('strong', null, evalReport.title),
            h('p', { style: { margin: '6px 0', whiteSpace: 'normal' } }, evalReport.note),
            evalReport.lines.length
              ? h('ul', { style: { margin: '6px 0', paddingLeft: '20px', whiteSpace: 'normal' } },
                  evalReport.lines.map((line, i) => h('li', { key: `eval-line-${i}` }, line.trim())))
              : null,
            h('details', { className: 'ctfp-fold' },
              h('summary', null, t('arenaEvalRaw')),
              h('pre', { className: 'ctfp-pre' }, evalReport.raw)))
          : h('div', { className: 'ctfp-empty', style: { marginTop: '8px' } }, t('arenaEvalEmpty')),
      )

      const rd = rdState
      const rdActive = rd && rd.status === 'active'
      const rdSlots = (rd && Array.isArray(rd.slots)) ? rd.slots : []
      const rdPass = rdSlots.filter((s) => s.via === 'fast' || s.via === 'manual').length
      const rdSusp = rdSlots.filter((s) => s.suspicious).length
      const SLOT_SYM = { recorded: '✔', verified: '⊙', running: '✏', pending: '·', missing: '⊘', skipped: '⏭', failed: '✖' }
      const redrillCard = h(
        'section',
        { className: 'ctfp-section' },
        h('h2', null, t('redrillTitle')),
        h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('redrillSub')),
        !rdActive ? h(React.Fragment, null,
          h(ChallengePicker, { t, status: 'solved', requireFlag: true, multiple: true, selected: rdNames, onChange: setRdNames }),
          h('p', { className: 'ctfp-role-note' }, t('redrillSelectionNote'))) : null,
        h('div', { className: 'ctfp-arena-form' },
          h('button', {
            className: 'ctfp-btn',
            type: 'button',
            // 2026-11-26 修正：rdActive 时按钮是「恢复考核」，必须带 --resume。
            // 此前传 !rdActive，active 时走 plan 分支被引擎拒（campaign already active），
            // 表现为点按钮无任何反应。
            onClick: () => { void startRedrill(rdActive) },
            disabled: busy,
            title: t('redrillHint'),
          }, busy ? t('redrillBusy') : (rdActive ? t('redrillResumeBtn') : t('redrillStartBtn'))),
          rdActive || (rd && rd.status === 'done')
            ? h('button', {
                className: 'ctfp-btn', type: 'button',
                onClick: () => { void redrillControl(rdActive ? '--pause' : '--continue', t(rdActive ? 'redrillPauseBtn' : 'redrillContinueBtn')) },
              }, rdActive ? t('redrillPauseBtn') : t('redrillContinueBtn'))
            : null,
          rdActive
            ? h('button', {
                className: 'ctfp-btn', type: 'button',
                onClick: () => { void redrillControl('--abort', t('redrillAbortBtn')) },
              }, t('redrillAbortBtn'))
            : null,
        ),
        rd && (rd.status === 'active' || rd.status === 'done')
          ? h('div', { className: 'ctfp-kpis', style: { margin: '10px 0' } }, [
              { label: t('redrillProgressFold'), value: `${rd.fold}/${rd.folds}`, unit: '' },
              { label: t('redrillPass'), value: `${rdPass}/${rdSlots.length}`, unit: '' },
              { label: t('redrillSuspicious'), value: String(rdSusp), unit: '' },
            ].map((kpi, idx) => h(KpiCard, { key: `rdk-${idx}`, label: kpi.label, value: kpi.value, unit: kpi.unit })))
          : null,
        // 运维（2026-11-26）：引擎 ops 日志的最近错误直接上屏，无需进日志目录。
        rd && Array.isArray(rd.last_errors) && rd.last_errors.length > 0
          ? h('div', { className: 'ctfc-status ctfc-status--bad', role: 'status', style: { marginTop: '6px', fontSize: '12px', whiteSpace: 'pre-wrap' } },
              `${t('redrillRecentErrors')}（${rd.last_errors.length}）：` + rd.last_errors.slice(-2).map((e) => `[${e.action}] ${String((e.detail && e.detail.error) || e.ts || '').slice(0, 160)}`).join(' · '))
          : null,
        rdSlots.length > 0
          ? h('div', null,
              h('div', { className: 'ctfp-arena-head' },
                h('span', null, t('redrillColSlot')),
                h('span', null, t('redrillColCat')),
                h('span', null, t('redrillColState')),
                h('span', null, t('redrillColVia')),
              ),
              h('div', { className: 'ctfp-arena-rows' },
                rdSlots.map((s) =>
                  h('div', { key: `rd-${s.slot}`, className: 'ctfp-arena-row' }, [
                    h('b', null, `${SLOT_SYM[s.state] || '?'} ${s.slot}`),
                    h('span', null, `F${s.fold} ${s.category || ''}`),
                    h('span', null, String(s.state) + (s.suspicious ? ' ⚠' : '')),
                    h('span', null, s.via || '—'),
                  ]))))
          : h('div', { className: 'ctfp-empty' }, t('redrillNoCampaign')),
        h('div', { className: 'ctfp-arena-form', style: { marginTop: '8px' } },
          h('button', {
            className: 'ctfp-btn', type: 'button',
            onClick: () => { void redrillMisc('audit', t('redrillAuditBtn')) },
            title: t('redrillAuditHint'),
          }, t('redrillAuditBtn')),
          h('button', {
            className: 'ctfp-btn', type: 'button',
            onClick: () => { void redrillMisc('diag', t('redrillDiagBtn')) },
            title: t('redrillDiagHint'),
          }, t('redrillDiagBtn')),
          rd && rd.status !== 'active'
            ? h('button', {
                className: 'ctfp-btn', type: 'button',
                onClick: () => { void redrillMisc('finalize', t('redrillFinalizeBtn')) },
              }, t('redrillFinalizeBtn'))
            : null,
        ),
        rdErr
          ? h('div', {
              className: 'ctfc-status ctfc-status--bad',
              role: 'status',
              style: { marginTop: '6px', fontSize: '12px' },
            }, `${t('errorState')} · ${rdErr}`)
          : null,
        rdMsg
          ? h('div', {
              className: rdKind === 'ok' ? 'ctfc-status ctfc-status--ok' : 'ctfc-status ctfc-status--bad',
              role: rdKind === 'ok' ? 'status' : 'alert',
            }, rdMsg)
          : null,
        rdArchiveDetail ? h('section', { className: 'ctfp-workbench', 'aria-label': t('redrillArchiveDetail') },
          h('div', { className: 'ctfp-workbench__head' },
            h('div', { className: 'ctfp-workbench__identity' },
              h('div', { className: 'ctfp-workbench__title' }, rdArchiveDetail.id),
              h('div', { className: 'ctfp-workbench__meta' }, t('redrillArchiveProducts'))),
            h('span', { className: 'ctfp-pill ctfp-pill--ok' }, rdArchiveDetail.status || '')),
          rdArchiveDetail.error ? h('div', { className: 'ctfc-status ctfc-status--bad', role: 'alert' }, rdArchiveDetail.error) : null,
          h('p', { className: 'ctfp-sub' }, t('redrillArchiveSummary', { pass: (rdArchiveDetail.slots || []).filter((s) => ['fast', 'manual'].includes(s.via)).length, total: (rdArchiveDetail.slots || []).length, folds: rdArchiveDetail.folds || 0 })),
          rdArchiveDetail.report_path ? h('code', { className: 'ctfp-report-path' }, rdArchiveDetail.report_path) : null) : null,
        h(ArchiveShelf, {
          items: rdArchives, activeId: rdArchiveDetail && rdArchiveDetail.id, product: t('ablSegRedrill'), t,
          onSelect: (x) => { void loadRedrillArchive(x.id) },
        }),
      )

      return h(
        React.Fragment,
        null,
        h(
          'section',
          { className: 'ctfp-section' },
          h('h2', null, t('refineryTitle')),
          h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('refinerySub')),
          h('p', { className: 'ctfp-role-note' }, t('refineryRoleNote')),
          // 子分段（2026-12-01 重做）：知识精炼工作流是主入口；原有三块
          // 演练/考核能力全部保留，收纳为平级子页——一屏一个任务，不再纵向
          // 堆四张卡让用户滚动折返。
          h('div', { className: 'ctfp-seg', role: 'tablist' },
            [['refine', 'ablSegRefine'], ['redrill', 'ablSegRedrill'], ['drill', 'ablSegDrill']].map(([k, lk]) =>
              h('button', {
                key: 'seg-' + k, type: 'button', role: 'tab',
                'aria-selected': seg === k,
                className: seg === k ? 'ctfp-seg-btn ctfp-seg-btn--on' : 'ctfp-seg-btn',
                onClick: () => setSeg(k),
              }, t(lk)))),
        ),
        seg === 'refine'
          ? h(
              'section',
              { className: 'ctfp-section' },
              h('h2', null, t('ablRefineryTitle')),
              h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('ablRefinerySub')),
              h(AblationFlow, { t, blob: props.blob, mode: 'refine' }),
            )
          : null,
        // 考核：保留原有全部能力（有证据守门、结果直接回写经验卡）。
        seg === 'redrill' ? redrillCard : null,
        seg === 'drill' ? h(React.Fragment, null, drillCard, qualityCard) : null,
      )
    }

    /**
     * 知识库屏（合并原「概览 / 题目台账 / 探测器 / 经验卡」四屏）：
     * 顶部保留 KPI 与分类覆盖（一眼看题库家底），主体用二级分段：
     *   题目     —— 搜索 + 分类过滤 + 点击进详情（原台账，交付最常用）
     *   经验卡   —— 按技术/分类/来源检索历史经验
     *   引擎观察 —— 探测器命中、失败画像、解题模式（原概览的诊断信息）
     * 数据全部来自同一份看板 blob，不额外拉取。
     */
    /* ============================================================
     * 引擎观察 · 人话映射表（0.4.5 交付整改）
     * 引擎原始标识（mode / error_class）对使用者是黑话；这里给出双语
     * 人话标签 + 一句解释。未收录的名字原样透出（不脑补）。
     * ============================================================ */
    const MODE_INFO = {
      'auto': { zh: '自动路由', en: 'Auto routing', hint: { zh: '引擎自动选快通道或模型通道', en: 'engine picks fast or model channel' } },
      'fast': { zh: '快通道秒解', en: 'Fast path', hint: { zh: '确定性探测器直接解出（零 LLM 调用）', en: 'deterministic detectors solved it, no LLM' } },
      'deep': { zh: '深通道', en: 'Deep channel', hint: { zh: '深链路多步推理', en: 'multi-step deep reasoning' } },
      'model-channel': { zh: '模型通道', en: 'Model channel', hint: { zh: 'LLM 深度参与解题', en: 'LLM-driven solving' } },
      'manual': { zh: '人工确认', en: 'Manual', hint: { zh: '你在面板/对话里手动记账', en: 'you recorded it manually' } },
      'learn': { zh: '学习导入', en: 'Study import', hint: { zh: 'learn-writeup 导入的笔记行', en: 'imported by learn-writeup' } },
    }
    /** error_class → 人话（原始类名保留在 title 里；semantic:* 为引擎自判的可行动信号）。 */
    const ERR_CLASS_INFO = {
      'semantic:no-progress': { zh: '空转推进', en: 'Spinning wheels', hint: { zh: '改了参数但实质没前进，疑似死循环', en: 'kept moving without real progress' } },
      'semantic:raw-echo': { zh: '答案原样回显', en: 'Raw echo', hint: { zh: '报出的 flag 疑似题面原文复制，不算真解', en: 'flag looks copied from the source' } },
      'raw-echo': { zh: '答案原样回显', en: 'Raw echo', hint: { zh: '同 semantic:raw-echo（旧版归档类别）', en: 'legacy alias of semantic:raw-echo' } },
      'semantic:no-new-files': { zh: '未产出新文件', en: 'No new files', hint: { zh: '跑了一轮但工作区没有任何新产物', en: 'a pass produced nothing new' } },
      'semantic:repeat-strategy': { zh: '重复同策略', en: 'Repeats strategy', hint: { zh: '同一招反复重试没换路', en: 'same trick retried, never switched' } },
      'semantic:dead-end': { zh: '策略死胡同', en: 'Dead end', hint: { zh: '这条路被引擎判定走不通', en: 'branch judged unreachable' } },
      'semantic:replay-duplicate': { zh: '重放重复战绩', en: 'Replay duplicate', hint: { zh: '把记过的战绩又记一遍，已被幂等抑制', en: 'already-credited credit replayed' } },
      'exec:nonzero-exit': { zh: '命令非零退出', en: 'Non-zero exit', hint: { zh: '执行的命令报错退出（工具/参数问题）', en: 'a command exited non-zero' } },
      'exec:empty-output': { zh: '命令无输出', en: 'Empty output', hint: { zh: '命令跑完没有任何输出可分析', en: 'command produced no output' } },
      'nonzero-exit': { zh: '命令非零退出', en: 'Non-zero exit', hint: { zh: '同 exec:nonzero-exit（旧版归档类别）', en: 'legacy alias' } },
      'timeout': { zh: '超时', en: 'Timeout', hint: { zh: '单步/整体超时上限触发', en: 'a time limit was hit' } },
    }
    /** 失败画像归并：'raw-echo' 与 'semantic:raw-echo' 这类新旧同义类合并计数（仅展示层）。 */
    function mergeErrorRows(errors) {
      const raw = Array.isArray(errors) ? errors.filter((e) => e && typeof e === 'object') : []
      const byClass = new Map()
      for (const e of raw) {
        const cls = str(e.cls, e.class || '')
        if (!cls) continue
        const cur = byClass.get(cls) || { cls, count: 0, ok: 0 }
        cur.count += num(e.count, 0)
        cur.ok += num(e.ok, 0)
        byClass.set(cls, cur)
      }
      const out = []
      for (const row of byClass.values()) {
        // 旧别名（无前缀）向新语义类归并：存在 'semantic:<name>' 时并进去。
        if (!/^semantic:/.test(row.cls) && byClass.has('semantic:' + row.cls)) {
          const target = byClass.get('semantic:' + row.cls)
          target.count += row.count
          target.ok += row.ok
        } else out.push(row)
      }
      out.sort((a, b) => b.count - a.count)
      return out
    }
    /** 诊断摘要（复制运维用）：统计/通道/失败归因/探测器 top 各一段，双语标签按当前语言。 */
    function buildDiagSummary(blob, t) {
      if (!blob) return ''
      const lang = cheatsheetLang(t)
      const pick = (info) => (info ? (lang === 'zh' ? info.zh : info.en) : '')
      const s = blob.stats || {}
      const lines = []
      lines.push('[CTFPilot 引擎摘要]')
      lines.push(`实战题目 ${s.total ?? 0} · 已解出 ${s.solved ?? 0} · 解出率 ${fmtPercent(s.rate)} · 引擎尝试 ${s.attempts ?? 0} · 经验卡 ${s.lessons ?? 0}`)
      if (Array.isArray(blob.modes) && blob.modes.length) {
        const modeTotal = blob.modes.reduce((n, m) => n + num(m.count, 0), 0)
        lines.push('解题通道: ' + blob.modes.map((m) => {
          const label = pick(MODE_INFO[str(m.mode, '')]) || str(m.mode, '')
          const pct = modeTotal > 0 ? Math.round((num(m.count, 0) / modeTotal) * 100) : 0
          return `${label} ${num(m.count, 0)}（${pct}%）`
        }).join(' · '))
      }
      const errs = mergeErrorRows(blob.errors)
      if (errs.length) {
        const errTotal = errs.reduce((n, e) => n + e.count, 0)
        lines.push('失败画像: ' + errs.slice(0, 5).map((e) => {
          const label = pick(ERR_CLASS_INFO[e.cls]) || e.cls
          const pct = errTotal > 0 ? Math.round((e.count / errTotal) * 100) : 0
          return `${label} ${e.count}（${pct}%，${e.cls}）`
        }).join(' · '))
      }
      if (Array.isArray(blob.detectors) && blob.detectors.length) {
        const top = [...blob.detectors].sort((a, b) => num(b.hits, 0) - num(a.hits, 0)).slice(0, 5)
        lines.push('高频探测器: ' + top.map((d) => `${str(d.detector, '')} ${num(d.hits, 0)}/${num(d.attempts, 0)}`).join(' · '))
      }
      return lines.join('\n')
    }
    /** 台账导出 CSV（纯客户端，Excel 友好：UTF-8 BOM + RFC4180 引号转义）。 */
    function exportChallsCsv(rows) {
      try {
        if (typeof document === 'undefined' || typeof Blob === 'undefined' ||
            typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return 'unsupported'
        const esc = (v) => {
          const s = String(v == null ? '' : v)
          return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
        }
        const head = ['名称', '分类', '题型（中文）', '通道', '已解出', 'flag', '最近时间', '学习题']
        const lines = [head.join(',')]
        for (const c of rows || []) {
          lines.push([c.name, c.cat, catDisp(c.cat), c.mode, c.solved ? '是' : '否', c.flag, c.time, c.kind === 'learn' ? '是' : '否'].map(esc).join(','))
        }
        const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = 'ctfpilot-ledger-' + new Date().toISOString().slice(0, 10) + '.csv'
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        setTimeout(() => { try { URL.revokeObjectURL(url) } catch (_e) { /* 已释放 */ } }, 5000)
        return 'ok'
      } catch (_e) {
        return 'unsupported'
      }
    }

    function KnowledgePanel(props) {
      const t = props.t
      const blob = props.blob
      const sub = props.sub
      const setSub = props.setSub
      const query = props.query
      const setQuery = props.setQuery
      const catFilter = props.catFilter
      const setCatFilter = props.setCatFilter
      const showLearned = props.showLearned
      const setShowLearned = props.setShowLearned
      const lessonQuery = props.lessonQuery
      const setLessonQuery = props.setLessonQuery
      const onOpenChallenge = props.onOpenChallenge

      // Top-12：单遍插入有序小数组（O(n·12)），避免全量 slice+sort
      // （O(n log n) + 两次数组复制）；detectors 随账本增长时可感知。
      const detSorted = useMemo(() => {
        const arr = blob === null || !Array.isArray(blob.detectors) ? [] : blob.detectors
        const top = []
        for (const d of arr) {
          let i = 0
          while (i < top.length &&
            (top[i].hits > d.hits || (top[i].hits === d.hits && top[i].attempts >= d.attempts))) i++
          if (i >= 12) continue
          top.splice(i, 0, d)
          if (top.length > 12) top.pop()
        }
        return top
      }, [blob])

      const filtered = useMemo(() => {
        if (!blob) return []
        const q = query.trim().toLowerCase()
        const cat = catFilter
        return blob.challs.filter((c) =>
          // kind='learn' 只有学 writeup 的导入记录，非真实解题：默认隐藏。
          (!showLearned && c.kind === 'learn' ? false :
            (!cat || c.cat === cat) &&
            (!q || challSearchText(c).includes(q))),
        )
      }, [blob, query, catFilter, showLearned])

      const lessonFiltered = useMemo(() => {
        if (!blob) return []
        const q = lessonQuery.trim().toLowerCase()
        if (!q) return blob.lessons
        return blob.lessons.filter((les) => lessonSearchText(les).includes(q))
      }, [blob, lessonQuery])

      const kpis = useMemo(
        () =>
          blob
            ? [
                { label: t('totalChalls'), value: blob.stats.total, unit: t('unitChalls'), title: t('totalChallsTitle') },
                { label: t('solved'), value: blob.stats.solved, unit: t('unitChalls') },
                { label: t('rate'), value: fmtPercent(blob.stats.rate), unit: '', title: t('rateTitle') },
                { label: t('attemptsTotal'), value: blob.stats.attempts, unit: t('unitAttempts'), title: t('attemptsTotalTitle') },
                { label: t('lessons'), value: blob.stats.lessons, unit: t('unitChalls') },
              ]
            : [],
        [blob, t],
      )
      // 导出/诊断的局部反馈（组件内短生命周期，不跨挂载）。
      const [csvMsg, setCsvMsg] = useState('')
      const [diagText, setDiagText] = useState('')
      const [diagCopied, setDiagCopied] = useState(false)
      // 经验卡详情展开（0.4.6）：同时只展开一张；行数可变数据不走 hooks，
      // 展开态/正文折叠/复制回执全部收在这三个固定顺序的 state 里。
      const [lessonOpen, setLessonOpen] = useState(null) // { id, record, status } | null
      const [lessonBodyFull, setLessonBodyFull] = useState(false)
      const [lessonPathCopied, setLessonPathCopied] = useState(false)

      async function openLesson(les) {
        const id = les && les.id != null ? String(les.id) : ''
        if (lessonOpen && String(lessonOpen.id) === id) { setLessonOpen(null); return } // 再点收起
        if (!id) {
          // 旧 Host/旧缓存无 lessons[].id：卡不可点（LessonItem 已判），防御性兑底。
          setLessonOpen({ id: '', record: null, status: 'error' })
          return
        }
        setLessonBodyFull(false)
        setLessonPathCopied(false)
        const cacheKey = 'lesson-detail:' + id
        const cached = panelCacheGet(cacheKey)
        if (cached !== null && Date.now() - cached.at < PANEL_REVALIDATE_MS) {
          setLessonOpen({ id, record: cached.data, status: 'ok' })
          return
        }
        if (cached !== null) setLessonOpen({ id, record: cached.data, status: 'ok' })
        else setLessonOpen({ id, record: null, status: 'loading' })
        try {
          const out = await panelDataFetch(`/ctf-lesson-detail --id ${id}`, { method: 'GET' })
          const text = resultTextOf(out)
          if (text === undefined) throw new Error('lesson-detail call failed')
          const rec = normalizeLessonDetail(JSON.parse(text))
          panelCacheSet(cacheKey, rec)
          setLessonOpen((cur) => (cur && String(cur.id) === id ? { id, record: rec, status: 'ok' } : cur))
        } catch (err) {
          // 有缓存：保留旧详情上屏（后台校验失败不打断显示）；无缓存：显式错误。
          if (cached === null) setLessonOpen((cur) => (cur && String(cur.id) === id ? { id, record: null, status: 'error' } : cur))
          else { try { console.error('[ctfpilot] lesson-detail revalidate failed:', err) } catch (_c) { /* console 不可用 */ } }
        }
      }

      async function copyLessonPath(p) {
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(p)
            setLessonPathCopied(true)
            setTimeout(() => { try { setLessonPathCopied(false) } catch (_e) { /* 已卸载 */ } }, 2000)
          }
        } catch (_e) { /* 剪贴板不可用：路径仍在 title 悬停里可手动选 */ }
      }

      const segBtn = (key, label, count) =>
        h('button', {
          key: `seg-${key}`,
          type: 'button',
          role: 'tab',
          'aria-selected': sub === key,
          className: sub === key ? 'ctfp-seg-btn ctfp-seg-btn--on' : 'ctfp-seg-btn',
          onClick: () => { setSub(key) },
        }, label, count !== null && count !== undefined ? h('span', { className: 'ctfp-seg-count' }, String(count)) : null)

      const lessonCount = Array.isArray(blob.lessons) ? blob.lessons.length : 0
      const detCount = Array.isArray(blob.detectors) ? blob.detectors.length : 0
      const learnCount = useMemo(() => (Array.isArray(blob.challs) ? blob.challs.filter((c) => c.kind === 'learn').length : 0), [blob])
      // 分类 solved/total 对照表（下拉选项内嵌「misc（1/129）」——分类进度区
      // 已删，信息不丢、零纵向空间）。
      const catStats = useMemo(() => {
        const m = new Map()
        for (const r of Array.isArray(blob.bycat) ? blob.bycat : []) {
          if (r && typeof r === 'object' && r.cat) m.set(str(r.cat, ''), `${num(r.solved, 0)}/${num(r.total, 0)}`)
        }
        return m
      }, [blob])
      // 失败画像（归并后）与占比（交付整改：第三列由「成功数」改为占比）。
      const errRows = useMemo(() => {
        const merged = mergeErrorRows(blob.errors)
        const total = merged.reduce((n, e) => n + e.count, 0)
        return { rows: merged, total }
      }, [blob])
      // 通道占比（按题数而非引擎总记录数——用户问的是"谁在解题"）。
      const modeRows = useMemo(() => {
        const arr = Array.isArray(blob.modes) ? blob.modes.filter((m) => m && typeof m === 'object') : []
        const total = arr.reduce((n, m) => n + num(m.count, 0), 0)
        for (const m of arr) m._sharePct = total > 0 ? Math.round((num(m.count, 0) / total) * 100) : 0
        return { arr, total }
      }, [blob])

      // 分类下拉两级分组（evolve-20261201-01）：按 taxonomy 领域分组到
      // optgroup；未登记/旧数据的 category 归入「未归入领域」。taxonomy 缺失
      // （旧 Host）时退回平铺列表。新领域加进 taxonomy.json 后自动成组，零前端改动。
      const catGrouped = useMemo(() => {
        const cats = [...new Set(blob.challs.map((c) => c.cat).filter(Boolean))].sort()
        const tax = blob.taxonomy
        if (!tax) return null
        const domOf = new Map()
        const catLabel = new Map()
        for (const [dId, d] of Object.entries(tax.domains || {})) {
          for (const cId of Object.keys(d.categories || {})) {
            domOf.set(cId, dId)
            catLabel.set(cId, d.categories[cId].label || {})
          }
        }
        const groups = new Map()
        const rest = []
        for (const cat of cats) {
          const dId = domOf.get(cat)
          if (dId) {
            if (!groups.has(dId)) groups.set(dId, [])
            groups.get(dId).push(cat)
          } else {
            rest.push(cat)
          }
        }
        return {
          groups, rest,
          domLabel: (dId) => {
            const d = (tax.domains || {})[dId] || {}
            const lab = d.label || {}
            return lab[currentPanelLang] || lab.zh || lab.en || dId
          },
          catLabel: (cat) => {
            const lab = catLabel.get(cat) || {}
            const shown = lab[currentPanelLang] || lab.zh || lab.en || cat
            const stat = catStats.has(cat) ? `（${catStats.get(cat)}）` : ''
            return shown === cat ? cat + stat : `${shown} · ${cat}${stat}`
          },
        }
      }, [blob, catStats])

      return h(React.Fragment, null,
        h('div', { className: 'ctfp-kpis' }, kpis.map((k, i) => h(KpiCard, { key: `kpi-${i}`, label: k.label, value: k.value, unit: k.unit, title: k.title }))),

        h(
          'div',
          { className: 'ctfp-seg', role: 'tablist', 'aria-label': t('knowledgeTitle') },
          [
            segBtn('challs', t('knowledgeTabChalls'), filtered.length),
            segBtn('lessons', t('knowledgeTabLessons'), lessonCount),
            segBtn('observe', t('knowledgeTabObserve'), detCount),
          ],
        ),

        // —— 题目：分类下拉（内嵌 solved/total）+ 搜索 + 导出；点击行进入详情页 ——
        sub === 'challs' && h(
          'section',
          { className: 'ctfp-section' },
          h('h2', null, t('knowledgeTabChalls'), h('span', { className: 'ctfp-catcount' }, t('ledgerCount', { n: filtered.length }))),
          // 分类进度区已删（交付整改）：分类/解出信息内嵌到下拉选项「misc（11/129）」。
          blob.stats.total > (Array.isArray(blob.challs) ? blob.challs.length : 0)
            ? h('p', { className: 'ctfp-sub', style: { margin: '0 0 8px', whiteSpace: 'normal' } },
                t('ledgerShownNote', { shown: Array.isArray(blob.challs) ? blob.challs.length : 0, total: blob.stats.total }))
            : null,
          h('div', { className: 'ctfp-filterbar' },
            h('select', {
              className: 'ctfp-filter-sel',
              value: catFilter,
              onChange: (e) => { setCatFilter(e.target.value) },
              'aria-label': t('colCat'),
              title: t('taxonomyFromWriteupHint'),
            }, catGrouped
              ? [
                  h('option', { value: '' }, t('filterAll')),
                  ...[...catGrouped.groups.entries()].map(([dId, cats]) =>
                    h('optgroup', { key: `og-${dId}`, label: catGrouped.domLabel(dId) },
                      cats.map((cat) => h('option', { key: `opt-${cat}`, value: cat },
                        catGrouped.catLabel(cat))))),
                  ...(catGrouped.rest.length
                    ? [h('optgroup', { key: 'og-other', label: t('catUngrouped') },
                        catGrouped.rest.map((cat) => h('option', { key: `opt-${cat}`, value: cat },
                          catStats.has(cat) ? `${cat}（${catStats.get(cat)}）` : cat)))]
                    : []),
                ]
              : [
                  h('option', { value: '' }, t('filterAll')),
                  ...[...new Set(blob.challs.map((c) => c.cat).filter(Boolean))]
                    .sort()
                    .map((cat) => h('option', { key: `opt-${cat}`, value: cat },
                      catStats.has(cat) ? `${cat}（${catStats.get(cat)}）` : cat)),
                ]),
            blob.challs.some((c) => c.kind === 'learn')
              ? h('label', { className: 'ctfp-learn-toggle', title: t('learnOnlyTitle') },
                  h('input', {
                    type: 'checkbox',
                    checked: showLearned,
                    onChange: (e) => { setShowLearned(e.target.checked) },
                  }),
                  `${t('showLearned')}（${learnCount}）`)
              : null,
            h('button', {
              className: 'ctfp-btn', type: 'button',
              title: t('exportCsvTitle'),
              onClick: () => {
                const r = exportChallsCsv(filtered)
                setCsvMsg(r === 'ok' ? t('exportCsvDone', { n: filtered.length }) : t('exportCsvUnsupported'))
              },
            }, t('exportCsv')),
            csvMsg ? h('span', { className: 'ctfp-catcount', role: 'status' }, csvMsg) : null,
          ),
          h('input', {
            className: 'ctfp-search',
            type: 'search',
            placeholder: t('searchPlaceholder'),
            value: query,
            onChange: (e) => { setQuery(e.target.value) },
            'aria-label': t('searchPlaceholder'),
          }),
          filtered.length === 0
            ? h('div', { className: 'ctfp-empty' }, t('noLedgerMatch'))
            : h(
                'div',
                { className: 'ctfp-ledger' },
                filtered.map((ch) =>
                  h(LedgerRow, {
                    key: `ledger-${ch.id || ch.name || 'x'}`,
                    ch,
                    t,
                    onClick: () => { onOpenChallenge(ch) },
                  }),
                ),
              ),
        ),

        // —— 经验卡：按技术 / 分类 / 来源检索 ——
        sub === 'lessons' && h(
          'section',
          { className: 'ctfp-section' },
          h('h2', null, t('knowledgeTabLessons'), h('span', { className: 'ctfp-catcount' }, t('lessonsCount', { n: lessonFiltered.length }))),
          h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('knowledgeLessonsSub')),
          num(blob.stats.lessons, 0) > lessonCount
            ? h('p', { className: 'ctfp-sub', style: { margin: '-2px 0 8px', whiteSpace: 'normal' } },
                t('lessonsShownNote', { shown: lessonCount, total: num(blob.stats.lessons, 0) }))
            : null,
          h('input', {
            className: 'ctfp-search',
            type: 'search',
            placeholder: t('lessonSearchPh'),
            value: lessonQuery,
            onChange: (e) => { setLessonQuery(e.target.value) },
            'aria-label': t('lessonSearchPh'),
          }),
          lessonFiltered.length === 0
            ? h('div', { className: 'ctfp-empty' }, blob.lessons.length === 0 ? t('noLessons') : t('noLessonsMatch'))
            : h(
                'div',
                { className: 'ctfp-lessons' },
                lessonFiltered.slice(0, 60).map((les) => {
                  const open = lessonOpen && String(lessonOpen.id) === String(les.id != null ? les.id : '')
                  return h(
                    React.Fragment,
                    { key: `les-${les.id != null && les.id !== '' ? les.id : `${les.cat}:${les.tech}:${les.time}`}` },
                    h(LessonItem, {
                      les,
                      t,
                      expanded: Boolean(open),
                      onClick: (l) => { void openLesson(l) },
                    }),
                    open
                      ? h(LessonDetailCard, {
                          record: lessonOpen.record,
                          status: lessonOpen.status,
                          t,
                          bodyFull: lessonBodyFull,
                          onToggleBody: () => { setLessonBodyFull((v) => !v) },
                          onCopyPath: (p) => { void copyLessonPath(p) },
                          pathCopied: lessonPathCopied,
                        })
                      : null,
                  )
                }),
              ),
        ),

        // —— 引擎观察：探测器命中 + 失败画像（人话归因）+ 解题通道（诊断信息集中一处）——
        sub === 'observe' && h(React.Fragment, null,
          h('p', { className: 'ctfp-note ctfp-note--hint' }, t('knowledgeObserveSub')),
          // 诊断摘要（交付整改补齐的运维出口）：一键复制/展示可读文本，粘贴给
          // AI 运维即可展开排查——数字不该只活在表格里。
          h('div', { className: 'ctfp-toolbar', style: { marginTop: '0' } },
            h('button', {
              className: 'ctfp-btn', type: 'button',
              title: t('copyDiagTitle'),
              onClick: async () => {
                const summary = buildDiagSummary(blob, t)
                setDiagText(summary)
                setDiagCopied(false)
                try {
                  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                    await navigator.clipboard.writeText(summary)
                    setDiagCopied(true)
                  }
                } catch (_e) { /* 剪贴板不可用：下方 pre 仍可手动复制 */ }
              },
            }, t('copyDiag')),
            diagText ? h('span', { className: 'ctfp-catcount' }, diagCopied ? t('copyDiagDone') : t('copyDiagFail')) : null),
          diagText ? h('pre', { className: 'ctfp-pre' }, diagText) : null,
          h(
            'section',
            { className: 'ctfp-section' },
            h('h2', null, t('detectorsTitle'), h('span', { className: 'ctfp-catcount' }, `${detCount}`)),
            h('p', { className: 'ctfp-sub', style: { marginBottom: '8px', whiteSpace: 'normal' } }, t('obsDetectorsSub')),
            blob.detectors.length === 0
              ? h('div', { className: 'ctfp-empty' }, t('noDetectors'))
              : h(
                  'div',
                  { className: 'ctfp-dets' },
                  h(
                    'div',
                    { className: 'ctfp-detrow ctfp-dethead' },
                    h('span', null, t('colDetector')),
                    h('span', null, t('colPhase')),
                    h('span', null, t('colAttempts')),
                    h('span', null, t('colHits')),
                    h('span', null, t('colHitRate')),
                  ),
                  detSorted.map((det) => h(DetectorRow, { key: `det-${det.detector || det.phase || '?'}`, det, t })),
                ),
          ),
          h(
            'section',
            { className: 'ctfp-section' },
            h('h2', null,
              t('errorsTitle'),
              h('span', { className: 'ctfp-catcount' }, t('errClasses', { n: errRows.rows.length }))),
            h('p', { className: 'ctfp-sub', style: { marginBottom: '8px', whiteSpace: 'normal' } }, t('obsErrorsSub')),
            errRows.rows.length === 0
              ? h('div', { className: 'ctfp-empty' }, t('noErrors'))
              : h(
                  'div',
                  { className: 'ctfp-dets' },
                  h(
                    'div',
                    { className: 'ctfp-detrow ctfp-dethead' },
                    h('span', null, t('colErrClass')),
                    h('span', null, t('colErrCount')),
                    h('span', null, t('colErrShare')),
                  ),
                  errRows.rows.slice(0, 12).map((er) => h(ErrorRow, {
                    key: `err-${er.cls}`,
                    er: { ...er, mergedInto: String(er.cls).indexOf('semantic:') === 0 ? '' : ('semantic:' + String(er.cls)) },
                    t,
                    sharePct: errRows.total > 0 ? Math.round((er.count / errRows.total) * 100) : 0,
                  })),
                ),
          ),
          h(
            'section',
            { className: 'ctfp-section' },
            h('h2', null, t('modesTitle')),
            h('p', { className: 'ctfp-sub', style: { marginBottom: '8px', whiteSpace: 'normal' } }, t('obsModesSub')),
            modeRows.arr.length === 0
              ? h('div', { className: 'ctfp-empty' }, t('noModes'))
              : h(
                  'div',
                  { className: 'ctfp-cats' },
                  modeRows.arr.slice(0, 6).map((row) =>
                    h(ModeRow, {
                      key: `mode-${row.mode || '?'}`,
                      row,
                      t,
                      total: modeRows.total,
                      sharePct: row._sharePct,
                    }),
                  ),
                ),
          ),
        ),
      )
    }

    /* ============================================================
     * UI-0a：命令速查浮层（0.4.3 可发现性整改）。
     * 「功能都有按钮、命令是等效入口」的对照表——数据来自
     * COMMAND_CHEATSHEET；覆盖完整性由 verify-commands 断言兜底。
     * 出口三个：右上关闭按钮 / 遮罩点击 / Escape。
     * ============================================================ */
    /** 速查表双语字段取词（供浮层渲染共用）。 */
    function cheatsheetPick(lang, v) {
      return v && typeof v === 'object' ? String(v[lang] || v.en || v.zh || '') : String(v || '')
    }

    function CheatsheetOverlayHost(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      const onClose = typeof props.onClose === 'function' ? props.onClose : null
      return h('div', {
        className: 'ctfp-helpmask',
        role: 'dialog',
        tabIndex: -1,
        onClick: () => { if (onClose) onClose() },
        onKeyDown: (e) => { if (e && (e.key === 'Escape' || e.key === 'Esc') && onClose) onClose() },
      },
      h('div', { className: 'ctfp-helpbox', onClick: (e) => { e.stopPropagation() } },
        h('div', { className: 'ctfp-helpbox__head' },
          h('div', null,
            h('h2', { className: 'ctfp-helpbox__title' }, t('helpTitle')),
            h('p', { className: 'ctfp-sub', style: { margin: '2px 0 0' } }, t('helpSub'))),
          h('button', { className: 'ctfp-btn', type: 'button', onClick: () => { if (onClose) onClose() } }, t('helpClose'))),
        h('div', { className: 'ctfp-helpscroll' },
          COMMAND_CHEATSHEET.map((grp) =>
            h('section', { key: 'help-grp-' + grp.groupKey, className: 'ctfp-helpgrp' },
              h('h3', { className: 'ctfp-helpgrp__t' }, t(grp.groupKey)),
              grp.subKey ? h('p', { className: 'ctfp-sub', style: { margin: '2px 0 6px' } }, t(grp.subKey)) : null,
              h('table', { className: 'ctfp-helptbl' },
                h('thead', null, h('tr', null,
                  h('th', null, t('helpColScene')),
                  h('th', null, t('helpColWhere')),
                  h('th', null, t('helpColCmd')))),
                h('tbody', null, grp.rows.map((row, i) =>
                  h('tr', { key: 'help-row-' + grp.groupKey + '-' + i },
                    h('td', null, cheatsheetPick(cheatsheetLang(t), row.scene)),
                    h('td', { className: 'ctfp-helptbl__where' }, cheatsheetPick(cheatsheetLang(t), row.where)),
                    h('td', null, h('code', { className: 'ctfp-sflag' }, row.cmd)))))))))))
    }

    /* ============================================================
     * UI-0b：待补战绩卡（「正在解题」tab 顶部，0.4.3）。
     * write-ahead 队列的面板投影：引擎不可用期间确认的战绩在此全量
     * 可见（引擎状态、条目、重试次数），并提供「立即补记账」与「去体检」。
     * 数据源：dashboard blob 的 pendingWins 字段（Host 侧每次现读队列
     * 文件，入队/摘除均作废看板缓存，同拍一致）。
     * ============================================================ */
    function PendingWinsCard(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      const pendingWins = props && props.pendingWins && typeof props.pendingWins === 'object'
        ? props.pendingWins : { count: 0, items: [] }
      const engineOk = Boolean(props && props.engineOk)
      const onRetry = typeof props.onRetry === 'function' ? props.onRetry : null
      const onDoctor = typeof props.onDoctor === 'function' ? props.onDoctor : null
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const busyRef = useRef(false)
      if (!pendingWins || num(pendingWins.count, 0) <= 0) return null
      const items = Array.isArray(pendingWins.items) ? pendingWins.items : []
      const doRetry = async () => {
        if (busyRef.current) return
        busyRef.current = true
        setBusy(true)
        setMsg('')
        try {
          if (onRetry) await onRetry()
        } catch (_e) { /* 轮询链路失败静默：下拍自动补账兜底 */ }
        finally { busyRef.current = false; setBusy(false) }
      }
      return h('div', { className: 'ctfp-pending', role: 'status' },
        h('div', { className: 'ctfp-pending__head' },
          h('strong', null, t('pwTitle', { n: pendingWins.count })),
          engineOk
            ? h('span', { className: 'ctfp-runstate' }, t('statusEngineOk'))
            : h('button', { className: 'ctfp-btn', type: 'button', onClick: () => { if (onDoctor) onDoctor() } }, t('pwGoDoctor'))),
        h('p', { className: 'ctfp-sub', style: { margin: '4px 0 6px', whiteSpace: 'normal' } },
          engineOk ? t('pwSubOk') : t('pwSubBad')),
        items.length
          ? h('ul', { className: 'ctfp-pending__list' },
              items.map((p, i) => h('li', { key: 'pw-' + i },
                h('span', { className: 'ctfp-pending__name' }, String(p.name || '')),
                p.category ? h('span', { className: 'ctfp-badge' }, String(p.category)) : null,
                p.flag ? h('code', { className: 'ctfp-sflag' }, String(p.flag)) : null,
                p.stuck
                  ? h('span', { className: 'ctfp-pending__meta', role: 'alert' }, t('pwItemStuck'))
                  : (num(p.attempts, 0) > 0 ? h('span', { className: 'ctfp-pending__meta' }, t('pwItemAttempts', { n: p.attempts })) : null),
                p.ts ? h('span', { className: 'ctfp-pending__meta' }, String(p.ts).replace('T', ' ').slice(0, 19)) : null)))
          : null,
        onRetry
          ? h('div', { className: 'ctfp-pending__actions' },
              h('button', { className: 'ctfp-btn', type: 'button', disabled: busy, onClick: () => { void doRetry() } },
                busy ? t('pwRetryBusy') : t('pwRetryNow')),
              msg ? h('span', { className: 'ctfp-catcount' }, msg) : null)
          : null)
    }

    /**
     * 主面板：标签顺序按日常动线固定——
     *   开始解题 → 正在解题 → 工具管理 → 知识库 → 题库精炼 → 系统演进。
     * 前三个是操作面；知识库是记忆面；题库精炼与系统演进分别只动
     * 「题库资产」与「工装本身」，文案互相指路，杜绝名称混淆。
     * 标签持久化（重开回上次所在屏）；解题/工具/考核/提案角标由模块级
     * 订阅驱动（零额外轮询）。
     */
    function CtfpilotPanel(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      const [blob, setBlob] = useState(null)
      const [status, setStatus] = useState('loading') // loading | error | ok | empty
      const [query, setQuery] = useState('')
      /** 详情页目标题目；非 null 时整屏渲染该题详情页。 */
      const [detailCh, setDetailCh] = useState(null)
      /** 分类下拉预选值（'' = 全部分类）。 */
      const [catFilter, setCatFilter] = useState('')
      /** 是否在台账中展示「只有学习导入记录」的题（默认隐藏）。 */
      const [showLearned, setShowLearned] = useState(false)
      /** 知识库二级分段：challs | lessons | observe。 */
      const [knowledgeSub, setKnowledgeSub] = useState('challs')
      /** 经验卡检索词（与题目检索分开，互不干扰）。 */
      const [lessonQuery, setLessonQuery] = useState('')
      /** 主标签：solve | solving | tools | knowledge | refinery | evolution；首访默认开始解题。 */
      const [tab, setTabRaw] = useState(() => readPersistedTab())
      /** 命令速查浮层开关（头部「帮助」按钮，0.4.3）。 */
      const [helpOpen, setHelpOpen] = useState(false)
      /** 模块级订阅（看板缓存/解题板）驱动的角标刷新计数。 */
      const [, setBadgeTick] = useState(0)

      const selectTab = (key) => {
        setTabRaw(key)
        persistTab(key)
      }

      useEffect(() => {
        const a = subscribeSolveBoard(() => setBadgeTick((n) => n + 1))
        const b = subscribePanelCache(() => setBadgeTick((n) => n + 1))
        return () => { a(); if (typeof b === 'function') b() }
      }, [])

      // 数据上屏与状态面判定（拉取结果与缓存命中共用）。
      // setBlob 用函数式更新：sessions.list 每次快照变更都会触发一次 loadPanel，
      // 缓存命中时同引用不重设，真实 React 对同引用 state 自动 bail out（防渲染风暴）。
      const present = (data) => {
        setBlob((prev) => (prev === data ? prev : data))
        setStatus(
          data.challs.length === 0 &&
            data.lessons.length === 0 &&
            data.detectors.length === 0 &&
            data.bycat.length === 0
            ? 'empty'
            : 'ok',
        )
      }

      // 拉取引擎看板并写入模块级缓存。stale-while-revalidate（官方 sidebar-files
      // 的 ready+refreshing 语义）：缓存命中立即上屏旧数据，后台静默再校验，
      // 新数据到达后内容级比较替换；只有真正无缓存时才显示 loading。
      const loadPanel = useCallback(async (opts) => {
        const force = Boolean(opts && opts.force)
        // ① 缓存命中（含 UI 重启后的 localStorage 恢复）：立即上屏，零等待。
        if (dashboardCache !== null) present(dashboardCache.data)
        // ② 后台再校验：节流窗口内跳过（防 sessions.list 快照订阅风暴）；
        //    强制刷新不受节流。
        if (
          !force &&
          dashboardCache !== null &&
          Date.now() - dashboardCache.at < DASHBOARD_REVALIDATE_MS
        ) return
        if (dashboardInFlight) return
        dashboardInFlight = true
        try {
          const out = await panelDataFetch('/ctf-dashboard', { method: 'GET' })
          const text = resultTextOf(out)
          if (text === undefined) throw new Error('dashboard call failed')
          const normalized = normalizeBlob(JSON.parse(text))
          const fingerprint = JSON.stringify(normalized)
          // 内容级比较：账本未变（Host 侧签名命中直接回快照）时不重渲染；
          // 变了才替换上屏。看板数据全局，与会话无关，切会话不作废。
          const changed = dashboardCache === null || dashboardCache.fingerprint !== fingerprint
          dashboardCache = { data: normalized, fingerprint, at: Date.now() }
          persistDashboard()
          if (changed) present(normalized)
        } catch (_err) {
          // 无缓存：失败必须显形（error 态 + 重试按钮）；有缓存：保留旧数据
          // 继续显示（refreshing 语义），失败记入 console 诊断——Host 侧命令
          // 包装层已把异常落盘 ctfpilot-errors.log（第二显形通道）。
          if (dashboardCache === null) {
            setBlob(null)
            setStatus('error')
          } else {
            try { console.error('[ctfpilot] dashboard revalidate failed:', _err) } catch (_c) { /* console 不可用 */ }
          }
        } finally {
          dashboardInFlight = false
        }
      }, [])

      useEffect(() => {
        void loadPanel()
      }, [loadPanel])

      // 会话切换（任意会话的回合尾部渲染过）触发一次再校验：
      // 事件订阅而非定时器，无轮询成本。
      const loadLatest = useRef(loadPanel)
      loadLatest.current = loadPanel
      useEffect(() => {
        return subscribeCurrentSession(() => {
          void loadLatest.current()
        })
      }, [])

      // sessions 列表快照变更也驱动一次再校验：切工作区/会话可能伴随记账
      // 更新。loadPanel 有防重入 + 同引用 present bail out，无渲染风暴风险。
      useEffect(() => {
        const s = sessionsHolder
        if (!s || !s.list || typeof s.list.subscribe !== 'function') return () => {}
        return s.list.subscribe(() => {
          void loadLatest.current()
        })
      }, [])

      const refreshButton = h(
        'button',
        {
          className: 'ctfp-btn',
          onClick: () => {
            // 手动刷新：绕过节流强制再校验；在途请求未落地时由其完成后
            // 内容比较自然刷新，不重复并发。
            void loadPanel({ force: true })
          },
          'aria-label': t('refresh'),
        },
        [h('span', null, '↻'), h('span', null, t('refresh'))],
      )

      // —— 引擎健康 + 待补战绩常显徽章（0.4.3 可发现性整改）——
      // 实锤驱动：引擎因解释器缺失自 11-27 起全灭 4 天，用户只在解出错题
      // 点记账时才撞见——状态只在知识库 tab 的横幅里隐性存在。现在把它升到
      // 面板头部，任何 tab 一眼可见：✓ = 引擎链路活着；✗ = 引擎不可用，
      // 点击直达系统演进体检；待补 N = write-ahead 队列里安全暂存的战绩，
      // 点击直达「正在解题」卡片。数据零额外请求：引擎态看 dashboard 拉取
      // 成败，待补数随 blob 一起回。
      const engineOk = status === 'ok' || status === 'empty'
      const pendingData = blob && blob.pendingWins ? blob.pendingWins : null
      const pendingCount = pendingData ? num(pendingData.count, 0) : 0
      const enginePill = h(
        'button',
        {
          className: 'ctfp-pill ctfp-pill--' + (engineOk ? 'ok' : status === 'error' ? 'bad' : 'wait'),
          type: 'button',
          title: t('statusEngineTitle'),
          onClick: () => { if (!engineOk) selectTab('evolution') },
        },
        engineOk ? t('statusEngineOk') : status === 'error' ? t('statusEngineBad') : t('statusEngineWait'),
      )
      const pendingPill = pendingCount > 0
        ? h(
            'button',
            {
              className: 'ctfp-pill ctfp-pill--warn',
              type: 'button',
              title: t('statusPendingTitle', { n: pendingCount }),
              onClick: () => { selectTab('solving') },
            },
            t('statusPendingBadge', { n: pendingCount }),
          )
        : null
      const helpButton = h(
        'button',
        { className: 'ctfp-btn', type: 'button', onClick: () => { setHelpOpen(true) }, 'aria-label': t('helpTitle') },
        t('helpBtn'),
      )

      // —— 标签角标：只读模块级缓存，不额外发请求 ——
      const board = readSolveBoard()
      let runningCount = 0
      for (const entry of Object.values(board)) {
        if (entry && typeof entry === 'object' && entry.running) runningCount++
      }
      const toolsCache = panelCacheGet('tools-status')
      const toolsRows = toolsCache && Array.isArray(toolsCache.data) ? toolsCache.data : []
      const missingTools = toolsRows.filter((r) => r && !r.ok && r.kind !== 'mcp').length
      const rdCache = panelCacheGet('redrill-status')
      const redrillActive = Boolean(rdCache && rdCache.data && rdCache.data.status === 'active')
      const rsiCache = panelCacheGet('rsi-list')
      const rsiRows = rsiCache && Array.isArray(rsiCache.data) ? rsiCache.data : []
      const rsiPending = rsiRows.filter((r) => r && r.status === 'proposed').length

      const badge = (text, kind, title) =>
        text
          ? h('span', { className: 'ctfp-tab__badge' + (kind ? ` ctfp-tab__badge--${kind}` : ''), title: title || text }, String(text))
          : null

      const tabDefs = [
        { key: 'solve', label: t('tabSolve') },
        { key: 'solving', label: t('solvingTab'), badgeNode: runningCount > 0 ? badge(runningCount, 'run', t('tabBadgeRunning', { n: runningCount })) : null },
        { key: 'tools', label: t('tabTools'), badgeNode: missingTools > 0 ? badge(missingTools, 'warn', t('tabBadgeMissing', { n: missingTools })) : null },
        { key: 'knowledge', label: t('tabKnowledge') },
        { key: 'refinery', label: t('tabRefinery'), badgeNode: redrillActive ? h('span', { className: 'ctfp-tab__dot', title: t('tabBadgeRedrill') }) : null },
        { key: 'evolution', label: t('tabEvolution'), badgeNode: rsiPending > 0 ? badge(rsiPending, 'warn', t('tabBadgeRsi', { n: rsiPending })) : null },
      ]

      return h(
        'div',
        { className: 'ctfp-root' },
        Styles(),
        // 详情页优先：选中题目后整屏渲染该题（返回时保留知识库分段与检索词）。
        detailCh
          ? h(ChallengeDetail, {
              challenge: detailCh,
              onBack: () => { setDetailCh(null) },
            })
          : h(React.Fragment, null,
              h(
                'header',
                { className: 'ctfp-head' },
                h('div', null, h('h1', { className: 'ctfp-title' }, t('panelTitle')), h('p', { className: 'ctfp-sub' }, t('panelSub'))),
                h('div', { className: 'ctfp-head__acts' }, helpButton, refreshButton),
                // 常显状态行：引擎健康 + 待补战绩（任何 tab 一眼可见，0.4.3）。
                h('div', { className: 'ctfp-statusline' }, enginePill, pendingPill),
              ),

              // 命令速查浮层（头部「帮助」按钮唤起，0.4.3）：Escape/遮罩/关闭钮三出口。
              helpOpen ? h(CheatsheetOverlayHost, { t, onClose: () => { setHelpOpen(false) } }) : null,

              // 状态面：失败时全局横幅（带重试）。加载/空态不再霸占整屏——
              // 工具管理/题库精炼/系统演进不依赖账本数据，账本为空或读取失败
              // 时用户仍必须能进入这三屏；知识库自己的提示落在屏内。
              status === 'error'
                ? h(
                    'div',
                    { className: 'ctfp-note', role: 'alert' },
                    h('span', null, t('errorState')),
                    h(
                      'button',
                      { className: 'ctfp-btn', style: { marginLeft: '10px' }, onClick: () => { void loadPanel() } },
                      t('retry'),
                    ),
                  )
                : null,

              h(React.Fragment, null,
                // 主标签栏：操作三屏在前，记忆与两类演进在后（顺序是用户动线）。
                h('div', { className: 'ctfp-tabs', role: 'tablist' },
                  tabDefs.map((def) =>
                    h('button', {
                      key: `tab-${def.key}`,
                      role: 'tab',
                      type: 'button',
                      'aria-selected': tab === def.key,
                      className: tab === def.key ? 'ctfp-tab ctfp-tab--on' : 'ctfp-tab',
                      onClick: () => { selectTab(def.key) },
                    }, def.label, def.badgeNode || null),
                  ),
                ),

                // 知识库依赖看板数据：仅在无数据时于屏内提示，不拦其他标签。
                tab === 'knowledge'
                  ? (blob
                      ? h(KnowledgePanel, {
                          blob,
                          t,
                          sub: knowledgeSub,
                          setSub: setKnowledgeSub,
                          query,
                          setQuery,
                          catFilter,
                          setCatFilter,
                          showLearned,
                          setShowLearned,
                          lessonQuery,
                          setLessonQuery,
                          onOpenChallenge: (ch) => { setDetailCh(ch) },
                        })
                      : status === 'loading'
                        ? h('div', { className: 'ctfp-note ctfp-note--loading', role: 'status' }, t('loadingState'))
                        : null)
                  : null,
                // —— 题库精炼：交叉重刷 + 批量重刷 + 演练台账（只动题库资产）——
                tab === 'refinery' ? h(ArenaPanel, { t, blob }) : null,
                // —— 系统演进：工装体检 + RSI 提案 + 研究队列（只动插件/预设）——
                tab === 'evolution' ? h(SelfEvoPanel, { t, blob }) : null,
                tab === 'solving'
                  ? h(SolvingBoard, {
                      t,
                      // 待补战绩卡（0.4.3）：数据随 dashboard blob 回传；引擎态同步给卡片；
                      // 「立即补记账」= POST dashboard（成功路径 Host 自动 drain）+ 强刷。
                      pendingWins: blob ? blob.pendingWins : null,
                      engineOk,
                      onRetry: async () => {
                        await panelDataFetch('/ctf-dashboard', { method: 'POST' })
                        void loadPanel({ force: true })
                      },
                      onDoctor: () => { selectTab('evolution') },
                    })
                  : null,
                tab === 'solve' ? h(SolveFormPanel, { t, blob, onStarted: () => selectTab('solving') }) : null,
                tab === 'tools' ? h(ToolsPanel, { t }) : null,
              ),
            ),
      )
    }

    /* ============================================================
     * Feature 2 —— 提交确认卡（SUBMIT CONFIRMATION CARD）
     * ============================================================ */

    function asSnap(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const cand =
        raw.proposals && typeof raw.proposals === 'object' && !Array.isArray(raw.proposals)
          ? raw
          : raw.value && typeof raw.value === 'object' && !Array.isArray(raw.value) && raw.value.proposals
            ? raw.value
            : null
      if (!cand) return null
      return {
        proposals: cand.proposals && typeof cand.proposals === 'object' && !Array.isArray(cand.proposals)
          ? cand.proposals
          : {},
        confirmed: Array.isArray(cand.confirmed) ? cand.confirmed : [],
      }
    }

    /**
     * 经验卡 tags 安全解析：引擎 lessons.tags 存 JSON 字符串（对象四键）；
     * 历史/异常文本（非 JSON 或解析失败）回退按逗号切。
     */
    function parseLessonTags(raw) {
      const text = str(raw, '')
      if (!text) return []
      if (text.charCodeAt(0) === 123 /* '{' */) {
        try {
          const obj = JSON.parse(text)
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            return Object.values(obj).map((v) => String(v == null ? '' : v)).filter(Boolean)
          }
        } catch (_e) { /* fallthrough */ }
      }
      return text.split(',').map((s) => s.trim()).filter(Boolean)
    }

    /** 作废看板缓存新鲜度：提交确认卡记账成功后调用。数据已确定陈旧，但保留
     *  data 先行显示（下次进面板立即出旧数据 + 强制后台再校验，Host 侧快照
     *  已被 /ctf-record-win 作废重查，内容比较后静默替换），不再退回 loading。 */
    function invalidateDashboard() {
      if (dashboardCache !== null) dashboardCache = { ...dashboardCache, at: 0 }
    }

    /* ============================================================
     * 三界面共享状态与工具
     * ============================================================ */

    /** 工作区服务持有者（跳转会话 / 目录选择；缺服务时安全降级）。 */
    let uiWorkspaceHolder = null
    /** Workspace Controller 服务持有者（新建工作区注册：create({path})；缺服务时安全降级）。 */
    let workspacesHolder = null
    /** Session Controller 客户端服务持有者：sessions.open 聚焦会话（openTargetSession）。 */
    let sessionsHolder = null
    /** 状态板持久化键（localStorage：跨会话、跨重载存活）。 */
    const SOLVEBOARD_KEY = 'ctfpilot.solveboard.v1'
    /** 墓碑键：已删除的 sid 列表（防轮询自愈复活）。 */
    const TOMBSTONE_KEY = 'ctfpilot.tombstones.v1'

    // 模块级内存缓存：板数据的主源。localStorage 只做首次加载恢复——
    // 清 localStorage 不丢卡片（2026-12-23 用户实锤"大退回来后卡片全消失"）。
    let boardCache = null

    function readTombstones() {
      try { return new Set(JSON.parse(localStorage.getItem(TOMBSTONE_KEY) || '[]')) }
      catch { return new Set() }
    }
    function writeTombstones(tomb) {
      try { localStorage.setItem(TOMBSTONE_KEY, JSON.stringify([...tomb])) } catch { /* */ }
    }

    function readSolveBoard() {
      // 首次：从 localStorage 恢复（页面刷新/重启后）；之后用内存缓存。
      if (boardCache === null) {
        try {
          const raw = JSON.parse(localStorage.getItem(SOLVEBOARD_KEY) || '{}')
          boardCache = raw && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
        } catch (_e) { boardCache = {} }
      }
      return boardCache
    }

    function writeSolveBoard(sessions) {
      boardCache = sessions || {}
      try { localStorage.setItem(SOLVEBOARD_KEY, JSON.stringify({ version: 1, sessions: boardCache })) }
      catch (_e) { /* 隐私模式 / 配额 */ }
      // [ctf2-log] writeSolveBoard: count + sids
      try { void panelDataFetch('/ctf2-log --writeSolveBoard count=' + Object.keys(boardCache).length + ' sids=' + Object.keys(boardCache).slice(0,5).join(','), { method: 'POST' }) } catch (_c) { /* */ }
    }

    const solveBoardListeners = []
    function notifySolveBoardChanged() { for (const fn of [...solveBoardListeners]) fn() }
    function subscribeSolveBoard(fn) {
      solveBoardListeners.push(fn)
      return () => { solveBoardListeners.splice(solveBoardListeners.indexOf(fn), 1) }
    }

    function defaultSolveEntry(mode) {
      return {
        mode: mode === 'deep' ? 'deep' : 'quick',
        name: '', url: '', cat: '', target: '', attaches: [], body: '', confirmedFlag: '',
        runId: '', route: '', phase: '', callCount: null, lastProgressSeq: null,
        stopReason: '', checkpointStatus: '', candidateRule: null, candidateRuleError: '',
        startedAt: 0, running: true, flags: [], status: 'running',
        ledgerStatus: 'unrecorded', learningStage: 'not-started', learningActive: false, learningError: '', writeupInjected: false,
      }
    }

    /** upsert 合并写入并广播（合并保留既有字段，绝不整条覆盖）。 */
    function upsertSolveEntry(sid, patch) {
      // 用户已删除该 sid（墓碑）：跳过写入——但用户显式发起新挑战
      // （patch 带 status:'starting'）时从墓碑移除——重新开始。
      const tomb = readTombstones()
      if (tomb.has(sid)) {
        if (!(patch && patch.status === 'starting')) return
        tomb.delete(sid); writeTombstones(tomb)
      }
      const all = readSolveBoard()
      const base = Object.assign(
        {},
        defaultSolveEntry((patch && patch.mode) || (all[sid] && all[sid].mode) || 'quick'),
        all[sid] || {},
        patch || {},
      )
      if (!Array.isArray(base.flags)) base.flags = []
      all[sid] = base
      writeSolveBoard(all)
      notifySolveBoardChanged()
      return base
    }

    /** 把权威快照并入状态板：running 取当前值，flag 按原值去重，计数直接
     *  采用 Host 的累计值。相同快照重复到达必须完全幂等。 */
    function applySolveBoardSnapshot(snapSessions) {
      if (!snapSessions || typeof snapSessions !== 'object') return
      const all = readSolveBoard()
      let touched = false
      for (const sid of Object.keys(snapSessions)) {
        const ss = snapSessions[sid]
        if (!ss || typeof ss !== 'object') continue
        // 已删除的 sid（墓碑）：轮询不复活（物理删除后 applySolveBoardSnapshot
        // 新建条目前检查墓碑，命中则跳过）。
        if (readTombstones().has(sid)) continue
        // 权威快照自愈：localStorage 缺该 sid（重启/缓存丢失）时用默认条目新建。
        // 但只对有解题 run 的会话建条目（mode 非空）——无解题 run 的活跃会话
        // 是普通聊天会话，不进「正在解题」板（2026-12-22 幽灵「未命名挑战」根因）。
        let cur = all[sid]
        if (!cur) {
          if (!ss.mode) continue
          cur = defaultSolveEntry('quick'); cur.startedAt = Date.now(); touched = true
        }
        all[sid] = cur
        if (typeof ss.running === 'boolean' && !!cur.running !== ss.running) {
          cur.running = ss.running
          touched = true
        }
        // 增量运行字段只消费 Host 实际提供的值；旧 Host 缺少字段时保留旧记录，
        // 不用客户端猜测覆盖权威状态。
        for (const key of ['runId', 'route', 'phase', 'stopReason', 'checkpointStatus', 'candidateRuleError']) {
          if (typeof ss[key] !== 'string') continue
          const value = ss[key].slice(0, 500)
          if (cur[key] !== value) { cur[key] = value; touched = true }
        }
        // 引擎快照返回 label（题名），客户端条目用 name——始终同步（引擎为权威源）。
        if (typeof ss.label === 'string' && ss.label && cur.name !== ss.label.slice(0, 120)) {
          cur.name = ss.label.slice(0, 120); touched = true
        }
        for (const key of ['callCount', 'lastProgressSeq', 'startedAt']) {
          if (!Number.isSafeInteger(ss[key]) || ss[key] < 0) continue
          if (key === 'startedAt' && ss[key] === 0) continue // 引擎未设 startedAt，不覆盖真实时间戳
          if (cur[key] !== ss[key]) { cur[key] = ss[key]; touched = true }
        }
        if (Object.prototype.hasOwnProperty.call(ss, 'candidateRule')) {
          const nextRule = ss.candidateRule && typeof ss.candidateRule === 'object' ? ss.candidateRule : null
          if (JSON.stringify(cur.candidateRule || null) !== JSON.stringify(nextRule)) {
            cur.candidateRule = nextRule
            touched = true
          }
        }
        if (Array.isArray(ss.flags) && ss.flags.length > 0) {
          const flags = Array.isArray(cur.flags) ? cur.flags : (cur.flags = [])
          ss.flags.forEach((raw, index) => {
            const f = String(raw || '').trim()
            if (!f) return
            const remoteCount = Array.isArray(ss.flagsCount) ? Number(ss.flagsCount[index]) : 0
            const n = Number.isFinite(remoteCount) && remoteCount > 0 ? Math.min(99, remoteCount) : 1
            const i = flags.findIndex((x) => x && x.f === f)
            if (i < 0) { flags.push({ f, n }); touched = true }
            else if ((flags[i].n || 1) !== n) { flags[i].n = n; touched = true }
          })
        }
      }
      if (!touched) return
      writeSolveBoard(all)
      notifySolveBoardChanged()
    }

    /** 历史记录删除（板清理）：物理删除条目 + 加入墓碑（防轮询自愈复活）。 */
    function removeSolveEntry(sid) {
      if (!sid) return false
      const all = readSolveBoard()
      // 条目可能在板上（正常删除），也可能已被 apply 轮询删了（ghost/死会话
      // 清理）——两种情况都要加墓碑，否则 apply 自愈会给有解题 run 的 sid
      // 重建条目 → 两张卡（2026-12-22 实锤根因）。
      if (Object.prototype.hasOwnProperty.call(all, sid)) {
        delete all[sid]
        writeSolveBoard(all)
      }
      const tomb = readTombstones()
      tomb.add(sid)
      writeTombstones(tomb)
      notifySolveBoardChanged()
      return true
    }

    function solveLabel(t, mode) { return mode === 'quick' ? t('modeQuick') : t('modeDeep') }
    function solveEntryTitle(entry) {
      const e = entry && typeof entry === 'object' ? entry : {}
      return String(e.name || e.url || String(e.body || '').slice(0, 80) || e.cat || '未命名挑战').trim()
    }

    function pad2(v) { return String(v).padStart(2, '0') }
    function fmtClock(ts) {
      const d = new Date(Number(ts) || 0)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    }

    /** 解投影 Snap 的两种包装形态（与 asSnap 同款防御解包）。 */
    function asSolveSnap(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const cand = raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)
        ? raw
        : raw.value && raw.value.sessions && typeof raw.value.sessions === 'object' && !Array.isArray(raw.value.sessions)
          ? raw.value
          : null
      if (!cand) return null
      return { sessions: cand.sessions || {} }
    }

    /** 远端结果解包：{ok, value:{result:{kind,text}}}。
     *  2026-11-19 用户令「删光吞错降级」：传输失败（out.ok===false）时把
     *  out.error（code+message）完整取出——此前返回空串，一切失败都成了
     *  面板上的「无事发生」。 */
    function remoteOutcome(out) {
      const value = out && out.ok === true && out.value && typeof out.value === 'object' ? out.value : null
      const result = value && value.result && typeof value.result === 'object' ? value.result : null
      if (result) {
        return { ok: result.kind === 'success', text: isNonEmptyString(result.text) ? result.text : '' }
      }
      if (out && out.ok === false) {
        const err = out.error
        const code = err && isNonEmptyString(err.code) ? err.code : 'transport-error'
        const message = err && isNonEmptyString(err.message) ? err.message : (isNonEmptyString(out.message) ? out.message : '远端命令执行失败（无详情）')
        return { ok: false, text: `[${code}] ${message}` }
      }
      return { ok: false, text: '命令结果结构异常（无 result 字段）' }
    }

    /* ============================================================
     * HTTP 数据网关（2026-11-20）：面板↔Host 的数据与动作全走
     * fetch('/ctfpilot/data/<cmd>')——官方 webServer 命名路由，经
     * connection 认证（与 /api 同款 owner cookie，同源自动携带）。
     * 官方命令通道（remoteCommands.execute）每执行一次必写
     * command/run + command/done 两个 log-only 事件，24KB 看板 JSON 会
     * 永久落进会话日志并折成对话卡片（用户令：对话里只允许解题上下文）。
     * 返回值刻意保持与 remoteCommands.execute 相同的信封形状
     * {ok, value:{result:{kind,text}}} / {ok:false, error:{code,message}}，
     * 下游 remoteOutcome / resultTextOf / 手工解包零改动。
     * GET 走 ?args=（URL 编码）；POST 走请求体（题面正文/含反斜杠路径
     * 零转码）。会话作用域命令（solve-start/writeup/record-win）带 ?sid=，
     * Host 侧经 ctx.agents 解析 agent——与命令通道同源语义。
     *
     * 【默认 POST（0.4.6 事故修复）】本函数默认 method 曾是 GET，而 Host 网关
     * 只对 GATEWAY_GET 白名单（纯读命令）放行 GET——ctf-rsi / ctf-research
     * 因同命令名下有写子动作而整体不在白名单，系统演进两卡全部 405 变成
     * 「self-evolution call failed」。机制修复：默认改 POST（对任何命令合法），
     * 纯读调用点显式传 GET 保留可缓存语义；漏传 method 的新调用点不再可能撞 405。
     * 回归门：verify-client 桩镜像 Host 白名单，非白名单 GET 直接 405。
     * ============================================================ */
    async function panelDataFetch(command, opts) {
      const o = opts || {}
      const line = String(command || '').trim()
      const sp = line.indexOf(' ')
      const head = (sp < 0 ? line : line.slice(0, sp)).replace(/^\//, '')
      const args = sp < 0 ? '' : line.slice(sp + 1).trim()
      if (!head) throw new Error('数据网关：空命令')
      const method = o.method === 'GET' ? 'GET' : 'POST'
      const qs = []
      if (isNonEmptyString(o.sid)) qs.push('sid=' + encodeURIComponent(String(o.sid)))
      if (method === 'GET' && args) qs.push('args=' + encodeURIComponent(args))
      const url = '/ctfpilot/data/' + encodeURIComponent(head) + (qs.length ? '?' + qs.join('&') : '')
      let res = null
      try {
        res = await fetch(url, method === 'POST' ? { method, body: args } : { method })
      } catch (e) {
        // 网络层失败（Host 不可达/路由未挂）：显式带修复指引，绝不静默。
        throw new Error('数据网关不可达（fetch 失败）：' + String((e && e.message) || e) +
          '——若刚更新插件，请完全退出 DSH（任务管理器确认进程清零）后重启，使 Host 挂载 /ctfpilot/data 路由。')
      }
      let payload = null
      try { payload = await res.json() } catch (_e) { payload = null }
      if (!res.ok) {
        return {
          ok: false,
          error: {
            code: 'gateway-' + String(res.status),
            message: (payload && isNonEmptyString(payload.text) ? String(payload.text) : '') ||
              (res.status === 404
                ? 'Host 未挂 /ctfpilot/data 路由（旧版 Host 未加载新插件）——请完全退出 DSH（确认进程清零）后重启。'
                : `HTTP ${String(res.status)}`),
          },
        }
      }
      if (!payload || typeof payload !== 'object' || typeof payload.kind !== 'string') {
        return { ok: false, error: { code: 'gateway-bad-json', message: '网关返回非 CommandResult JSON' } }
      }
      return { ok: true, value: { result: payload } }
    }

    function toolsKindLabel(t, kind) {
      return kind === 'pip' ? t('kindPip') : kind === 'mcp' ? t('kindMcp') : t('kindMirror')
    }

    /** 工具详情消毒：去 ANSI/控制符、折成单行、截断 120（治 UI-3 乱码观感）。 */
    function sanitizeToolDetail(raw) {
      const s = String(raw == null ? '' : raw)
        .replace(/\u001b\[[0-9;]*m/g, '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      const oneLine = s.replace(/\r?\n/g, ' ⏎ ').trim()
      return oneLine.length > 120 ? `${oneLine.slice(0, 117)}…` : oneLine
    }

    async function openTargetSession(sid) {
      // 聚焦新会话优先走 sessions.open（官方选择当前会话的标准方法，同步 select）；
      // uiWorkspace.openSession 作兜底。2026-11-19 删光吞错：两路都失败时
      // console.error 显形（此前静默——新会话建好却没跳转，用户看到「无事发生」）。
      // 2026-12-22：两路都失败 = 会话已关闭 → 自动清理死条目（加墓碑防轮询复活），
      // 卡片消失即反馈，不依赖 live 标记轮询清理。
      const ss = sessionsHolder
      if (ss && typeof ss.open === 'function') {
        try { ss.open(sid); 
          try { void panelDataFetch('/ctf2-log --openTarget sid=' + sid + ' method=sessions.open OK', { method: 'POST' }) } catch (_c) { /* */ }
          return 
        } catch (e1) {
          try { void panelDataFetch('/ctf2-log --openTarget sid=' + sid + ' method=sessions.open FAIL: ' + String(e1).slice(0,80), { method: 'POST' }) } catch (_c) { /* */ }
        }
      }
      const ws = uiWorkspaceHolder
      if (ws && typeof ws.openSession === 'function') {
        try { await ws.openSession(sid); 
          try { void panelDataFetch('/ctf2-log --openTarget sid=' + sid + ' method=uiWorkspace.openSession OK', { method: 'POST' }) } catch (_c) { /* */ }
          return // 成功即返回——不落 removeSolveEntry（2026-12-23 实锤：跳转成功后
          // 无 return 落到了 removeSolveEntry，把刚跳转的卡片删了）
        } catch (e2) {
          try { void panelDataFetch('/ctf2-log --openTarget sid=' + sid + ' method=uiWorkspace.openSession FAIL: ' + String(e2).slice(0,80), { method: 'POST' }) } catch (_c2) { /* */ }
        }
      }
      // 两路都失败：会话已关闭，清理死条目（removeSolveEntry 加墓碑防复活）。
      try { removeSolveEntry(sid) } catch (_e) { /* removeSolveEntry 不可用 */ }
    }

    async function renameCreatedSession(sid, title) {
      const name = String(title || '').trim()
      if (!sid || !name) return { ok: true, error: '' }
      try {
        const svc = sessionsHolder
        const renameWith = async (session) => {
          if (!session || typeof session.rename !== 'function') {
            return { ok: false, error: '当前 sessions 服务未提供 retained session.rename' }
          }
          const result = await session.rename(name)
          if (result && result.ok === false) {
            const err = result.error
            return { ok: false, error: String((err && err.message) || err || 'rename rejected').slice(0, 180) }
          }
          return { ok: true, error: '' }
        }
        // DSH 0.3: create() 只保证 Host 目录项，binding() 只对 retained
        // generation 保证可用。using() 在引用存活期内命名并自动 release；
        // connection:false 避免仅为改标题而打开历史/事件连接。
        if (svc && typeof svc.using === 'function') {
          return await svc.using(sid, { source: 'controllerOperation', connection: false }, async (reference) => {
            return renameWith(reference && reference.binding && reference.binding.session)
          })
        }
        // 旧版无 using 时保留原 binding 兼容路径。
        const binding = svc && typeof svc.binding === 'function' ? svc.binding(sid) : null
        return await renameWith(binding && binding.session)
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err).slice(0, 180) }
      }
    }

    async function pickAttachmentDir() {
      const ws = uiWorkspaceHolder
      if (ws && typeof ws.pickDirectory === 'function') {
        try { const picked = await ws.pickDirectory(); return picked || '' } catch (_e) { return '' }
      }
      return ''
    }

    function mergeAttachUnique(prev, incoming) {
      // Set 去重：原 indexOf 在附件列表上是 O(n²)（粘贴整段路径时可能几十项）。
      const seen = new Set()
      const out = []
      for (const p of [...(prev || []), ...(incoming || [])]) {
        const v = String(p == null ? '' : p).trim()
        if (v && !seen.has(v)) { seen.add(v); out.push(v) }
      }
      return out
    }

    function solveRouteForInput(url, attaches) {
      const hasTarget = String(url || '').trim().length > 0
      const hasAttachments = (Array.isArray(attaches) ? attaches : []).some((a) => isNonEmptyString(a))
      if (hasTarget && hasAttachments) return 'hybrid'
      if (hasTarget) return 'remote'
      if (hasAttachments) return 'local'
      return 'unresolved'
    }

    function appendFlagRuleArgs(parts, rule) {
      const prefix = String((rule && rule.prefix) || '').trim()
      if (!prefix) return
      parts.push('--flag-prefix', shellArg(prefix))
      const body = String(rule.body || 'any').trim()
      const wrap = String(rule.wrap || 'brace').trim()
      if (body && body !== 'any') parts.push('--flag-body', shellArg(body))
      if (wrap && wrap !== 'brace') parts.push('--flag-wrap', shellArg(wrap))
      let length = String(rule.length || '').trim()
      if (!length && Number.isSafeInteger(rule.min) && Number.isSafeInteger(rule.max)) {
        const defaultMin = body === 'uuid' ? 36 : 3
        const defaultMax = body === 'uuid' ? 36 : 256
        if (rule.min !== defaultMin || rule.max !== defaultMax) length = rule.min === rule.max ? String(rule.min) : `${rule.min}-${rule.max}`
      }
      if (length) parts.push('--flag-length', shellArg(length))
    }

    function validateFlagFormatInput(rule) {
      const prefix = String((rule && rule.prefix) || '').trim()
      const body = String((rule && rule.body) || 'any')
      const wrap = String((rule && rule.wrap) || 'brace')
      const length = String((rule && rule.length) || '').trim()
      if (!prefix && !length && body === 'any' && wrap === 'brace') return ''
      if (!prefix) return 'formFlagPrefixRequired'
      if (prefix.length > 64 || /[\s{}\[\]<>()]/.test(prefix)) return 'formFlagPrefixInvalid'
      if (wrap === 'none' && body === 'any') return 'formFlagNoneAny'
      if (length) {
        const match = /^(\d+)(?:-(\d+))?$/.exec(length)
        if (!match) return 'formFlagLengthInvalid'
        const min = Number(match[1]); const max = Number(match[2] || match[1])
        if (min < 1 || max > 256 || min > max) return 'formFlagLengthInvalid'
        if (body === 'uuid' && (min !== 36 || max !== 36)) return 'formFlagUuidLength'
      }
      return ''
    }

    function buildStartCommand(mode, cat, attaches, body, target, name, url, flagRule) {
      const parts = ['/ctf-solve-start', mode === 'deep' ? 'deep' : 'quick']
      const n = String(name || '').trim()
      if (n) parts.push('--name', shellArg(n))
      // 网址与授权靶机是同义字段。新表单只发 --url，Host 同步补齐 target；
      // 仅旧记录确实保存了两个不同值时才保留 --target，避免改写历史。
      const u = String(url || target || '').trim()
      const tg = String(target || url || '').trim()
      if (u) parts.push('--url', shellArg(u))
      if (tg && tg !== u) parts.push('--target', shellArg(tg))
      const c = String(cat || '').trim()
      if (c) parts.push('--category', shellArg(c))
      appendFlagRuleArgs(parts, flagRule)
      for (const a of attaches) if (isNonEmptyString(a)) parts.push('--attach', shellArg(a))
      const b = String(body || '').trim()
      // 正文永远带引号：单词正文也不被 Host 的位置模式词（quick/deep）误吞。
      if (b) parts.push(shellQuote(b))
      return parts.join(' ')
    }

    /** 「未解出 → 同会话续攻」命令（2026-11-25 用户方案）：字段拼装同
     *  buildStartCommand，但命令头是 /ctf-continue——Host 不切预设、不 fork，
     *  直接对原会话 followup 开新回合（上下文与进度全保留）。 */
    function buildContinueCommand(cat, attaches, body, target, name, url, flagRule) {
      const parts = ['/ctf-continue']
      const n = String(name || '').trim()
      if (n) parts.push('--name', shellArg(n))
      const u = String(url || target || '').trim()
      const tg = String(target || url || '').trim()
      if (u) parts.push('--url', shellArg(u))
      if (tg && tg !== u) parts.push('--target', shellArg(tg))
      const c = String(cat || '').trim()
      if (c) parts.push('--category', shellArg(c))
      appendFlagRuleArgs(parts, flagRule)
      for (const a of (attaches || [])) if (isNonEmptyString(a)) parts.push('--attach', shellArg(a))
      const b = String(body || '').trim()
      // 正文永远带引号：单词正文也不被 Host 的位置模式词（quick/deep）误吞。
      if (b) parts.push(shellQuote(b))
      return parts.join(' ')
    }

    /** 续攻前修复“工作区记录仍在、实体目录已丢失”的偏斜。
     * DSH 会在 open/followup 唤醒会话时校验 working-directory；必须先恢复目录，
     * 再 openTargetSession，否则用户只会看到宿主抛出的 cwd unavailable。 */
    async function restoreContinueWorkspace(t) {
      const svc = workspacesHolder
      let items = []
      try {
        const snap = svc && svc.list && typeof svc.list.getSnapshot === 'function'
          ? svc.list.getSnapshot() : null
        items = snap && Array.isArray(snap.items) ? snap.items : []
      } catch { return '' } // 旧 Host 无列表服务时保留原续攻兼容路径。
      const worker = items.find((it) => it && isNonEmptyString(it.path) &&
        (/[\\/]CTF-worker$/i.test(String(it.path).trim()) ||
         /^CTF-worker$/i.test(String(it.title || '').trim())))
      const dir = worker ? String(worker.path || '').trim() : ''
      if (!dir) return ''
      let out
      try {
        out = await panelDataFetch(`/ctf-ensure-workspace --dir ${shellArg(dir)}`, { method: 'POST' })
      } catch (err) {
        throw new Error(t('unsolvedWorkspaceRestoreFail', { dir, err: String((err && err.message) || err) }))
      }
      const oc = remoteOutcome(out)
      if (!oc.ok) {
        throw new Error(t('unsolvedWorkspaceRestoreFail', { dir, err: String(oc.text || '') }))
      }
      return dir
    }

    /* ============================================================
     * UI-1 + UI-2 卡片：composer.dock 内的解题表单与该会话的实时
     * 状态卡；「正在解题」标签复用同一张卡片实现。
     * 双按钮均先展开内联确认面板再执行（避免误点）。
     * ============================================================ */

    async function copyTextValue(value) {
      const text = String(value || '')
      if (!text) return false
      if (typeof navigator !== 'undefined' && navigator.clipboard &&
          typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
        return true
      }
      if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
        area.remove()
        return Boolean(ok)
      }
      return false
    }

    /** 候选的唯一动作是复制并交给用户去平台验证；这里绝不伪造验证状态。 */
    function CandidateFlagList(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      const [copied, setCopied] = useState('')
      const [copyFailed, setCopyFailed] = useState(false)
      const values = (Array.isArray(props.flags) ? props.flags : [])
        .map((x) => x && isNonEmptyString(x.f) ? String(x.f) : '')
        .filter(Boolean)
      return h('div', { className: 'ctfp-candidates' }, [
        h('div', { className: 'ctfp-candidates__head' }, [
          h('span', { className: 'ctfp-candidates__title' }, t('solvingFlagsTitle')),
          h('span', { className: 'ctfp-candidates__hint' }, t('solvingFlagsHint')),
        ]),
        values.length === 0
          ? h('span', { className: 'ctfp-candidates__empty' }, t('solvingNoFlags'))
          : h('div', { className: 'ctfp-candidate-list', 'aria-live': 'polite' },
              values.slice().reverse().map((flag) => h('div', { key: `candidate-${flag}`, className: 'ctfp-candidate' }, [
                h('code', { className: 'ctfp-candidate__value', title: flag }, flag),
                h('button', {
                  className: 'ctfp-btn ctfp-toolbtn ctfp-candidate__copy',
                  type: 'button',
                  'data-flag': flag,
                  onClick: (e) => {
                    e.stopPropagation()
                    void copyTextValue(flag).then((ok) => {
                      if (!ok) { setCopyFailed(true); return }
                      setCopyFailed(false)
                      setCopied(flag)
                    }).catch(() => { setCopyFailed(true) })
                  },
                }, copied === flag ? t('flagCopied') : t('flagCopy')),
              ]))),
        copyFailed ? h('span', { className: 'ctfp-candidates__error', role: 'alert' }, t('flagCopyFail')) : null,
      ])
    }

    /** 单会话状态卡：flags 只增不减；双按钮流转规则同用户口径。 */
    function SolveCardInner(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      const entry = props.entry || null
      const sid = isNonEmptyString(props.sid) ? props.sid : currentSessionId
      const onJump = typeof props.onJump === 'function' ? props.onJump : null
      const onDelete = typeof props.onDelete === 'function' ? props.onDelete : null
      const [confirming, setConfirming] = useState('') // '' | 'solved' | 'unsolved'
      const [feedback, setFeedback] = useState('')
      const [feedbackKind, setFeedbackKind] = useState('') // '' | 'ok' | 'bad'
      const [busy, setBusy] = useState(false)
      // 反双击守卫：state 更新是异步的，窗口内第二次点击会读到旧 busy=false；
      // ref 同步生效，保证一次操作只发一条命令。
      const busyRef = useRef(false)
      const [solvedFlag, setSolvedFlag] = useState('')
      const learningName = entry ? solveEntryTitle(entry).slice(0, 120) : ''
      const learningActive = Boolean(entry && entry.learningActive === true)
      const learningFlag = entry && isNonEmptyString(entry.confirmedFlag) ? entry.confirmedFlag : ''

      // 按钮只负责确认+记账+排队；这里用 Host 的只读聚合证明跟踪后续复盘。
      // 轮询有 120 秒上限、单请求防重入，ready 后立即停止并作废知识看板缓存。
      useEffect(() => {
        if (!sid || !learningName || !learningActive) return
        let stopped = false
        let inFlight = false
        let timer = null
        const deadline = Date.now() + 120000
        async function pollLearning() {
          if (stopped || inFlight) return
          inFlight = true
          try {
            const statusCommand = '/ctf-learning-status --name ' + shellArg(learningName) +
              (learningFlag ? ' --flag ' + shellArg(learningFlag) : '')
            // POST keeps the accepted value out of URL/history; the engine never returns it.
            const out = await panelDataFetch(statusCommand, { method: 'POST' })
            const oc = remoteOutcome(out)
            if (!oc.ok) throw new Error(String(oc.text || 'learning-status failed'))
            const blob = JSON.parse(String(oc.text || ''))
            if (blob.schema_version !== 1 || blob.name !== learningName || typeof blob.next_action !== 'string') {
              throw new Error('learning-status schema/name mismatch')
            }
            if (stopped) return
            const ready = blob.next_action === 'ready'
            const expired = !ready && Date.now() >= deadline
            const patch = {
              learningStage: String(blob.next_action),
              learningActive: !ready && !expired,
              learningError: expired ? t('learningTimeout') : '',
            }
            if (blob.checks && blob.checks.ledger === true) {
              patch.ledgerStatus = 'recorded'
              invalidateDashboard()
            }
            upsertSolveEntry(sid, patch)
            if (ready) {
              invalidateDashboard()
              stopped = true
              if (timer !== null) clearInterval(timer)
            }
          } catch (err) {
            if (stopped) return
            upsertSolveEntry(sid, {
              learningError: Date.now() < deadline
                ? String((err && err.message) || err).slice(0, 300)
                : t('learningTimeout'),
              learningActive: Date.now() < deadline,
            })
          } finally { inFlight = false }
        }
        void pollLearning()
        timer = setInterval(() => { void pollLearning() }, 3000)
        return () => { stopped = true; if (timer !== null) clearInterval(timer) }
      }, [sid, learningName, learningActive, learningFlag])

      async function recordConfirmedWin(name, acceptedFlag) {
        if (entry.ledgerStatus === 'recorded' || entry.phase === 'platform_accepted') {
          upsertSolveEntry(sid, { ledgerStatus: 'recorded' })
          return ''
        }
        try {
          const command = buildRecordWinCmd(name, entry.cat || 'misc', acceptedFlag) +
            ' --mode ' + shellArg(entry.mode || 'manual')
          const out = await panelDataFetch(command, { method: 'POST', sid })
          const oc = remoteOutcome(out)
          const text = String(oc.text || '')
          if (oc.ok) {
            upsertSolveEntry(sid, { ledgerStatus: 'recorded' })
            invalidateDashboard()
            return ''
          }
          // Only explicit queue-success messages prove durable staging. A queue
          // write failure also contains "待补队列" and must never become pending.
          if (/已写入待补队列|与队列中已有条目一致/.test(text)) {
            upsertSolveEntry(sid, { ledgerStatus: 'pending' })
            return t('ledgerPending')
          }
          upsertSolveEntry(sid, { ledgerStatus: 'failed' })
          return text || t('ledgerFailed')
        } catch (err) {
          const text = String((err && err.message) || err || t('ledgerFailed'))
          upsertSolveEntry(sid, { ledgerStatus: 'failed' })
          return text
        }
      }

       async function actSolved() {
         const correctFlag = String(solvedFlag || '').trim()
         if (!correctFlag) {
           setFeedback(t('solvedNeedFlag'))
           setFeedbackKind('bad')
           return
         }
         if (!sid || busyRef.current) return
         busyRef.current = true
         setBusy(true)
         try {
           const name = solveEntryTitle(entry).slice(0, 120)
           const alreadyInjected = entry.writeupInjected === true
           // Do NOT mark solved until recordConfirmedWin succeeds — premature
           // status='solved' permanently disables the button (line 6816) on failure.
           const writeupTask = (async () => {
             if (alreadyInjected) return ''
             try {
               const out = await panelDataFetch(
                 '/ctf-writeup' + (name ? ' --name ' + shellArg(name) : '') + ' --flag ' + shellArg(correctFlag),
                 { method: 'POST', sid })
               const oc = remoteOutcome(out)
               if (!oc.ok) return String(oc.text || '')
               return ''
             } catch (err) {
               return String((err && err.message) || err || '')
             }
           })()
           const ledgerTask = recordConfirmedWin(name, correctFlag)
           const [writeupWarn, ledgerWarn] = await Promise.all([writeupTask, ledgerTask])
           if (ledgerWarn) {
             // Ledger write failed — keep entry retryable, show error.
             upsertSolveEntry(sid, {
               confirmedFlag: correctFlag,
               learningError: writeupWarn || '',
             })
             setFeedback(`${t('solvedMarked')} ${t('solvingLedger', { value: ledgerWarn })}` +
               (writeupWarn ? `（writeup 归档未注入：${writeupWarn}）` : ''))
             setFeedbackKind('bad')
             return
           }
           // Ledger recorded — now mark solved.
           upsertSolveEntry(sid, {
             status: 'solved', running: false, confirmedFlag: correctFlag,
             learningStage: alreadyInjected ? entry.learningStage : 'writeup-pending',
             learningActive: alreadyInjected ? entry.learningActive : false,
             learningError: writeupWarn,
             ledgerStatus: 'recorded',
           })
           invalidateDashboard()
           const feedbackText = `${t('solvedMarked')} ${t('solvingLedger', { value: t('ledgerRecorded') })}` +
             (writeupWarn ? `（writeup 归档未注入：${writeupWarn}）` : '')
           setFeedback(feedbackText)
           setFeedbackKind(writeupWarn ? 'bad' : 'ok')
         } finally {
           busyRef.current = false
           setBusy(false)
           setConfirming('')
         }
       }

      async function actUnsolved() {
        if (!sid || busyRef.current) return
        busyRef.current = true
        setBusy(true)
        try {
          if (entry.running) throw new Error(t('unsolvedWhileRunning'))
          // 2026-11-25 用户方案定稿：fork 出的新会话不能切换 agent 预设
          // （回合历史被继承 → 预设锁定），也无法正确接续原对话；放弃 fork
          // 迁移，改为在同一会话开新回合继续解题——上下文与进度全保留。
          // 注入必须 await + 检查结果：旧实现 `void panelDataFetch(...)`
          // 发射后不管，网关瞬断/agent 未注册时失败被吞成「点了没反应」。
          const merged = upsertSolveEntry(sid, { status: 'unsolved', running: false })
          const cmd = buildContinueCommand(merged.cat, merged.attaches, merged.body, merged.target, merged.name, merged.url, merged.candidateRule)
          // 工作区记录可能仍在，但实体目录已被外部移除。先幂等 mkdir，再聚焦会话；
          // 否则 open/followup 会在 DSH 内部报 working-directory unavailable。
          await restoreContinueWorkspace(t)
          // 先确保该会话在 Host 活动表中：从看板点击「已关闭会话」的卡片续攻时，
          // agent 可能尚未注册（POST 会撞「无活动会话 agent」）。sessions.open
          // 聚焦并触发会话加载；打不开也继续走注入 + 重试兜底。
          try { await openTargetSession(sid) } catch (_e) { /* 打不开也先尝试注入 */ }
          let lastText = ''
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const out = await panelDataFetch(cmd, { method: 'POST', sid })
              const oc = remoteOutcome(out)
              if (oc.ok) {
                upsertSolveEntry(sid, { status: 'unsolved', running: true })
                setFeedback(t('unsolvedContinueQueued'))
                setFeedbackKind('ok')
                return
              }
              lastText = String(oc.text || '')
              // 会话刚重建/agent 尚未注册的竞态：等 1.5s 重试一次。
              if (attempt === 0 && /无活动会话 agent|agent 不存在/.test(lastText)) {
                await new Promise((r) => setTimeout(r, 1500))
                continue
              }
              break
            } catch (_err) {
              lastText = String((_err && _err.message) || _err || '')
              if (attempt === 0) { await new Promise((r) => setTimeout(r, 1500)); continue }
              break
            }
          }
          setFeedback(`✗ 继续解题注入失败：${lastText || t('submitFailed')}`)
          setFeedbackKind('bad')
        } catch (_err) {
          setFeedback(_err && _err.message ? _err.message : t('submitFailed'))
          setFeedbackKind('bad')
        } finally {
          busyRef.current = false
          setBusy(false)
          // 动作落地即收起确认面板：避免「成功后又点一次确认」重复入队续攻。
          setConfirming('')
        }
      }

      if (!entry) return null
      const modeLbl = solveLabel(t, entry.mode)
      const titlePreview = solveEntryTitle(entry)
      const flagsView = Array.isArray(entry.flags) ? entry.flags : []
      const telemetry = []
      // 交付精简（2026-12-22）：route/phase/callCount/progressSeq/checkpoint/
      // candidateRule 等引擎诊断字段是「注解类小字」，按用户偏好只留记账状态
      // （ledger/learning）与停止原因；诊断信号在「引擎观察」标签里看。
      const stopReason = isNonEmptyString(entry.stopReason) ? String(entry.stopReason) : ''
      const ledgerNames = {
        unrecorded: t('ledgerUnrecorded'), recorded: t('ledgerRecorded'),
        pending: t('ledgerPending'), failed: t('ledgerFailed'),
      }
      const learningNames = {
        'not-started': t('learningNotStarted'),
        'writeup-pending': t('learningWriteupPending'),
        'learn-pending': t('learningLearnPending'),
        'rebuild-pending': t('learningRebuildPending'),
        'outside-source': t('learningOutsideSource'),
        'record-pending': t('learningRecordPending'),
        ready: t('learningReady'),
      }
      if (isNonEmptyString(entry.ledgerStatus) && entry.ledgerStatus !== 'unrecorded') {
        telemetry.push(t('solvingLedger', { value: ledgerNames[entry.ledgerStatus] || entry.ledgerStatus }))
      }
      if (isNonEmptyString(entry.learningStage) && entry.learningStage !== 'not-started') {
        telemetry.push(t('solvingLearning', { value: learningNames[entry.learningStage] || entry.learningStage }))
      }
      if (isNonEmptyString(entry.learningError)) telemetry.push(t('solvingLearningError', { reason: entry.learningError }))
      let solvedFlagEditor = null
      if (confirming === 'solved') {
        if (flagsView.length > 1) {
          solvedFlagEditor = h('label', { className: 'ctfp-solved-flag' }, [
            h('span', null, t('confirmedFlagLabel')),
            h('select', {
              className: 'ctfp-filter-sel',
              value: solvedFlag,
              onChange: (e) => { setSolvedFlag(String(e.target.value || '')) },
              onClick: (e) => { e.stopPropagation() },
            }, [
              h('option', { value: '' }, t('confirmedFlagPick')),
              ...flagsView.map((fv) => h('option', { key: `correct-${fv.f}`, value: fv.f }, fv.f)),
            ]),
          ])
        } else if (flagsView.length === 1) {
          solvedFlagEditor = h('div', { className: 'ctfp-solved-flag' }, [
            h('span', null, t('confirmedFlagLabel')),
            h('code', { className: 'ctfp-candidate__value' }, flagsView[0].f),
          ])
        } else {
          solvedFlagEditor = h('label', { className: 'ctfp-solved-flag' }, [
            h('span', null, t('confirmedFlagLabel')),
            h('input', {
              className: 'ctfp-search',
              value: solvedFlag,
              placeholder: t('confirmedFlagManual'),
              onChange: (e) => { setSolvedFlag(String(e.target.value || '')) },
              onClick: (e) => { e.stopPropagation() },
            }),
          ])
        }
      }

      return h(
        'div',
        {
          className: 'ctfp-scard' + (entry.status === 'solved' ? ' ctfp-scard--done' : ''),
          ...(onJump ? {
            // 整卡可点（不用 role='button'——内含 button 元素，嵌套非法，
            // 浏览器可能不触发内层按钮点击，2026-12-23 实锤 × 删不掉）。
            tabIndex: 0,
            onClick: () => { void onJump(sid) },
            onKeyDown: (e) => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void onJump(sid) }
            },
          } : {}),
        },
        h(
          'div',
          { className: 'ctfp-scard__top' },
          h('span', { className: 'ctfp-badge' }, modeLbl),
          // 点归点、字归字：.ctfp-dot 是 8px 圆点容器，文字必须作兄弟元素
          // 塞进圆点会溢出压排（2026-11-25 用户实锤「运行中/本轮已结束
          // 乱排」的根因；正确范式同工具管理行 ctfp-toolstate）。
          h('span', { className: 'ctfp-runstate' },
            entry.status === 'starting'
              ? h(React.Fragment, null,
                  h('span', { className: 'ctfp-spinner' }),
                  h('span', { className: 'ctfp-scard__step' }, t('solvingStartingStep')),
                )
              : h(React.Fragment, null,
                  h('span', { className: 'ctfp-dot ' + (entry.running ? 'ctfp-dot--run' : 'ctfp-dot--off') }),
                  h('span', null, entry.running ? t('solvingRunning') : t('solvingIdle'))),
          ),
          entry.status === 'solved' ? h('span', { className: 'ctfp-badge ctfp-badge--ok' }, t('solved')) : null,
          entry.status === 'unsolved' ? h('span', { className: 'ctfp-badge ctfp-badge--off' }, t('btnUnsolved')) : null,
          entry.status === 'failed' ? h('span', { className: 'ctfp-badge ctfp-badge--off' }, t('startFailedBadge')) : null,
          h('span', { style: { marginLeft: 'auto', fontSize: '11.5px', opacity: '.75' } }, fmtClock(entry.startedAt)),
          onDelete !== null ? h('button', {
            type: 'button',
            className: 'ctfp-btn ctfp-toolbtn ctfp-scard__del',
            'aria-label': t('solvingDelHint'),
            title: t('solvingDelHint'),
            onClick: (e) => { e.stopPropagation(); onDelete() },
          }, '✕') : null,
        ),
        titlePreview ? h('div', { className: 'ctfp-scard__meta' }, titlePreview) : null,
        (telemetry.length > 0 || stopReason)
          ? h('div', { className: 'ctfp-scard__telemetry', 'aria-label': t('solvingTelemetry') }, [
              telemetry.length > 0
                ? h('div', { className: 'ctfp-scard__facts' }, telemetry.map((text, i) =>
                    h('span', { key: `solve-fact-${i}`, className: 'ctfp-scard__fact' }, text)))
                : null,
              stopReason ? h('div', { className: 'ctfp-scard__stop' }, t('solvingStopReason', { reason: stopReason })) : null,
            ])
          : null,
        h(CandidateFlagList, { t, flags: flagsView }),
        h(
          'div',
          { className: 'ctfp-scard__acts' },
          h(
            'button',
            {
              className: 'ctfp-btn',
              type: 'button',
              // 2026-11-25 用户实锤「点按钮跳到原会话然后无事发生」：整张卡片
              // 绑定了 onClick=跳转会话，按钮点击默认冒泡到卡片 → 点「已解出/
              // 未解出」瞬间被导航带走，确认面板根本来不及操作。卡片内所有
              // 交互按钮必须 stopPropagation（删除键早已有，其余键补齐）。
              onClick: (e) => {
                e.stopPropagation()
                setFeedback('')
                const candidates = (Array.isArray(entry.flags) ? entry.flags : []).map((x) => x && x.f).filter(Boolean)
                setSolvedFlag(String(entry.confirmedFlag || (candidates.length === 1 ? candidates[0] : '') || ''))
                setConfirming('solved')
              },
              disabled: busy || entry.status === 'solved',
            },
            t('btnSolved'),
          ),
          h(
            'button',
            {
              className: 'ctfp-btn',
              type: 'button',
              onClick: (e) => { e.stopPropagation(); setFeedback(''); setConfirming('unsolved') },
              // 2026-11-25 同会话续攻：status='unsolved' 不再永久禁用——一轮续攻
              // 结束仍未解出时，用户可再次点按发起下一轮（仅运行中禁用）。
              disabled: busy || entry.running,
              title: entry.running ? t('unsolvedWhileRunning') : undefined,
            },
            t('btnUnsolved'),
          ),
          confirming
            ? h('div', { className: 'ctfp-tooldetail', role: 'alertdialog' }, [
                h('p', null, confirming === 'solved' ? t('solvedQNote') : t('unsolvedQNote')),
                solvedFlagEditor,
                h('div', { style: { marginTop: '8px', display: 'flex', gap: '8px' } }, [
                  h('button', {
                    className: 'ctfp-btn',
                    type: 'button',
                    disabled: busy || (confirming === 'solved' && !String(solvedFlag || '').trim()),
                    onClick: (e) => {
                      e.stopPropagation()
                      void (confirming === 'solved' ? actSolved() : actUnsolved())
                    },
                  }, t('confirmAction')),
                  h('button', {
                    className: 'ctfp-btn',
                    type: 'button',
                    disabled: busy,
                    onClick: (e) => { e.stopPropagation(); setConfirming('') },
                  }, t('skip')),
                ]),
              ])
            : null,
          (feedback || feedbackKind)
            ? h('div', {
                className: feedbackKind === 'ok'
                  ? 'ctfc-status ctfc-status--ok'
                  : 'ctfc-status ctfc-status--bad',
                role: feedbackKind === 'ok' ? 'status' : 'alert',
              }, h('span', null, feedback))
            : null,
        ),
      )
    }

    /* ============================================================
     * 「新建工作区 + 对话」解析器：三层降级链（模块级，单一职责可测）。
     * 建会话一律走 ClientSessions.create({workspaceId})——官方 New Session
     * 按钮同款 API（直发 Host session.create RPC；resolve 时新会话已在列
     * 表，可直接寻址/open）。uiWorkspace.connectWorkspace 是导航方法：只在
     * 零会话工作区里才播种新会话，复用既有工作区时只会聚焦旧会话，永远建
     * 不出新对话（旧版「不能创建新对话」的根源）——已退役。
     *   层1 全新工作区：listDirectory → createDirectory(ctf-stamp) →
     *        workspaces.create({path}) → sessions.create({workspaceId})
     *   层2 既有工作区新对话：workspaces.list 快照取一行 → sessions.create({workspaceId})
     *   层3 当前会话（全部失败，附原始错误）
     * 返回 { sid, note }：note 非空 = 非致命降级需上屏提示。
     * ============================================================ */

    async function ensureSolveSession(currentSid, t, workerKind = 'CTF-worker') {
      // 层1 解析出的工作区目录（复用或新建）。调用方（交叉重刷 staging）直接
      // 使用，不再二次依赖 workspaces 快照的时序（2026-11-26 resume 无反应根因之二）。
      let resolvedDir = ''
      const wsvc = uiWorkspaceHolder
      const ssvc = sessionsHolder
      const wssvc = workspacesHolder
      const pathRx = new RegExp(`[\\\\/]${workerKind}$`, 'i')
      const titleRx = new RegExp(`^${workerKind}$`, 'i')
      // 建会话的服务是硬依赖（workspaces/uiWorkspace 缺失自动降层2/层3）。
      if (!(ssvc && typeof ssvc.create === 'function')) {
        return { sid: currentSid, note: t('formWsNoService') }
      }
      const brief = (e) => String((e && e.message) || e).slice(0, 120)
      const createSessionIn = async (wid) => {
        const sid2 = await ssvc.create({ workspaceId: wid })
        return isNonEmptyString(sid2) ? String(sid2) : ''
      }

      // 层2：目录/注册/建会话任一环节失败时，退到「既有工作区里新建对话」；
      // 新对话是核心诉求，工作区复用既有目录可接受（官方 New Session 同口径）。
      // 2026-11-19：catch 不再吞原因——复用失败时带出原始错误，层3 文案含全链失败原因。
      async function reuseExistingWorkspace() {
        try {
          const snap = wssvc && wssvc.list && typeof wssvc.list.getSnapshot === 'function'
            ? wssvc.list.getSnapshot() : null
          const items = snap && Array.isArray(snap.items) ? snap.items : []
          const first = items.find((it) => it && isNonEmptyString(it.workspaceId)) || null
          if (!first) return { sid: '', name: '', err: '既有工作区列表为空（无可复用行）' }
          const wid = String(first.workspaceId)
          const nsid = await createSessionIn(wid)
          const name = String(first.title || first.path || wid)
          return isNonEmptyString(nsid)
            ? { sid: nsid, name, err: '' }
            : { sid: '', name: '', err: `sessions.create 未返回会话 id（workspaceId=${wid}）` }
        } catch (e) {
          return { sid: '', name: '', err: brief(e) }
        }
      }

      // —— 层1：固定 CTF-worker 工作区（2026-11-20 用户令改造）——
      // 不再按时间戳建新工作区：全部解题对话固定住在唯一的 CTF-worker。
      // 顺序：workspaces.list 已有 CTF-worker（path 尾段/标题匹配，大小写不
      // 敏感——Windows 文件系统同口径）→ 直接复用其 workspaceId 建新对话；
      // 没有 → /ctf-ensure-workspace 用 fs.mkdir 建目录（绕开 directoryPicker
      // ——它在 Windows 上永远路由 browse 交互对、capability 链接不上，
      // "list needs the browse capability" 即层1 历史上从未成功的真因）→
      // workspaces.create 注册 → 建对话。
      if (wssvc && typeof wssvc.create === 'function' &&
          wssvc.list && typeof wssvc.list.getSnapshot === 'function') {
        let wid = ''
        let reusedWorker = false
        try {
          const snap = wssvc.list.getSnapshot()
          const items = snap && Array.isArray(snap.items) ? snap.items : []
          const worker = items.find((it) => it && isNonEmptyString(it.workspaceId) &&
            ((isNonEmptyString(it.path) && pathRx.test(String(it.path).trim())) ||
             (isNonEmptyString(it.title) && titleRx.test(String(it.title).trim()))))
          if (worker) {
            wid = String(worker.workspaceId)
            reusedWorker = true
            if (isNonEmptyString(worker.path)) resolvedDir = String(worker.path).trim()
          } else {
            const withPath = items.find((it) => it && isNonEmptyString(it.workspaceId) && isNonEmptyString(it.path))
            const parent = withPath
              ? String(withPath.path).replace(/[\\/][^\\/]+$/, '')
              : ''
            if (!isNonEmptyString(parent)) throw new Error('无法推导工作区根目录（既有工作区列表为空或无 path）')
            const wantDir = `${parent}\\${workerKind}`
            const out = await panelDataFetch(`/ctf-ensure-workspace --dir ${shellArg(wantDir)}`, { method: 'POST' })
            const oc = remoteOutcome(out)
            if (!oc.ok) throw new Error(oc.text)
            let payload = null
            try { payload = JSON.parse(String(oc.text || '{}')) } catch { /* 下方兜底报错 */ }
            const dir = payload && isNonEmptyString(payload.dir) ? String(payload.dir) : ''
            if (!isNonEmptyString(dir)) throw new Error(`ctf-ensure-workspace 未返回目录（${String(oc.text).slice(0, 120)}）`)
            const wv = await wssvc.create({ path: dir })
            resolvedDir = dir
            wid = wv && isNonEmptyString(wv.workspaceId) ? String(wv.workspaceId) : ''
            if (!isNonEmptyString(wid)) throw new Error(`workspaces.create(${dir}) 未返回 workspaceId`)
          }
        } catch (e) {
          const reused = await reuseExistingWorkspace()
          if (isNonEmptyString(reused.sid)) {
            return { sid: reused.sid, note: t('formWsReuse', { name: reused.name, err: `workspace: ${brief(e)}` }) }
          }
          return { sid: currentSid, note: t('formWsFallback', { err: `workspace: ${brief(e)}；层2 复用也失败：${reused.err}` }) }
        }
        try {
          const nsid = await createSessionIn(wid)
          if (isNonEmptyString(nsid)) {
            return { sid: nsid, note: reusedWorker ? t('formWsWorkerReused') : '', dir: resolvedDir }
          }
          return { sid: currentSid, note: t('formWsFallback', { err: `sessions.create(${workerKind} ${wid}) 未返回会话 id` }) }
        } catch (e) {
          const reused = await reuseExistingWorkspace()
          if (isNonEmptyString(reused.sid)) {
            return { sid: reused.sid, note: t('formWsReuse', { name: reused.name, err: `session: ${brief(e)}` }) }
          }
          return { sid: currentSid, note: t('formWsFallback', { err: `session: ${brief(e)}；层2 复用也失败：${reused.err}` }) }
        }
      }

      // —— 层2：既有工作区里新建对话 ——
      const reused = await reuseExistingWorkspace()
      if (isNonEmptyString(reused.sid)) {
        return { sid: reused.sid, note: t('formWsReuse', { name: reused.name, err: 'no new workspace registered' }) }
      }
      // —— 层3：当前会话 ——
      return { sid: currentSid, note: t('formWsFallback', { err: `无工作区服务/注册失败：${reused.err}` }) }
    }

    /* ============================================================
     * UI-1 主件：「开始解题」标签内的表单。
     * 与 Skill Explorer 创建页同形态：字段纵排 + primaryButton +
     * feedback banner。提交即向当前会话执行 /ctf-solve-start：
     * Host 先按所选模式切换该对话的 agent 预设，再注入题面。
     * ============================================================ */

    function SolveFormPanel(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      const onStarted = typeof props.onStarted === 'function' ? props.onStarted : null // 解题后跳「正在解题」页
      const sid = isNonEmptyString(props.sid) ? props.sid : currentSessionId

      const [body, setBody] = useState('')
      const [challengeName, setChallengeName] = useState('')
      const [url, setUrl] = useState('')
      const [cat, setCat] = useState('')
      const [mode, setMode] = useState('quick')
      const [flagPrefix, setFlagPrefix] = useState('')
      const [flagBody, setFlagBody] = useState('any')
      const [flagWrap, setFlagWrap] = useState('brace')
      const [flagLength, setFlagLength] = useState('')
      const [newSession, setNewSession] = useState(true)
      const [attaches, setAttaches] = useState([])
      const [pickMsg, setPickMsg] = useState('')
      const [startMsg, setStartMsg] = useState('')
      const [startKind, setStartKind] = useState('')
      const [busy, setBusy] = useState(false)
      const [entry, setEntry] = useState(null)
      /** 短题面二次确认（时钟纪律：占位文本开跑前拦一道，防无界全盘搜索） */
      const [shortConfirm, setShortConfirm] = useState(false)
      /** CTF2 平台看板（嵌入本表单：未解题列表 + 自动开始入口，复用现有界面不单独面板） */
      const [ctf2, setCtf2] = useState(ctf2Snapshot) // 模块级快照：切 tab 回来不丢
      const [ctf2Err, setCtf2Err] = useState('')
      const [ctf2Loading, setCtf2Loading] = useState(false) // 懒加载：初始不加载（点折叠头/刷新才拉），故初始非 loading
      const [ctf2Busy, setCtf2Busy] = useState(false)
      // 档案式折叠：练习题列表 + 各比赛各自展开。
      const [ctf2PracticeOpen, setCtf2PracticeOpen] = useState(false)
      const [ctf2CompOpen, setCtf2CompOpen] = useState({})
      const [ctf2DestroyAll, setCtf2DestroyAll] = useState(false) // 一键销毁确认弹窗
      const [ctf2DestroyBusy, setCtf2DestroyBusy] = useState(false) // 销毁 loading（独立于 ctf2Busy）
      // 自动模式：启动后自动循环解题（提交1题→自动切下一题），停止按钮取消。
      const [ctf2AutoMode, setCtf2AutoMode] = useState(ctf2AutoModePersist) // 模块级持久：重挂载不丢
      const [ctf2AutoModal, setCtf2AutoModal] = useState(false) // 启动自动模式弹窗
      const [ctf2AutoModeSel, setCtf2AutoModeSel] = useState('deep') // 自动模式预设：quick|deep
      const [ctf2LastSolved, setCtf2LastSolved] = useState(ctf2LastSolvedPersist) // 上次 solved_count（检测增长自动下一题）
      const autoNextRef = useRef(null) // 自动切题函数（refreshCtf2 末尾调，避免前向引用）
      const ctf2RefreshRef = useRef(null) // refreshCtf2 稳定引用（solveBoard 回调内调用，避免 TDZ）
      const ctf2AutoModeRef = useRef(ctf2AutoMode) // 自动模式状态 ref（refreshCtf2 空 deps 闭包读它，避免过期值）

      // 看板广播 → 本表单下方的实时条目卡刷新。
      ctf2AutoModeRef.current = ctf2AutoMode // 每渲染同步 ref（refreshCtf2 空 deps 闭包读它）
      useEffect(() => {
        const unsub = subscribeSolveBoard(() => {
          setEntry(readSolveBoard()[sid] || null)
          // 自动模式：解题状态变化（flag 登记/已解出）→ 立即刷平台看板，
          // solved_count 增长检测不等轮询周期。
          if (ctf2AutoModeRef.current && ctf2RefreshRef.current) void ctf2RefreshRef.current()
        })
        return () => { if (typeof unsub === 'function') unsub() }
      }, [sid])

      // CTF2 平台看板数据（嵌入本表单）。懒加载：不进 DSH 就自动拉（避免抖动），
      // 只在点「练习题」展开或「刷新」按钮时才拉；解题成功后也刷新一次。
      // 模块级快照：切 tab 回来不丢（ctf2Snapshot）。
      const refreshCtf2 = useCallback(async () => {
          setCtf2Loading(true)
          try {
            // 超时兜底：网关/网络挂起时不让 loading 永久卡（12s）。
            const out = await Promise.race([
              panelDataFetch('/ctf2-dashboard', { method: 'GET' }),
              new Promise((_, rej) => setTimeout(() => rej(new Error('加载超时（12s）——引擎未响应，请点刷新重试')), 12000)),
            ])
            const res = out && out.value && out.value.result
            if (res && res.kind === 'error') { setCtf2Err(String(res.text || 'CTF2 看板命令失败')); return }
            const text = resultTextOf(out)
            if (text === undefined) { setCtf2Err(out && out.error && out.error.message ? String(out.error.message) : '网关返回非成功'); return }
            const parsed = JSON.parse(text)
            const data = parsed && parsed.data ? parsed.data : parsed
            ctf2Snapshot = data // 模块级快照：切 tab 回来不丢
            setCtf2(data); setCtf2Err('')
            // [ctf2-log] refreshCtf2: solved_count
            try { void panelDataFetch('/ctf2-log --refreshCtf2 solved_count=' + (data && data.stats ? data.stats.solved_count : '?') + ' last=' + ctf2LastSolvedPersist, { method: 'POST' }) } catch (_c) { /* */ }
          } catch (e) { setCtf2Err(String((e && e.message) || e)) }
          finally { setCtf2Loading(false) }
          // 自动模式：解题后 solved_count 增长 → 自动切下一题（ref 避免前向引用）。
          // 直接传 solved_count——不靠闭包读 ctf2（setCtf2 后闭包仍是旧值，
          // 2026-12-23 日志实锤 autoNext cur=14 但实际 solved_count 已 15）。
          if (ctf2AutoModeRef.current && autoNextRef.current) {
            const curCount = data && data.stats ? data.stats.solved_count : 0
            void autoNextRef.current(curCount)
          }
      }, []) // 空 deps：refreshCtf2 自身稳定，不引用自己（避免 TDZ）
      ctf2RefreshRef.current = refreshCtf2

      // 自动模式轮询：正解后平台 solved_count 增长 → 下一题；环境销毁后看板
      // 环境数归零也靠它展示（引擎侧销毁前端无感知）。5s 周期（性能优化），模式关闭即停。
      useEffect(() => {
        if (!ctf2AutoModeRef.current) return
        const timer = setInterval(() => { void refreshCtf2() }, 5000)
        return () => clearInterval(timer)
      }, [refreshCtf2])

      // 一键销毁所有环境（人工兜底）：调 /ctf2-destroy-all 命令逐个销毁。
      const destroyAllEnvs = useCallback(async () => {
        setCtf2DestroyBusy(true)
        try {
          const out = await panelDataFetch('/ctf2-destroy-all', { method: 'GET' })
          const res = out && out.value && out.value.result
          if (res && res.kind === 'error') { setCtf2Err(String(res.text || '销毁失败')); return }
          const text = resultTextOf(out)
          if (text !== undefined) setCtf2Err(text) // 销毁结果显形在 UI
          void refreshCtf2() // 刷新看板（环境数归零）
        } catch (e) { setCtf2Err(String((e && e.message) || e)) }
        finally { setCtf2DestroyBusy(false) }
      }, [refreshCtf2])

      // 快捷入口：整段粘贴到附件框时也按 ; /换行拆分入库。
      function commitAttachText(v) {
        const parts = String(v == null ? '' : v)
          .split(/[;\n]/).map((x) => x.trim()).filter(Boolean)
        if (parts.length === 0) return
        setAttaches((prev) => mergeAttachUnique(prev, parts))
      }

      // CTF2 自动开始：点击立即写 starting（给即时反馈）→ ensureSolveSession
      // 建会话 → panelDataFetch 注入 → 成功写 running（带题名）→ 删旧 starting。
      // 不迁移（写新 starting 再删旧）——直接删旧 starting，让 apply 自愈给
      // targetSid 建 running 条目，消除迁移竞态（2026-12-22 实锤）。
      async function startCtf2(args) {
        if (ctf2Busy) return
        setCtf2Busy(true)
        if (onStarted) onStarted() // 点击即跳「正在解题」页（不启动完）
        let targetSid = sid
        const targetSidRef = { current: sid }
        try {
          const ensured = await ensureSolveSession(sid, t)
          targetSid = ensured.sid || sid
          targetSidRef.current = targetSid
          try { console.log('[ctfpilot] startCtf2 ensureSolveSession ->', targetSid) } catch (_c) { /* */ }
          // 立即写 starting 到 targetSid（给即时反馈）——不往旧 sid 写。
          // 旧逻辑先写旧 sid 再删，空 sid 时 removeSolveEntry 不加墓碑 → 幽灵卡。
          upsertSolveEntry(targetSid, {
            mode: 'quick', name: args.name || '', url: '', cat: '', target: '', attaches: [], body: '',
            route: 'remote', runId: '', phase: '', callCount: null, lastProgressSeq: null,
            stopReason: '', checkpointStatus: '', candidateRule: null, candidateRuleError: '',
            startedAt: Date.now(), running: true, status: 'starting', flags: [],
          })
          currentSessionId = targetSid
          notifySessionChanged()
          const cmd = args.source === 'competition'
            ? `/ctf2-solve-start --mode ${args.mode || 'deep'} --source competition --auto`
            : args.auto
              ? `/ctf2-solve-start --mode ${args.mode || 'deep'} --source practice --auto`
              : `/ctf2-solve-start --mode ${args.mode || 'deep'} --source practice --ground-id ${args.groundId} --challenge-id ${args.challengeId}`
          const out = await panelDataFetch(cmd, { method: 'POST', sid: targetSid })
          const oc = remoteOutcome(out)
          if (oc.ok) {
            // 引擎成功 → 写 running 条目（题名从引擎返回提取）。
            const m0 = /「(.+?)」/.exec(String(oc.text || ''))
            upsertSolveEntry(targetSid, {
              mode: 'quick', name: m0 ? m0[1].slice(0, 120) : '', url: '', cat: '', target: '', attaches: [], body: '',
              route: 'remote', runId: '', phase: '', callCount: null, lastProgressSeq: null,
              stopReason: '', checkpointStatus: '', candidateRule: null, candidateRuleError: '',
              startedAt: Date.now(), running: true, status: 'running', flags: [],
            })
            const m = /「(.+?)」/.exec(String(oc.text || ''))
            if (m && targetSid) void renameCreatedSession(targetSid, m[1])
            refreshCtf2()
          } else {
            upsertSolveEntry(targetSid, { status: 'failed', running: false })
          }
        } catch (err) {
          const raw = String((err && err.message) || err || '(unknown error)')
          setCtf2Err(`✗ CTF2 启动异常：${raw}`)
          upsertSolveEntry(isNonEmptyString(targetSidRef.current) ? targetSidRef.current : sid, { status: 'failed', running: false })
          try { console.error('[ctfpilot] startCtf2 failed:', err) } catch (_c) { /* */ }
        } finally { setCtf2Busy(false) }
      }

      // 启动自动模式：选档案 → startCtf2 第一题 → 记录 solved_count 基线 →
      // 启动模块级轮询（切 tab 不停）。
      const startAutoMode = useCallback(async (source, mode) => {
        if (ctf2Busy) return
        ctf2AutoModePersist = { source, mode }; setCtf2AutoMode({ source, mode })
        setCtf2LastSolved(ctf2?.stats?.solved_count ?? 0); ctf2LastSolvedPersist = ctf2?.stats?.solved_count ?? 0
        // 启动模块级轮询（5s 检测 solved_count 增长 → autoNext 下一题）
        if (ctf2AutoPollTimer) clearInterval(ctf2AutoPollTimer)
        ctf2AutoPollTimer = setInterval(() => { void ctf2AutoPoll() }, 5000)
        try { await startCtf2({ source, auto: true, mode, name: `CTF2 自动模式 [${source}]` }) }
        catch (e) { setCtf2Err(String((e && e.message) || e)) }
      }, [ctf2, ctf2Busy, startCtf2])

      // 停止自动模式：取消模块级轮询 + 销毁环境。
      const stopAutoMode = useCallback(async () => {
        ctf2AutoModePersist = null; setCtf2AutoMode(null)
        if (ctf2AutoPollTimer) { clearInterval(ctf2AutoPollTimer); ctf2AutoPollTimer = null }
        try { await destroyAllEnvs() } catch (e) { /* 销毁失败不阻塞停止 */ }
      }, [destroyAllEnvs])

      // 自动循环：refreshCtf2 后检测 solved_count 增长 → 自动 startCtf2 下一道。
    // 防重入（autoModeSolvingRef）+ 2s 间隔（防快速连发创建几十个会话）。
    // 自动模式下只保留当前题在板上——启动下一题前清旧条目。
    const autoModeSolvingRef = useRef(false)
      const autoNextIfSolved = useCallback(async (curCount) => {
        if (!ctf2AutoMode || ctf2Busy || autoModeSolvingRef.current) return
        const cur = typeof curCount === 'number' ? curCount : (ctf2?.stats?.solved_count ?? 0)
        // [ctf2-log] autoNext: cur vs last
        try { void panelDataFetch('/ctf2-log --autoNext cur=' + cur + ' last=' + ctf2LastSolved + ' busy=' + ctf2Busy + ' solving=' + autoModeSolvingRef.current, { method: 'POST' }) } catch (_c) { /* */ }
        if (cur > ctf2LastSolved) {
          setCtf2LastSolved(cur); ctf2LastSolvedPersist = cur
          autoModeSolvingRef.current = true
          try {
            // 2s 间隔：防快速连发但比 5s 更快进入下一题（性能优化）。
            await new Promise((r) => setTimeout(r, 2000))
            // 不清旧条目——用户需要点「已解出/未解出」按钮（2026-12-22 用户令）。
            // 旧卡片 disarm 后 running=false 显示「本轮已结束」，保留让用户操作。
            try { void panelDataFetch('/ctf2-log --autoNext TRIGGERED, waiting 5s done, calling startCtf2', { method: 'POST' }) } catch (_c) { /* */ }
            await startCtf2({ source: ctf2AutoMode.source, auto: true, mode: ctf2AutoMode.mode, name: `CTF2 自动模式 [${ctf2AutoMode.source}]` })
          } catch (e) { setCtf2Err(String((e && e.message) || e)) }
          finally { autoModeSolvingRef.current = false }
        }
      }, [ctf2, ctf2AutoMode, ctf2Busy, ctf2LastSolved, startCtf2])
      useEffect(() => { autoNextRef.current = autoNextIfSolved }, [autoNextIfSolved])
      // startCtf2 注册到模块级 ref（autoPoll 调用）
      ctf2StartCtf2Ref.current = startCtf2

      async function doStart(forceShort) {
        if (busy) return
        const b = String(body || '').trim()
        const n = String(challengeName || '').trim()
        const u = String(url || '').trim()
        if (!b && attaches.length === 0 && !n && !u) {
          setStartMsg(t('formNeedInput'))
          setStartKind('bad')
          return
        }
        const flagRule = { prefix: String(flagPrefix || '').trim(), body: flagBody, wrap: flagWrap, length: String(flagLength || '').trim() }
        const flagRuleError = validateFlagFormatInput(flagRule)
        if (flagRuleError) {
          setStartMsg(t(flagRuleError))
          setStartKind('bad')
          return
        }
        // 短题面防呆（2026-11-23 实锤：题面「测试」两字开跑后 agent 在空
        // 工作区把整块磁盘当靶场，20 步全盘搜索白烧 4 分钟）——开跑前拦一道
        // 二次确认；点「就是测试，开跑」后 forceShort 放行。
        if (!forceShort && b && b.length < 8 && attaches.length === 0 && !n && !u) {
          setShortConfirm(true)
          setStartMsg('')
          setStartKind('')
          return
        }
        setShortConfirm(false)
        setBusy(true)
        if (onStarted) onStarted() // 点击即跳「正在解题」页（不启动完）
        setStartMsg('')
        // 立即写 starting（给即时反馈）——写到当前 sid。
        upsertSolveEntry(sid, {
          mode, name: n, url: u, cat, target: u, attaches, body,
          route: solveRouteForInput(u, attaches), runId: '', phase: '',
          callCount: null, lastProgressSeq: null, stopReason: '', checkpointStatus: '',
          candidateRule: flagRule.prefix ? flagRule : null, candidateRuleError: '',
          startedAt: Date.now(), running: true, status: 'starting', flags: [],
        })
        // 提到 try 外：catch 分支要按实际目标会话标 failed；
        // 原实现声明在 try 内，catch 访问会抛 ReferenceError 并吞掉真实异常。
        let targetSid = sid
        try {
          const cmd = buildStartCommand(mode, cat, attaches, body, u, challengeName, url, flagRule)
          let wsFallbackNote = ''
          if (newSession) {
            // 「新建工作区 + 对话」：三层链每一层失败都显式提示（绝不静默）：
            //   层1 全新工作区：listDirectory() 取 Host home → createDirectory 建
            //      新目录 → workspaces.create({path}) 注册 → sessions.create
            //      ({workspaceId}) 开新对话（官方 New Session 同款 API）；
            //   层2 既有工作区新对话：目录/注册/建会话失败时，用 workspaces.list
            //      快照里的既有工作区 sessions.create——新对话（核心诉求）仍达成；
            //   层3 当前会话：全部失败才退，附原始错误。
            // 服务一律走模块级持有者；agent 预设由 Host /ctf-solve-start 在新
            // 会话（生而为 blank）上切换，前端不介入。
            const ensured = await ensureSolveSession(sid, t)
            targetSid = ensured.sid
            wsFallbackNote = ensured.note
            // 不删旧卡片——用户需要点「已解出/未解出」按钮（2026-12-22 用户令）。
            // 旧卡片 disarm 后 running=false 显示「本轮已结束」，保留让用户操作。
            if (isNonEmptyString(targetSid) && targetSid !== sid) {
              const renamed = await renameCreatedSession(targetSid, n || b.slice(0, 60) || u)
              if (!renamed.ok) {
                wsFallbackNote = [wsFallbackNote, t('formRenameFail', { err: renamed.error })].filter(Boolean).join(' ')
              }
              // 只登记 currentSessionId（状态板路由用）；**跳转推迟到命令成功后**——
              // 2026-11-19 实锤：先跳新会话页会把面板里的错误 banner 冲掉，
              // 失败时用户只看到「跳过去后无事发生」。
              currentSessionId = targetSid
              notifySessionChanged()
            }
          }
          const out = await panelDataFetch(cmd, { method: 'POST', sid: targetSid })
          const oc = remoteOutcome(out)
          if (oc.ok) {
            // 引擎成功 → 写 running 条目（题名已知，一张卡直接到位）。
            upsertSolveEntry(targetSid, {
              mode, name: n || '', url: u, cat, target: u, attaches, body,
              route: solveRouteForInput(u, attaches), runId: '', phase: '',
              callCount: null, lastProgressSeq: null, stopReason: '', checkpointStatus: '',
              candidateRule: flagRule.prefix ? flagRule : null, candidateRuleError: '',
              startedAt: Date.now(), running: true, status: 'running', flags: [],
            })
            // 成功（onStarted 已在 setBusy 后立即跳「正在解题」页，此处不再重复）。
            // 新建工作区降级但注入仍成功：成功文案后附降级原因（红色警示），不静默。
            setStartMsg(wsFallbackNote ? `${t('formStarted')} ${wsFallbackNote}` : t('formStarted'))
            setStartKind(wsFallbackNote ? 'bad' : 'ok')
          } else {
            // Host 返回 error：不跳转（用户停留在面板上，错误 banner 可见）。
            // 原文完整上屏（remoteOutcome 已携带 code+message），不再折成通用文案。
            // 状态板同拍把条目标为 failed（2026-11-19 实锤：否则板子永远挂一张
            // running 幽灵卡，用户点「正在解题」看到的就是它）。
            upsertSolveEntry(targetSid, { status: 'failed', running: false })
            setStartMsg(`✗ ${oc.text || t('formStartFail')}${wsFallbackNote ? `\n（新建会话降级备注：${wsFallbackNote}）` : ''}`)
            setStartKind('bad')
          }
        } catch (_err) {
          // 2026-11-19 用户令「删光吞错降级」：原始异常全文上屏，不再映射通用文案。
          // 通用指引仅作追加行，真因永远可见。
          const raw = String((_err && _err.message) || _err || '(unknown error)')
          const stack = String((_err && _err.stack) || '').slice(0, 400)
          const noRoute = _err && _err.message === 'no-route-session'
          const extra = noRoute ? t('formNoSession') : `${t('formNoBridge')}`
          setStartMsg(`✗ 启动异常：${raw}${stack ? `\n${stack}` : ''}\n${extra}`)
          setStartKind('bad')
          upsertSolveEntry(isNonEmptyString(targetSid) ? targetSid : sid, { status: 'failed', running: false })
          try { console.error('[ctfpilot] doStart failed:', _err) } catch (_c0) { /* console 不可用时忽略 */ }
          if (!noRoute) {
            try {
              if (typeof navigator !== 'undefined' && navigator.clipboard &&
                  typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(String(body || ''))
              }
            } catch (_ce) { /* 剪贴板失败：提示已含 manualHint */ }
          }
        } finally {
          setBusy(false)
        }
      }

      const taxonomy = props.blob && props.blob.taxonomy
      const seenCats = new Set()
      const catGroups = []
      const catOptionText = (cId, label) => {
        const zh = String((label && label.zh) || (TAX_LABEL_MAP.get(cId) || {}).zh || '').trim()
        return zh && zh !== cId ? `${cId}（${zh}）` : cId
      }
      for (const [dId, d] of Object.entries((taxonomy && taxonomy.domains) || {})) {
        const options = []
        for (const cId of Object.keys((d && d.categories) || {})) {
          if (!cId || seenCats.has(cId)) continue
          seenCats.add(cId)
          const category = d.categories[cId] || {}
          options.push(h('option', { key: `solve-cat-${cId}`, value: cId, title: catTitle(cId) }, catOptionText(cId, category.label)))
        }
        if (options.length) {
          const label = d.label || {}
          catGroups.push(h('optgroup', {
            key: `solve-cat-group-${dId}`,
            label: label[currentPanelLang] || label.zh || label.en || dId,
          }, options))
        }
      }
      const blob = props.blob || {}
      const extraCats = [...new Set([
        ...(Array.isArray(blob.bycat) ? blob.bycat : []).map((r) => r && r.cat),
        ...(Array.isArray(blob.challs) ? blob.challs : []).map((r) => r && r.cat),
        cat,
      ].map((v) => String(v || '').trim()).filter(Boolean))]
        .filter((cId) => !seenCats.has(cId)).sort()
      if (extraCats.length) {
        catGroups.push(h('optgroup', { key: 'solve-cat-group-other', label: t('catUngrouped') },
          extraCats.map((cId) => h('option', { key: `solve-cat-${cId}`, value: cId, title: catTitle(cId) }, catOptionText(cId)))))
      }

      const formRoute = solveRouteForInput(url, attaches)
      const formRouteText = {
        local: t('formRouteLocal'), remote: t('formRouteRemote'),
        hybrid: t('formRouteHybrid'), unresolved: t('formRouteUnresolved'),
      }[formRoute]
      const formRouteModeHint = formRoute === 'remote' && mode === 'quick' ? t('formRouteDeepHint') : ''

      // 表单永远渲染：新建工作区+对话流程本身不依赖已有会话（此前把无会话
      // 用户直接挡在空态外，与「开始解题」的语义自相矛盾）。层3 降级时若路由
      // 池也空，doStart 会显式提示先打开对话。
      let arenaCard = null
      let arenaCardErr = ''
      try {
      arenaCard = h(
        'section',
        { className: 'ctfp-dock-card ctfp-arena-card', 'aria-labelledby': 'ctfp-arena-title' },
        h(
          'header',
          { className: 'ctfp-dock-head' },
          h(
            'div',
            { className: 'ctfp-dock-head__identity' },
            h('span', { className: 'ctfp-dock-head__icon', 'aria-hidden': 'true' }, h(ArenaIcon, { size: 22 })),
            h('div', null,
              h('div', { className: 'ctfp-solve-eyebrow' }, 'AGENT ARENA'),
              h('h2', { className: 'ctfp-dock-title', id: 'ctfp-arena-title' }, 'Agent 竞技场'),
              h('p', { className: 'ctfp-dock-note' },
                ctf2 ? `CTF2 平台 · ${(ctf2.next_challenges || []).length} 道未解 · ${(ctf2.competitions || []).length} 场开放`
                  : ctf2Loading ? 'CTF2 平台 · 加载中…'
                  : ctf2Err ? `CTF2 平台数据不可用：${ctf2Err}`
                  : 'CTF2 平台 · 点击「练习题」加载'),
            ),
          ),
        ),
        ctf2 ? h('div', { className: 'ctfp-arena-kpi' }, [
          ['解出', ctf2.stats?.solved_count || 0], ['尝试', ctf2.stats?.attempt_count || 0],
          ['环境', `${(ctf2.quotas?.active_environments || 0)}/${(ctf2.quotas?.max_environments || 0)}`],
          ['Agent', String(ctf2.agent?.name || ctf2.agent?.slug || '?')],
        ].map(([label, val]) => h('div', { className: 'ctfp-arena-kpi__cell', key: label }, [
          h('div', { className: 'ctfp-arena-kpi__label' }, label),
          h('div', { className: 'ctfp-arena-kpi__num' }, String(val)),
        ]))) : null,
        h('div', { className: 'ctfp-arena-actions' }, [
          // 自动模式：启动（弹窗选档案）↔ 停止
          ctf2AutoMode ? h('button', {
            className: 'ctfp-btn ctfp-btn--danger ctfp-arena-start',
            type: 'button', disabled: ctf2Busy,
            onClick: () => { void stopAutoMode() },
          }, '停止自动模式') : h('button', {
            className: 'ctfp-btn ctfc-btn--primary ctfp-arena-start',
            type: 'button', disabled: ctf2Busy || !ctf2,
            onClick: () => setCtf2AutoModal(true),
          }, !ctf2 ? '加载后启动自动模式' : '启动自动模式'),
          h('button', { className: 'ctfp-btn', type: 'button', disabled: ctf2Loading, onClick: () => { void refreshCtf2() } }, '刷新'),
          ctf2 && (ctf2.quotas?.active_environments || 0) > 0 ? h('button', {
            className: 'ctfp-btn ctfp-btn--danger',
            type: 'button', disabled: ctf2DestroyBusy,
            onClick: () => setCtf2DestroyAll(true),
          }, ctf2DestroyBusy ? '销毁中…' : `销毁所有环境 (${ctf2.quotas?.active_environments || 0})`) : null,
        ]),
        // 启动自动模式弹窗：选档案（练习/比赛）+ 预设（快解/深度）。
        ctf2AutoModal ? h('div', { className: 'ctfp-arena-modal' }, [
          h('div', { className: 'ctfp-arena-modal__card' }, [
            h('div', { className: 'ctfp-arena-modal__title' }, '启动自动模式'),
            h('p', { className: 'ctfp-arena-modal__body' },
              '选择档案与预设：自动起环境解题，提交1题后自动切下一题（循环直到停止或题解完）。'),
            h('div', { className: 'ctfp-auto-mode__preset' }, [
              h('span', { className: 'ctfp-auto-mode__preset-label' }, '解题预设：'),
              h('button', {
                className: 'ctfp-btn ctfp-auto-mode__preset-btn' + (ctf2AutoModeSel === 'quick' ? ' ctfp-auto-mode__preset-btn--active' : ''),
                type: 'button',
                onClick: () => setCtf2AutoModeSel('quick'),
              }, '快解（竞赛节奏）'),
              h('button', {
                className: 'ctfp-btn ctfp-auto-mode__preset-btn' + (ctf2AutoModeSel === 'deep' ? ' ctfp-auto-mode__preset-btn--active' : ''),
                type: 'button',
                onClick: () => setCtf2AutoModeSel('deep'),
              }, '深度解析（实验室口径）'),
            ]),
            h('div', { className: 'ctfp-arena-modal__actions' }, [
              h('button', { className: 'ctfp-btn', type: 'button', onClick: () => setCtf2AutoModal(false) }, '取消'),
              h('button', { className: 'ctfp-btn ctfc-btn--primary', type: 'button',
                onClick: () => { setCtf2AutoModal(false); void startAutoMode('practice', ctf2AutoModeSel) } }, '练习题库'),
              h('button', { className: 'ctfp-btn ctfc-btn--primary', type: 'button',
                onClick: () => { setCtf2AutoModal(false); void startAutoMode('competition', ctf2AutoModeSel) } }, '比赛赛道'),
            ]),
          ]),
        ]) : null,
        // 一键销毁确认弹窗（防误点）。
        ctf2DestroyAll ? h('div', { className: 'ctfp-arena-modal' }, [
          h('div', { className: 'ctfp-arena-modal__card' }, [
            h('div', { className: 'ctfp-arena-modal__title' }, '确认销毁所有环境？'),
            h('p', { className: 'ctfp-arena-modal__body' },
              `将销毁当前 ${ctf2?.quotas?.active_environments || 0} 个运行中的环境（练习+比赛）。正在解题的会话会失去靶机访问。确认继续？`),
            h('div', { className: 'ctfp-arena-modal__actions' }, [
              h('button', {
                className: 'ctfp-btn', type: 'button',
                onClick: () => setCtf2DestroyAll(false),
              }, '取消'),
              h('button', {
                className: 'ctfp-btn ctfp-btn--danger', type: 'button',
                onClick: () => { setCtf2DestroyAll(false); void destroyAllEnvs() },
              }, '确认销毁'),
            ]),
          ]),
        ]) : null,
        // 档案式折叠：懒加载——点「练习题」首展才拉数据（不进 DSH 就自动拉，避免抖动）。
        h('div', { className: 'ctfp-arena-fold' }, [
          h('button', {
            className: 'ctfp-arena-fold__head',
            type: 'button',
            onClick: () => {
              if (!ctf2 && !ctf2Loading) void refreshCtf2() // 首展才加载
              setCtf2PracticeOpen((v) => !v)
            },
          }, [
            h('span', null,
              ctf2 ? `练习题（${(ctf2.next_challenges || []).length}）`
                : ctf2Loading ? 'CTF2 平台 · 加载中…'
                : 'CTF2 平台 · 点击加载'),
            h('span', { className: 'ctfp-arena-fold__arrow' }, ctf2PracticeOpen ? '▾' : '▸'),
          ]),
          ctf2PracticeOpen && ctf2 ? h('div', { className: 'ctfp-arena-list' },
            (ctf2.next_challenges || []).map((it) => h('div', { className: 'ctfp-arena-row', key: it.id || it.friendly_id }, [
              h('span', { className: 'ctfp-arena-row__name' + (it.is_solved ? ' ctfp-arena-row__name--solved' : '') }, String(it.name || '')),
              h('span', { className: 'ctfp-arena-row__cat' }, String(it.category || '')),
              it.is_solved ? h('span', { className: 'ctfp-pill ctfp-pill--ok' }, '已解')
                : h('button', {
                    className: 'ctfp-btn ctfp-btn--sm', type: 'button', disabled: ctf2Busy,
                    title: '自动起环境 + 读题 + 注入',
                    onClick: () => { void startCtf2({ groundId: it.practice_ground_id, challengeId: it.id, name: it.name }) },
                  }, '开始'),
            ]))) : null,
        ]),
        // 各比赛各自折叠：点「xx比赛」展开该比赛详情（比赛数据随首次加载一起拉）。
        ctf2 && (ctf2.competitions || []).length ? h('div', { className: 'ctfp-arena-fold' },
          (ctf2.competitions || []).map((c) => {
            const open = !!ctf2CompOpen[c.id]
            return h('div', { className: 'ctfp-arena-compfold', key: c.id }, [
              h('button', {
                className: 'ctfp-arena-fold__head',
                type: 'button',
                onClick: () => setCtf2CompOpen((s) => ({ ...s, [c.id]: !s[c.id] })),
              }, [
                h('span', null, `${c.name}`),
                h('span', { className: 'ctfp-arena-fold__arrow' }, open ? '▾' : '▸'),
              ]),
              open ? h('div', { className: 'ctfp-arena-comp__body' }, [
                `截止 ${(c.end_time || '').slice(0, 16)} · ${c.entered ? '已加入' : '未加入'} · 阶段 ${c.agent_stage_count || 0} 个 · ${c.is_paused ? '已暂停' : '进行中'}`,
                c.entered ? h('button', {
                  className: 'ctfp-btn ctfp-btn--sm', type: 'button', disabled: ctf2Busy,
                  onClick: () => { void startCtf2({ source: 'competition' }) },
                }, '比赛自动开始') : h('span', { className: 'ctfp-note' }, '未加入，开赛后自动加入'),
              ]) : null,
            ])
          })) : null,
        (ctf2Err && !ctf2) ? h('div', { className: 'ctfp-arena-empty' },
          `Agent 竞技场数据不可用：${ctf2Err}（若提示命令未注册，请完全重启 DSH 使新 Host 生效）`) : null,
      )
      } catch (e) { arenaCardErr = String((e && e.message) || e); arenaCard = h('div', { className: 'ctfp-note' }, 'Arena 渲染错误：' + arenaCardErr) }
      return h(React.Fragment, null, [arenaCard, h(
        'section',
        { className: 'ctfp-dock-card', 'aria-labelledby': 'ctfp-solve-title' },
        h(
          'header',
          { className: 'ctfp-dock-head' },
          h(
            'div',
            { className: 'ctfp-dock-head__identity' },
            h('span', { className: 'ctfp-dock-head__icon', 'aria-hidden': 'true' }, h(CtfpilotPanelIcon, { size: 22 })),
            h('div', null,
              h('div', { className: 'ctfp-solve-eyebrow' }, t('formEyebrow')),
              h('h2', { className: 'ctfp-dock-title', id: 'ctfp-solve-title' }, t('formTitle')),
              h('p', { className: 'ctfp-dock-note' }, t('formSub')),
            ),
          ),
        ),
        h(
          'div',
          { className: 'ctfp-solve-layout' },
          h(
            'div',
            { className: 'ctfp-solve-main' },
            h(
              'div',
              { className: 'ctfp-solve-identity' },
              h('label', { className: 'ctfp-solve-field', htmlFor: 'ctfp-solve-name' },
                h('span', { className: 'ctfp-solve-label' },
                  t('formName'), h('small', null, t('formNameRule'))),
                h('input', {
                  id: 'ctfp-solve-name',
                  className: 'ctfp-search',
                  placeholder: t('formNamePh'),
                  value: challengeName,
                  onChange: (e) => { setChallengeName(e.target.value) },
                })),
              h('label', { className: 'ctfp-solve-field', htmlFor: 'ctfp-solve-url' },
                h('span', { className: 'ctfp-solve-label' },
                  t('formUrl'), h('small', null, t('formUrlRule'))),
                h('input', {
                  id: 'ctfp-solve-url',
                  className: 'ctfp-search',
                  type: 'url',
                  inputMode: 'url',
                  placeholder: t('formUrlPh'),
                  value: url,
                  onChange: (e) => { setUrl(e.target.value) },
                })),
            ),
            h('label', { className: 'ctfp-solve-field ctfp-solve-category', htmlFor: 'ctfp-solve-cat' },
              h('span', { className: 'ctfp-solve-label' }, t('formCat')),
              h('select', {
                id: 'ctfp-solve-cat',
                className: 'ctfp-search',
                value: cat,
                onChange: (e) => { setCat(e.target.value) },
              }, [
                h('option', { key: 'solve-cat-none', value: '' }, t('formCatNone')),
                ...catGroups,
              ])),
            h('div', {
              className: 'ctfp-route-hint', 'data-route': formRoute,
              role: 'status', 'aria-live': 'polite',
            }, [
              h('span', { className: 'ctfp-route-hint__title' }, t('formRouteTitle')),
              h('span', { className: 'ctfp-route-hint__text' }, formRouteText),
              formRouteModeHint ? h('span', { className: 'ctfp-route-hint__mode' }, formRouteModeHint) : null,
            ]),
            h(
              'div',
              { className: 'ctfp-solve-field' },
              h('label', { className: 'ctfp-solve-label', htmlFor: 'ctfp-solve-body' },
                t('formBody'), h('small', null, t('formBodyRule'))),
              h('textarea', {
                id: 'ctfp-solve-body',
                className: 'ctfp-input-area',
                placeholder: t('formBodyPh'),
                value: body,
                onChange: (e) => { setBody(e.target.value) },
                rows: 5,
              }),
            ),
            h(
              'div',
              { className: 'ctfp-solve-field' },
              h('label', { className: 'ctfp-solve-label', htmlFor: 'ctfp-solve-attach' },
                t('formAttach'), h('small', null, t('formAttachHint'))),
              h(
                'div',
                { className: 'ctfp-attrow' },
                h('input', {
                  id: 'ctfp-solve-attach',
                  className: 'ctfp-search',
                  placeholder: t('formAttachPh'),
                  value: attaches.join('; '),
                  onChange: (e) => { commitAttachText(e.target.value) },
                  onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); commitAttachText(e.target.value) } },
                  'aria-label': t('formAttach'),
                }),
                h('button', {
                  className: 'ctfp-btn',
                  type: 'button',
                  onClick: async () => {
                    const dir = await pickAttachmentDir()
                    if (dir) {
                      setAttaches((prev) => mergeAttachUnique(prev, [dir]))
                      setPickMsg(`${dir} ✓`)
                    } else {
                      setPickMsg(t('formAttachPh'))
                    }
                  },
                }, t('formAttachPick')),
              ),
              attaches.length > 0
                ? h('div', { className: 'ctfp-flags' }, attaches.map((a, i) =>
                    h('code', { key: `att-${i}`, className: 'ctfp-sflag' }, a)))
                : null,
              pickMsg ? h('div', { className: 'ctfp-tooldetail' }, pickMsg) : null,
            ),
          ),
          h(
            'aside',
            { className: 'ctfp-solve-side' },
            h(
              'fieldset',
              { className: 'ctfp-solve-field ctfp-solve-mode' },
              h('legend', { className: 'ctfp-solve-label' }, t('formMode')),
              h('div', { className: 'ctfp-mode-options' }, [
                { value: 'quick', name: t('modeQuick'), hint: t('modeQuickHint') },
                { value: 'deep', name: t('modeDeep'), hint: t('modeDeepHint') },
              ].map((item) => h(
                'label',
                { key: item.value, className: `ctfp-mode-option${mode === item.value ? ' ctfp-mode-option--on' : ''}` },
                h('input', {
                  type: 'radio',
                  name: 'ctfp-solve-mode',
                  value: item.value,
                  checked: mode === item.value,
                  onChange: () => { setMode(item.value) },
                }),
                h('span', { className: 'ctfp-mode-copy' },
                  h('span', { className: 'ctfp-mode-name' }, item.name),
                  h('span', { className: 'ctfp-mode-desc' }, item.hint)),
              ))),
            ),
            h('details', { className: 'ctfp-flag-format' }, [
              h('summary', null, t('formFlagFormat')),
              h('div', { className: 'ctfp-flag-format__body' }, [
                h('p', { className: 'ctfp-flag-format__hint' }, t('formFlagFormatHint')),
                h('label', { className: 'ctfp-solve-field', htmlFor: 'ctfp-solve-flag-prefix' }, [
                  h('span', { className: 'ctfp-solve-label' }, t('formFlagPrefix')),
                  h('input', {
                    id: 'ctfp-solve-flag-prefix', className: 'ctfp-search', value: flagPrefix,
                    placeholder: t('formFlagPrefixPh'), onChange: (e) => { setFlagPrefix(e.target.value) },
                  }),
                ]),
                h('div', { className: 'ctfp-flag-format__grid' }, [
                  h('label', { className: 'ctfp-solve-field', htmlFor: 'ctfp-solve-flag-body' }, [
                    h('span', { className: 'ctfp-solve-label' }, t('formFlagBody')),
                    h('select', {
                      id: 'ctfp-solve-flag-body', className: 'ctfp-search', value: flagBody,
                      onChange: (e) => { setFlagBody(e.target.value) },
                    }, [
                      h('option', { value: 'any' }, t('formFlagBodyAny')),
                      h('option', { value: 'uuid' }, 'UUID'),
                      h('option', { value: 'hex' }, t('formFlagBodyHex')),
                      h('option', { value: 'alnum' }, t('formFlagBodyAlnum')),
                    ]),
                  ]),
                  h('label', { className: 'ctfp-solve-field', htmlFor: 'ctfp-solve-flag-wrap' }, [
                    h('span', { className: 'ctfp-solve-label' }, t('formFlagWrap')),
                    h('select', {
                      id: 'ctfp-solve-flag-wrap', className: 'ctfp-search', value: flagWrap,
                      onChange: (e) => { setFlagWrap(e.target.value) },
                    }, [
                      h('option', { value: 'brace' }, '{…}'),
                      h('option', { value: 'square' }, '[…]'),
                      h('option', { value: 'paren' }, '(…)'),
                      h('option', { value: 'angle' }, '<…>'),
                      h('option', { value: 'none' }, t('formFlagWrapNone')),
                    ]),
                  ]),
                ]),
                h('label', { className: 'ctfp-solve-field', htmlFor: 'ctfp-solve-flag-length' }, [
                  h('span', { className: 'ctfp-solve-label' }, t('formFlagLength')),
                  h('input', {
                    id: 'ctfp-solve-flag-length', className: 'ctfp-search', value: flagLength,
                    placeholder: t('formFlagLengthPh'), onChange: (e) => { setFlagLength(e.target.value) },
                  }),
                ]),
              ]),
            ]),
          ),
        ),
        h(
          'div',
          { className: 'ctfp-solve-actions' },
          h('span', { className: 'ctfp-solve-launch' }, t('formSessionNote')),
          h('button', {
            className: 'ctfp-btn ctfc-btn--primary ctfp-solve-submit',
            type: 'button',
            onClick: () => { void doStart() },
            disabled: busy,
          }, busy ? t('formStartBusy') : t('formStart')),
        ),
        (startMsg || startKind)
          ? h('div', { className: 'ctfp-solve-feedback' },
              h('span', {
                className: startKind === 'ok'
                  ? 'ctfc-status ctfc-status--ok'
                  : 'ctfc-status ctfc-status--bad',
                role: startKind === 'ok' ? 'status' : 'alert',
              }, h('span', null, startMsg)))
          : null,
        shortConfirm
          ? h('div', { className: 'ctfp-solve-confirm', role: 'alertdialog' }, [
              h('p', null, t('formShortWarn')),
              h('div', { className: 'ctfp-solve-confirm__actions' }, [
                h('button', {
                  className: 'ctfp-btn ctfc-btn--primary',
                  type: 'button',
                  onClick: () => { void doStart(true) },
                }, t('formShortGo')),
                h('button', {
                  className: 'ctfp-btn',
                  type: 'button',
                  onClick: () => { setShortConfirm(false) },
                }, t('formShortCancel')),
              ]),
            ])
          : null,
        entry ? h('div', { className: 'ctfp-solve-live' }, h(SolveCardInner, { key: 'dock-live-' + sid, entry, sid, t })) : null,
      )
      ]);
    }

    /* ============================================================
     * UI-2：「正在解题」多会话状态板（主面板标签）。
     * ============================================================ */

    function SolvingBoard(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      const [sessions, setSessions] = useState(() => {
        const all = readSolveBoard()
        try { void panelDataFetch('/ctf2-log --boardMount count=' + Object.keys(all).length + ' sids=' + Object.keys(all).slice(0,5).join(','), { method: 'POST' }) } catch (_c) { /* */ }
        return all
      })
      // 待补战绩卡（0.4.3）：write-ahead 队列在面板里的常驻投影——引擎不可用
      // 期间确认的战绩在顶部件全量可见，不再需要命令或读文件才能知道。
      const pendingWins = props && props.pendingWins && typeof props.pendingWins === 'object' ? props.pendingWins : null
      const engineOk = Boolean(props && props.engineOk)
      const onRetry = typeof (props && props.onRetry) === 'function' ? props.onRetry : null
      const onDoctor = typeof (props && props.onDoctor) === 'function' ? props.onDoctor : null

      useEffect(() => {
        const unsub = subscribeSolveBoard(() => { setSessions(readSolveBoard()) })
        return () => { if (typeof unsub === 'function') unsub() }
      }, [])

// 2 秒快照轮询：请求防重入，慢响应不会叠加；卸载后忽略迟到结果。
      const pollRef = useRef(null)
      useEffect(() => {
        let disposed = false
        let inFlight = false
        let requestSeq = 0
        let appliedSeq = 0
        async function poll() {
          if (disposed || inFlight) return
          inFlight = true
          const seq = ++requestSeq
          try {
            const known = Object.keys(readSolveBoard())
            const out = await panelDataFetch('/ctf-solving-state' + (known.length ? ' ' + known.join(',') : ''), { method: 'GET' })
            if (disposed || seq < appliedSeq) return
            const oc = remoteOutcome(out)
            if (!oc.ok || !oc.text) return
            const snap = asSolveSnap(JSON.parse(oc.text))
            if (!snap || disposed || seq < appliedSeq) return
            appliedSeq = seq
            applySolveBoardSnapshot(snap.sessions)
          } catch (_e) { /* 下一拍重试 */ }
          finally { inFlight = false }
        }
        const timer = setInterval(() => { void poll() }, 2000)
        void poll()
        pollRef.current = poll
        return () => { disposed = true; clearInterval(timer) }
      }, [])

      const entries = Object.entries(sessions || {})
        .map(([sid, entry]) => ({ sid, entry }))
        .filter((r) => {
          if (!r.entry || typeof r.entry !== 'object') return false
          return true
        })
        .sort((a, b) => (b.entry.startedAt || 0) - (a.entry.startedAt || 0))

      return h(
        'section',
        { className: 'ctfp-section' },
        h('h2', null, t('solvingTab')),
        h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('solvingTabSub')),
        // 待补战绩卡：count=0 时组件自返回 null（零噪音）。
        h(PendingWinsCard, { t, pendingWins: pendingWins || { count: 0, items: [] }, engineOk, onRetry, onDoctor }),
        h(
          'div',
          { className: 'ctfp-toolbar' }, [
          h(
            'button',
            {
              className: 'ctfp-btn',
              type: 'button',
              onClick: () => { if (pollRef.current) void pollRef.current() },
            },
            t('solvingRefresh'),
          ),
          h('span', { className: 'ctfp-catcount' }, String(entries.length)),
        ]),
        entries.length === 0
          ? h('div', { className: 'ctfp-empty' }, t('solvingEmpty'))
          : h(
              'div',
              { className: 'ctfp-boards' },
              entries.map((r) =>
                h(SolveCardInner, {
                  key: `sb-${r.sid}`,
                  entry: r.entry, sid: r.sid, t,
                  onJump: (targetSid) => { void openTargetSession(targetSid) },
                  onDelete: () => { removeSolveEntry(r.sid) },
                }),
              ),
            ),
      )
    }

    /* ============================================================
     * UI-3：CTF 工具管理（主面板标签）—— /ctf-tools status 行
     * 列表 + 装/更/卸；条目常驻，卸载后只回安装态。
     * ============================================================ */

    function ToolsPanel(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslator || identityT
      const [rows, setRows] = useState(null)
      const [status, setStatus] = useState('loading') // loading | error | ok | empty
      // 跨挂载恢复（2026-12-01 交付问题②）：重挂载时从模块级 toolActionState
      // 读回在途态与最近回执——切标签后按钮不再复位可重复点，回执不再丢失。
      const [msg, setMsg] = useState(() => (toolActionState.last ? toolActionState.last.text : ''))
      const [msgKind, setMsgKind] = useState(() => (toolActionState.last ? toolActionState.last.kind : ''))
      const [busy, setBusy] = useState(() => toolActionState.inflight.size > 0)
      const busyRef = useRef(false)
      // 订阅模块级在途变化：动作完成时由广播驱动重挂后的实例刷新 busy
      //（初始化只读一次，后续依赖通知——否则完成后重挂实例永久 stale）。
      useEffect(() => {
        const sync = () => { setBusy(toolActionState.inflight.size > 0) }
        sync()
        toolActionListeners.push(sync)
        return () => { toolActionListeners = toolActionListeners.filter((x) => x !== sync) }
      }, [])

      async function loadStatus(force) {
        // 缓存命中：立即上屏旧快检行并修状态面，后台静默校验。
        const cached = panelCacheGet('tools-status')
        if (cached !== null) {
          setRows((prev) => (prev === cached.data ? prev : cached.data))
          if (status === 'loading' || status === 'error') setStatus('ok')
        }
        if (!force && cached !== null && Date.now() - cached.at < PANEL_REVALIDATE_MS) return
        if (panelInFlight.has('tools-status')) return
        panelInFlight.add('tools-status')
        try {
          // force 时带 --fresh：跳过 Host 侧探针快照 TTL，刷新必拿新状态。
          const out = await panelDataFetch(`/ctf-tools status${force ? ' --fresh' : ''}`, { method: 'POST' })
          const oc = remoteOutcome(out)
          if (!oc.ok) throw new Error(oc.text || t('errorState'))
          const idx = String(oc.text).indexOf('[')
          if (idx < 0) throw new Error('malformed status output')
          const parsed = JSON.parse(String(oc.text).slice(idx))
          if (!Array.isArray(parsed)) throw new Error('malformed status output')
          const rowsNext = parsed
          const changed = panelCacheSet('tools-status', rowsNext)
          if (changed) setRows(rowsNext)
          if (cached === null) setStatus(rowsNext.length === 0 ? 'empty' : 'ok')
        } catch (_err) {
          // 无缓存：失败显式上屏；有缓存：保留旧行（后台校验失败不打断显示）。
          if (cached === null) setStatus('error')
          else { try { console.error('[ctfpilot] tools revalidate failed:', _err) } catch (_c) { /* console 不可用 */ } }
        } finally {
          panelInFlight.delete('tools-status')
        }
      }

      useEffect(() => { void loadStatus() }, [])

      // 一键安装按钮的未装计数（仅展示用；真正缺装集由 Host 侧 install-all
      // 实探决定，面板行有 30s TTL/本地缓存滞后，不作为注入依据）。
      const missingCount = rows ? rows.filter((r) => r && !r.ok && r.kind !== 'mcp').length : 0

      /** 装更卸动作共用链（单工具 act 与一键安装 installAll 同路）：
       * 新开 CTF-worker 对话 → 命令路由到新会话 → Host 注入该对话的 agent。 */
      async function runToolAction(cmdLine) {
        // 模块级在途标记（跨挂载存活）：Host 侧也有同款锁（双保险——UI 状态
        // 丢失时第二个请求会被 Host 拒并以文案显形，而不是真的双注入）。
        const actionKey = String(cmdLine || '')
        if (toolActionState.inflight.has(actionKey)) return
        toolActionState.inflight.add(actionKey)
        busyRef.current = true
        setBusy(true)
        setMsg(t('toolsProbing'))
        setMsgKind('')
        try {
          // 两阶段进度：先探测（Host 快检缺装集）再注入（新开对话交给 agent）。
          let targetSid = ''
          let wsNote = ''
          try {
            const ensured = await ensureSolveSession(currentSessionId, t)
            targetSid = ensured.sid
            wsNote = ensured.note
          } catch (e2) {
            targetSid = ''
            wsNote = t('formWsFallback', { err: String((e2 && e2.message) || e2).slice(0, 120) })
          }
          setMsg(t('toolsInjecting'))
          const routeSid = isNonEmptyString(targetSid) ? targetSid : currentSessionId
          const out = await panelDataFetch(cmdLine, { method: 'POST', sid: routeSid })
          const oc = remoteOutcome(out)
          if (oc.ok) {
            const text = wsNote ? `${oc.text}\n（新建会话降级备注：${wsNote}）` : oc.text
            setMsg(text)
            setMsgKind(wsNote ? 'bad' : 'ok')
            toolActionState.last = { text, kind: wsNote ? 'bad' : 'ok' }
            // 成功才跳新对话页——agent 正在那里执行安装。
            if (isNonEmptyString(targetSid) && targetSid !== currentSessionId) {
              currentSessionId = targetSid
              notifySessionChanged()
              void openTargetSession(targetSid)
            }
          } else {
            const text = oc.text || t('toolsResult')
            setMsg(text)
            setMsgKind('bad')
            toolActionState.last = { text, kind: 'bad' }
          }
        } catch (_err) {
          const text = t('toolsResult')
          setMsg(text)
          setMsgKind('bad')
          toolActionState.last = { text, kind: 'bad' }
        } finally {
          toolActionState.inflight.delete(actionKey)
          notifyToolActionChanged()
          busyRef.current = false
          setBusy(false)
          void loadStatus(true)
        }
      }

      async function act(row, verb) {
        if (busyRef.current || !row || !row.id) return
        await runToolAction(`/ctf-tools ${verb} ${row.id}`)
      }

      /** 一键安装（2026-11-24 用户令）：点一下 → 新开**一个**对话，把全部
       *  未安装工具的安装请求一次性交给该对话的 agent 按清单串行装完。 */
      async function installAll() {
        if (busyRef.current) return
        await runToolAction('/ctf-tools install-all')
      }

      if (status === 'loading' && rows === null) {
        return h('div', { className: 'ctfp-note ctfp-note--loading', role: 'status' }, t('loadingState'))
      }
      return h(
        'section',
        { className: 'ctfp-section' },
        h('h2', null, t('toolsTitle')),
        h('p', { className: 'ctfp-sub', style: { marginBottom: '8px' } }, t('toolsSub')),
        h(
          'div',
          { className: 'ctfp-toolbar' }, [
          h(
            'button', {
              className: 'ctfp-btn',
              type: 'button',
              onClick: () => { void loadStatus(true) },
              disabled: busy,
            }, busy ? t('toolsBusy') : t('toolsStatus'),
          ),
          h(
            'button', {
              className: 'ctfp-btn',
              type: 'button',
              onClick: () => { void installAll() },
              disabled: busy,
              title: t('toolsInstallAllHint'),
            }, busy ? t('toolsBusy') : (missingCount > 0 ? t('toolsInstallAllCount', { n: missingCount }) : t('toolsInstallAll')),
          ),
          rows ? h('span', { className: 'ctfp-catcount' }, String(rows.length)) : null,
        ]),
        status === 'error'
          ? h('div', { className: 'ctfp-note', role: 'alert' }, [
              h('div', null, t('errorState')),
              h('button', {
                className: 'ctfp-btn', style: { marginLeft: '10px' }, type: 'button',
                onClick: () => { void loadStatus(true) },
              }, t('retry')),
            ])
          : null,
        (msg || msgKind)
          ? h('div', {
              className: msgKind === 'ok' ? 'ctfc-status ctfc-status--ok' : 'ctfc-status ctfc-status--bad',
              role: msgKind === 'ok' ? 'status' : 'alert',
            }, h('span', null, msg))
          : null,
        rows && rows.length === 0
          ? h('div', { className: 'ctfp-empty' }, t('toolsAllOk'))
          : null,
        rows && rows.length > 0
          ? h('div', { className: 'ctfp-tools' }, [
              h(
                'div',
                { className: 'ctfp-toolhead' }, [
                  h('span', { className: 'ctfp-toolname' }, t('toolColName')),
                  h('span', { className: 'ctfp-toolkind' }, t('toolColKind')),
                  h('span', { className: 'ctfp-toolstate' }, t('toolColState')),
                  h('span', { style: { marginLeft: 'auto' } }, t('toolColActs')),
                ],
              ),
              rows.map((row) =>
                h(
                  'div',
                  { key: `tool-${row.id || row.name || '?'}`, className: 'ctfp-toolrow' }, [
                    h('b', { className: 'ctfp-toolname' }, row.name || row.id || '?'),
                    h('span', { className: 'ctfp-badge' }, toolsKindLabel(t, row.kind)),
                    h(
                      'span', { className: 'ctfp-toolstate' + (row.ok ? ' ctfp-toolstate--ok' : ' ctfp-toolstate--off') }, [
                        h('span', { className: 'ctfp-dot ' + (row.ok ? 'ctfp-dot--ok' : 'ctfp-dot--off') }),
                        h('span', null, row.ok ? t('toolsStOk') : t('toolsStMissing')),
                      ]),
                    h(
                      'span',
                      { style: { marginLeft: 'auto', display: 'flex', gap: '6px' } }, [
                      h('button', {
                        className: 'ctfp-btn',
                        type: 'button',
                        disabled: busy || row.kind === 'mcp',
                        onClick: () => { void act(row, 'install') },
                        title: row.kind === 'mcp' ? t('kindMcp') : undefined,
                      }, t('toolsActInstall')),
                      h('button', {
                        className: 'ctfp-btn',
                        type: 'button',
                        disabled: busy || !row.ok,
                        onClick: () => { void act(row, 'update') },
                      }, t('toolsActUpdate')),
                      h('button', {
                        className: 'ctfp-btn',
                        type: 'button',
                        disabled: busy || !row.ok || row.kind === 'mcp',
                        onClick: () => { void act(row, 'uninstall') },
                      }, t('toolsActUninstall')),
                    ]),
                    row.detail
                      ? h('div', { className: 'ctfp-tooldetail' }, sanitizeToolDetail(row.detail))
                      : null,
                  ],
                ),
              ),
            ])
          : null,
      )
    }

    /* ============================================================
     * 插件装配（registry：slots + locale + remote + remote.commands）
     * ============================================================ */

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'sessions', 'workspaces'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        // 捕获绑定翻译器：props.t 缺位（未注入场景）时组件仍能取到文案。
        boundTranslator = t
        // 语言哨兵：taxonomy 双语 label（领域/题型显示名）按它选 zh/en。
        const _probe = String(t('panelLangProbe') || 'zh')
        if (_probe === 'en' || _probe === 'zh') currentPanelLang = _probe

        ctx.effect(
          () => ctx.locale.register(NS, DICTS8),
          'dsh-ctfpilot: dictionaries',
        )

        ctx.effect(() => {
          // —— Feature 1：侧栏全局面板 ——
          const stopPanelIcon = ctx.slots.inject(
            'sidebar.panellist',
            () =>
              ctx.slots.register({
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 90,
                label: () => t('sidePanelLabel'),
                locale: NS,
              }, CtfpilotPanelIcon),
          )
          const stopMainPanel = ctx.slots.inject(
            'main',
            () =>
              ctx.slots.register({
                name: 'main',
                key: PANEL_ID,
                locale: NS,
              }, CtfpilotPanel),
          )

          // 捕获 uiWorkspace / workspaces 服务（跳转会话 / 目录选择 /
          // 新建工作区注册）；缺失时「开始解题」表单降级为当前会话并显式提示。
          try {
            const uiws = ctx.uiWorkspace || (ctx.get ? ctx.get('uiWorkspace') : null)
            if (uiws) uiWorkspaceHolder = uiws
            const wssvc = ctx.workspaces || (ctx.get ? ctx.get('workspaces') : null)
            if (wssvc) workspacesHolder = wssvc
            const ss = ctx.sessions || (ctx.get ? ctx.get('sessions') : null)
            if (ss) sessionsHolder = ss
          } catch (_e) { /* 无此服务：表单走降级路径 */ }

          return () => {
            stopPanelIcon()
            stopMainPanel()
            currentSessionId = ''
            uiWorkspaceHolder = null
            workspacesHolder = null
            sessionsHolder = null
          }
        }, 'dsh-ctfpilot: registrations')
      },
    }
  },
})
