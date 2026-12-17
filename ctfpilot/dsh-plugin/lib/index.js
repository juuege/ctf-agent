// dsh-ctfpilot: bridge the CTFPilot Python engine as a model-facing DSH tool.
// Engine: https://github.com/juuege/ctf-agent (ctfpilot/CTFPilot-v0.1), pure stdlib, offline.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync, readdirSync, cpSync, renameSync } from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'

//#region error log（2026-11-19 用户令：删光吞错降级，异常必须落盘）
// 所有命令错误的双通道之一：error 上屏之外，同时追加到
// <engineDir>/ctfpilot-errors.log（不可写时退 os.tmpdir()）。查看：/ctf-logs。
const ERROR_LOG_NAME = 'ctfpilot-errors.log'
/** 插件版本（doctor / ops 日志用；读不到不影响主流程）。 */
const PLUGIN_VERSION = (() => {
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version || ''
  } catch { return '' }
})()

/** 日志轮转：超过上限才轮转一代（.1），失败不阻断写入。 */
function rotateLogIfNeeded(file, maxBytes) {
  try {
    if (statSync(file).size <= maxBytes) return
    try { rmSync(file + '.1', { force: true }) } catch { /* 覆盖旧备份失败也继续 */ }
    try { renameSync(file, file + '.1') } catch { /* 不可轮转则继续追加 */ }
  } catch { /* 文件不存在 = 首次写 */ }
}

/** 追加一条异常日志；返回实际写入路径（失败返回 ''）。 */
function writeErrorLog(dir, entry) {
  const line = `[${new Date().toISOString()}] [${entry.source}]${entry.rid ? ` rid=${entry.rid}` : ''} via=${entry.via} :: ${entry.message}\n${entry.stack ? entry.stack.slice(0, 800) + '\n' : ''}`
  const candidates = [dir && path.join(dir, ERROR_LOG_NAME), path.join(os.tmpdir(), ERROR_LOG_NAME)].filter(Boolean)
  for (const file of candidates) {
    try {
      rotateLogIfNeeded(file, 2 * 1024 * 1024)
      appendFileSync(file, line, 'utf8')
      return file
    } catch { /* 换下一个候选路径 */ }
  }
  return ''
}

/** 统一异常记录：命令包装层与 solve-start 等主动报错处都走这里。 */
function logError(dir, source, err, via, extra = '', rid = '') {
  const e = err instanceof Error ? err : new Error(String((err && err.message) || err || '(no error object)'))
  try { writeErrorLog(dir, { source, rid, via: via || 'unknown', message: (extra ? extra + ' | ' : '') + e.message, stack: String(e.stack || '') }) } catch { /* 日志自身失败不掩盖原错误 */ }
}

// 结构化运维日志（2026-11-26 用户令：方便 AI 运维）：JSONL 一行一事件，
// 记录命令名、通道（command/gateway）、耗时、结果与 rid；错误仍双写
// ctfpilot-errors.log（人读）+ ops 日志（机读）。轮转 4MB 保留一代 .1。
const OPS_LOG_NAME = 'ctfpilot-ops.log'

function writeOpsLog(dir, entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...entry })
  const candidates = [dir && path.join(dir, OPS_LOG_NAME), path.join(os.tmpdir(), OPS_LOG_NAME)].filter(Boolean)
  for (const file of candidates) {
    try {
      rotateLogIfNeeded(file, 4 * 1024 * 1024)
      appendFileSync(file, line + '\n', 'utf8')
      return file
    } catch { /* 换下一个候选路径 */ }
  }
  return ''
}

/** 读 JSONL 日志尾部 N 条（解析失败的行保留为 {raw}，不丢证据）。 */
function readJsonlTail(file, n = 20) {
  return tailLogLines(file, n).map((line) => {
    try { return JSON.parse(line) } catch { return { raw: line } }
  })
}

/** 诊断号：把「面板看到的一条错误」与「日志里的同一次调用」对上号。 */
let opSeq = 0
function nextRid(prefix = 'req') {
  opSeq = (opSeq + 1) % 1_000_000
  return `${prefix}-${Date.now().toString(36)}-${opSeq.toString(36)}`
}

/** 高频轮询命令：成功不写 ops 日志（防刷盘），失败/慢调用照记。 */
  const OPS_QUIET = new Set(['ctf-solving-state', 'ctf-redrill-status', 'ctf-dashboard', 'ctf-challenge-detail', 'ctf-lesson-detail'])
//#endregion

//#region redrill ops log（2026-11-26 用户令：交付可运维，关键事件留痕）
// 分工：引擎侧 <memory>/redrill-ops.log 由 ctfpilot.py::do_redrill 统一收口
// （每个动作 start→ok/error + 耗时，flag 只记 sha8）；这里补 Host 侧链路
// （workspace 解析 / resume 语义 / staging / 预设切换 / 注入结果）——排查
// 「点按钮无反应」类问题靠两份日志对照。JSONL 追加，2MB 轮转保留一代 .1。
const REDRILL_HOST_LOG = 'redrill-host.log'

function redrillHostLog(dir, source, event, detail) {
  const entry = { ts: new Date().toISOString(), source, event }
  if (detail !== undefined) entry.detail = detail
  const file = path.join(dir || '.', REDRILL_HOST_LOG)
  try {
    rotateLogIfNeeded(file, 2 * 1024 * 1024)
    appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8')
    return file
  } catch { return '' }
}

/** 读文本日志尾部 N 行（diag 用；文件缺失/不可读返回空数组）。 */
function tailLogLines(file, n = 15) {
  try {
    if (!existsSync(file)) return []
    const text = readFileSync(file, 'utf8').trimEnd()
    return text ? text.split('\n').slice(-n) : []
  } catch { return [] }
}
//#endregion

//#region config
const Config = z.object({
  python: z.string().default(''),
  engineDir: z.string().default(''),
  timeoutSeconds: z.number().step(1).min(30).max(3600).default(300),
  maxOutputChars: z.number().step(1).min(1000).max(100000).default(8000),
  ablationCallBudget: z.number().step(1).min(1).max(64).default(8),
  ablationWallSeconds: z.number().step(1).min(1).max(3600).default(600),
  ablationMaxTokens: z.number().step(1).min(1024).max(131072).default(16384),
  solveCallBudget: z.number().step(1).min(1).max(256).default(64),
  solveWallSeconds: z.number().step(1).min(30).max(7200).default(1800),
  solveRepeatLimit: z.number().step(1).min(2).max(12).default(3),
})

const name = 'ctfpilot'
// 'agentPresets' 必须声明（2026-11-19 18:42 ctfpilot-errors.log 实锤：cordis 服务
// 属性访问要求 inject 先行，未声明时直接 throw
// "cannot get property \"agentPresets\" without inject"——宿主组合必含该服务，
// 官方 @deepseek-ai/dsh-agent-preset 声明行同款硬依赖写法）。
// webServer / connection / connection.authentication / agents / sessions 不进静态声明：
// 它们只服务 HTTP 数据网关（2026-11-20），非 Web profile 缺服务时经运行时
// ctx.inject 自然不挂载，命令通道照常可用——官方 client-connection 的同款动态注入写法。
const inject = ['tools', 'sessionProjections', 'commands', 'agentPresets']
//#endregion

//#region command mapping
const COMMANDS = ['solve', 'recall', 'learn-writeup', 'rebuild-knowledge', 'eval-retrieval', 'stats', 'selftest', 'fixations', 'dashboard', 'bench-pull', 'eval-suite', 'evidence-verify', 'rsi', 'arena', 'research']

/** 会写引擎账本（trajectories.sqlite）的子命令：成功返回后主动作废看板快照。
 *  原则宁可多作废不失新鲜——作废只是下次读取重查（约 1.8s），不作废则是陈旧数据。 */
const WRITE_COMMANDS = new Set(['solve', 'learn-writeup', 'rebuild-knowledge', 'eval-retrieval', 'rsi', 'arena', 'bench-pull'])

//#region 签名缓存层（通用）
/* 通用签名缓存：失效由数据源签名驱动（官方 session-projection-cache 模式）——
 * 数据源文件不变 → 缓存永远有效；任何写入改文件 mtime+size → 签名变 → 立即失效。
 * Host 常驻：缓存跨 UI 重启存活。写命令成功后 cacheDel 主动作废是双保险
 * （消除同毫秒 mtime 粒度碰撞的极小概率陈旧窗口）。
 * 条目软上限 300：超出删最旧（Map 迭代序=插入序），防 challenge-detail 按题
 * 缓存无限增长。 */
const SIGNED_CACHE_MAX = 300
const signedCache = new Map() // key → { sig, value }

/** 单文件签名：mtimeMs+size。文件不存在返回 '∅'（合法状态——首次写入会
 *  创建文件，签名随之变化自动失效；不再因缺文件全盘禁缓存）。 */
function fileSig(p) {
  try { const st = statSync(p); return `${st.mtimeMs}|${st.size}` } catch { return '\u2205' }
}

/** 目录递归签名（限深 4 层、限 200 文件）：任一文件增删改即变。
 *  排除 __pycache__ 与点开头项；空目录返回 'empty'；不可读返回 null。 */
function dirSigDeep(dir) {
  const parts = []
  try {
    const walk = (d, depth) => {
      if (depth > 4 || parts.length > 200) return
      let entries
      try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (e.name === '__pycache__' || e.name.startsWith('.')) continue
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p, depth + 1)
        // fileSig 不可读时返回 '∅'（合法状态），不再做恒真判断。
        else parts.push(`${e.name}:${fileSig(p)}`)
      }
    }
    walk(dir, 0)
  } catch { return null }
  if (parts.length === 0) return 'empty'
  return parts.join('|')
}

/** 读缓存：签名相同返回缓存值，否则 undefined（MISS）；sig=null 一律 MISS。 */
function cacheGet(key, sig) {
  if (sig === null || sig === undefined) return undefined
  const cur = signedCache.get(key)
  return cur && cur.sig === sig ? cur.value : undefined
}

/** 写缓存（软上限：新 key 且超上限时删最旧条目）。 */
function cacheSet(key, sig, value) {
  if (sig === null || sig === undefined) return
  if (!signedCache.has(key) && signedCache.size >= SIGNED_CACHE_MAX) {
    const oldest = signedCache.keys().next().value
    if (oldest !== undefined) signedCache.delete(oldest)
  }
  signedCache.set(key, { sig, value })
}

/** 主动作废（写命令成功后调用；签名失效是主通道，这是双保险）。 */
function cacheDel(key) { signedCache.delete(key) }

/** 账本签名（dashboard / challenge-detail / stats 共用数据源）。 */
function ledgerSig(dir) {
  const db = process.env.CTFPILOT_DB
    ? path.resolve(dir, process.env.CTFPILOT_DB)
    : path.join(dir, 'memory', 'trajectories.sqlite')
  return fileSig(db)
}

/** arena 数据源签名：registry.json 的内容签名（剥离 updated 字段——引擎 stats
 *  每次跑都回写 registry 刷 updated，mtime 签名永不命中；剥离后内容不变即命中，
 *  真实变更（register 加题 / record 改档位）才失效）+ attempts.jsonl 的 mtime 签名
 *  （stats 不写它，只在 record 时追加）。读/解析失败退 '∅'（文件损坏修好后
 *  签名自然变化失效）。 */
function arenaSig(dir) {
  const d = path.join(dir, 'skills', 'arena')
  let regSig = '\u2205'
  try {
    const reg = JSON.parse(readFileSync(path.join(d, 'registry.json'), 'utf8'))
    delete reg.updated
    regSig = JSON.stringify(reg)
  } catch { /* registry 缺失/损坏：'∅' 签名，真跑成功仍可缓存 */ }
  return `${regSig}|${fileSig(path.join(d, 'attempts.jsonl'))}`
}

/** rsi 数据源签名：skills/rsi 下 ledger/proposals + version-chain（rsi.py 实锤
 *  LEDGER_DIR='skills/rsi'，链在 skills/arena/state/version-chain.jsonl）。 */
function rsiSig(dir) {
  const d = path.join(dir, 'skills', 'rsi')
  return [
    fileSig(path.join(d, 'ledger.json')),
    fileSig(path.join(d, 'proposals.jsonl')),
    fileSig(path.join(dir, 'skills', 'arena', 'state', 'version-chain.jsonl')),
  ].join('|')
}

/** research 数据源签名：queue.jsonl + topics/ 递归。 */
function researchSig(dir) {
  const d = path.join(dir, 'skills', 'research')
  return `${fileSig(path.join(d, 'queue.jsonl'))}|${dirSigDeep(path.join(d, 'topics'))}`
}
//#endregion

function buildArgs(args, runId = '') {
  switch (args.command) {
    case 'solve': {
      const argv = ['solve', args.challenge]
      if (args.mode) argv.push('--mode', args.mode)
      if (args.write_trace) argv.push('--write-trace')
      if (args.flag_regex) argv.push('--flag-regex', args.flag_regex)
      // Every Host solve emits a unique physical result file.  Direct CLI
      // callers retain the legacy fixed sidecar when no run id is supplied.
      argv.push('--json')
      if (runId) argv.push('--run-id', runId)
      return argv
    }
    case 'recall': {
      const argv = ['recall']
      if (args.category) argv.push('--category', args.category)
      if (args.query) argv.push('--query', args.query)
      return argv
    }
    case 'learn-writeup':
      return ['learn-writeup', args.writeup, ...(args.name ? ['--name', args.name] : [])]
    case 'rebuild-knowledge':
      return ['rebuild-knowledge', args.writeups_dir, ...(args.dry_run ? ['--dry-run'] : [])]
    case 'eval-retrieval':
      return ['eval-retrieval', ...(args.writeups_dir ? [args.writeups_dir] : []), ...(args.save_baseline ? ['--save-baseline'] : [])]
    case 'fixations':
      return ['fixations', ...(typeof args.min === 'number' ? ['--min', String(args.min)] : [])]
    case 'dashboard':
      return ['dashboard', ...(args.out_html ? ['--out', args.out_html] : [])]
    case 'bench-pull': {
      const argv = ['bench-pull']
      if (args.source) argv.push('--source', args.source)
      if (args.pool) argv.push('--pool', args.pool)
      if (args.dest) argv.push('--dest', args.dest)
      if (args.tag) argv.push('--tag', args.tag)
      return argv
    }
    case 'eval-suite': {
      const argv = ['eval-suite']
      if (args.save_baseline) argv.push('--save-baseline')
      if (args.evidence_out) argv.push('--evidence-out', args.evidence_out)
      return argv
    }
    case 'evidence-verify':
      return ['evidence-verify', args.record, ...(args.hash_only ? ['--hash-only'] : [])]
    case 'rsi': {
      const argv = ['rsi', args.action || 'cycle']
      if (args.pid) argv.push(args.pid)
      if (args.status) argv.push('--status', args.status)
      if (args.note) argv.push('--note', args.note)
      if (typeof args.limit === 'number') argv.push('--limit', String(args.limit))
      return argv
    }
    case 'arena': {
      const argv = ['arena', args.action || 'stats']
      if (args.name) argv.push('--name', args.name)
      if (args.category) argv.push('--category', args.category)
      if (args.source) argv.push('--source', args.source)
      if (args.tier) argv.push('--tier', args.tier)
      if (args.dest) argv.push('--dest', args.dest)
      if (args.fail) argv.push('--fail')
      if (args.fast) argv.push('--fast')
      return argv
    }
    case 'research': {
      const argv = ['research', args.action || 'list']
      if (args.topic) argv.push(args.topic)
      if (args.category) argv.push('--category', args.category)
      if (args.source) argv.push('--source', args.source)
      if (args.pointer) argv.push('--pointer', args.pointer)
      if (args.kind && args.kind !== 'local-file') argv.push('--kind', args.kind)
      if (args.status) argv.push('--status', args.status)
      if (typeof args.limit === 'number') argv.push('--limit', String(args.limit))
      return argv
    }
    default:
      return [args.command]
  }
}
//#endregion

//#region engine resolution
const pluginDir = path.dirname(fileURLToPath(import.meta.url))

// 引擎发现顺序（2026-11-26 交付级整改：随包引擎优先，sibling 仅作开发兜底）：
//   1) config.engineDir（显式；失效时大声告警后继续自动探测，不拦死面板）
//   2) CTFPILOT_HOME 环境变量
//   3) <plugin>/engine —— 随包分发（npm / GitHub zip / DSH 插件目录 都是这一种）
//   4) <plugin>/.. —— 仓库布局：ctfpilot/ 本身就是引擎根（package.json 的
//      repository.directory = ctfpilot/dsh-plugin）
//   5) <plugin>/../CTFPilot-v0.1 · <plugin>/../../CTFPilot-v0.1 —— 开发/工作区布局
const ENGINE_CANDIDATES = [
  () => process.env.CTFPILOT_HOME,
  () => path.resolve(pluginDir, '..', 'engine'),                    // bundled (published)
  () => path.resolve(pluginDir, '..', '..'),                        // repo: ctfpilot/ is engine root
  () => path.resolve(pluginDir, '..', 'CTFPilot-v0.1'),             // dev sibling
  () => path.resolve(pluginDir, '..', '..', 'CTFPilot-v0.1'),       // workspace sibling
]

const isEngineDir = (p) => Boolean(p) && existsSync(path.join(p, 'ctfpilot.py'))

/** 默认引擎路径缓存：Host 常驻，每次命令/网关请求都 stat 多个候选路径
 *  是纯重复 IO；env 或插件位置变化时自动失效（key 对齐探测输入）。
 *  显式配置每次校验，但校验失败只告警一次（按配置值去重）——历史事故：
 *  cordis.patch.yml 带作者机绝对路径，他机整块面板直接不可用。 */
let engineResolveCache = { key: '', dir: '' }
let badConfiguredWarned = ''
function resolveEngine(configured) {
  if (configured) {
    const p = path.isAbsolute(configured) ? path.resolve(configured) : path.resolve(pluginDir, configured)
    if (isEngineDir(p)) return p
    if (badConfiguredWarned !== configured) {
      badConfiguredWarned = configured
      // 不静默、不拦死：stderr 进 DSH 启动日志，doctor 会显示最终解析目录。
      try {
        console.error(`[ctfpilot] config.engineDir=${p} has no ctfpilot.py; falling back to auto-discovery`)
      } catch (_e) { /* console 不可用 */ }
    }
  }
  const key = `${process.env.CTFPILOT_HOME || ''}|${pluginDir}`
  if (!configured && engineResolveCache.key === key && engineResolveCache.dir) return engineResolveCache.dir
  const tried = []
  for (const candidate of ENGINE_CANDIDATES) {
    const p = candidate()
    if (!p) continue
    tried.push(p)
    if (isEngineDir(p)) {
      if (!configured) engineResolveCache = { key, dir: p }
      return p
    }
  }
  throw new Error(`CTFPilot engine not found. Looked in: ${tried.join(' | ')}. The published package bundles engine/ (reinstall if deleted), or clone juuege/ctf-agent, or set config.engineDir to a directory containing ctfpilot.py.`)
}

// ---------------------------------------------------------------
// Python 解释器候选链（2026-12-01 交付级整改）。实锤事故：本机 PATH 上只有
// Microsoft Store 执行别名（假 python）、py launcher 未装、机器无独立 Python，
// 11-27 起 Host 进程内所有引擎命令全灭，用户解题成功后点记录卡片才第一次
// 撞见——「解出→记账」链路的最后一步在无 Python 环境上必炸。候选面从
// 「PATH 名 ×5」扩为四层：
//   ① CTFPILOT_PYTHON（显式契约，优先）
//   ② PATH 上的 python3 / python3.1x / python（用户已有环境的尊重基线）
//   ③ Windows 默认安装目录（装了但未进 PATH / 常驻进程 PATH 是启动快照）
//   ④ 宿主应用自带 runtime（TeleAgent 携带 CPython，存在才用，不写死路径）
// py launcher 与失败诊断/负缓存在 resolvePython 侧（见下）。
// ---------------------------------------------------------------
/** ③ Windows 官方安装器默认落点：per-user 的 %LOCALAPPDATA%\Programs\Python\
 *  与 all-users 的 %ProgramFiles%\Python\，版本 3.13→3.9 从高到低。 */
function wellKnownPythonCandidates() {
  if (process.platform !== 'win32') return []
  const out = []
  const roots = []
  if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'))
  if (process.env.ProgramFiles) roots.push(path.join(process.env.ProgramFiles, 'Python'))
  for (const root of roots) {
    for (let minor = 13; minor >= 9; minor--) out.push(path.join(root, `Python3${minor}`, 'python.exe'))
  }
  return out
}
/** ④ 宿主自带 runtime（启发式，存在才用；相对 home 拼接，他人机器不存在的
 *  路径在这层只是安静地被 existsSync 淘汰，零硬编码）：
 *  - TeleAgent 桌面版：<home>/.local/share/TeleAgent/runtimes/python（CPython 3.12）
 *  - DSH CLI runtime：<home>/.dsh/dsh-runtimes/<runtime>/dependencies/python
 *    （2026-12-01 实测存在 Python 3.12.14；目录名按 glob 扫一层，不锁死
 *    runtime 命名），与 TeleAgent/DSH 同机共存的用户零安装即满足引擎依赖。
 *  不信任宿主 runtime 的用户可用 CTFPILOT_PYTHON / config.python 覆盖
 *  （①层永久优先）。 */
function hostRuntimePythonCandidates() {
  const out = [path.join(os.homedir(), '.local', 'share', 'TeleAgent', 'runtimes', 'python', 'python.exe')]
  try {
    const base = path.join(os.homedir(), '.dsh', 'dsh-runtimes')
    if (existsSync(base)) {
      for (const entry of readdirSync(base)) {
        const p = path.join(base, entry, 'dependencies', 'python', 'python.exe')
        if (existsSync(p)) out.push(p)
      }
    }
  } catch { /* 目录不可读时候选面收敛到 TeleAgent 层 */ }
  return out
}
/** ⑤ 随包 vendored Python（2026-12-01 交付级完整态）：官方 embeddable
 *  package（PSF 协议允许再分发，zip 解压即用、零安装零写系统），位于
 *  <plugin>/runtime/python-embed/。这是「别人从 GitHub 下载、机器一台裸
 *  Windows、什么都没装」时的最终兜底——实测（2026-12-01）：._pth 嵌入模式
 *  下引擎全链（sqlite 读/写、dashboard 聚合、record-win 落账）全部通过，
 *  引擎自身第 34 行 sys.path.insert 已自适配。排序放最末：机器上任何真实
 *  Python（用户自己装的）优先，vendored 只兜「什么都没有」的绝境。
 *  arm64 Windows 暂未随包（Electron/DSH 生态当前 amd64 为主），arm64 用户
 *  由①~⑤层与诊断/一键安装兜住。 */
function vendoredPythonCandidates() {
  if (process.platform !== 'win32') return []
  return [path.resolve(pluginDir, '..', 'runtime', 'python-embed', 'python.exe')]
}
const PYTHON_CANDIDATES = () => {
  const list = []
  if (process.env.CTFPILOT_PYTHON) list.push(process.env.CTFPILOT_PYTHON)
  list.push('python3', 'python3.12', 'python3.11', 'python3.10', 'python')
  list.push(...wellKnownPythonCandidates(), ...hostRuntimePythonCandidates(), ...vendoredPythonCandidates())
  return list.filter((x) => typeof x === 'string')
}
//#endregion

//#region result parsing (engine stdout convention: "[result] SOLVED in Xs" / "FLAG: ...")
const RESULT_LINE = /^\[result\]\s+(SOLVED|NOT SOLVED)(?:\s+in\s+([0-9.]+)s)?/m
const FLAG_LINE = /\[result\]\s+FLAG:\s*(\S+)/

// ---------- structured timeline extraction ----------
// Engine log format:
//   [triage] scanning <dir>
//   [triage] category=<cat> confidence=<N.NN>
//      [<cat>] <evidence>
//   [fast] running offline detectors...
//   <detector>: <detail> -> flag{...}        (or just: <detail>)
//   [deep] entering hypothesis loop...
//   [deep] step N: <strategy>
//   <action> -> <err_class> | <head_text>
//   [deep] FLAG FOUND at step N via <strategy>

const TRIAGE_LINE = /\[triage\]\s+category=(\w+)\s+confidence=([\d.]+)/
// Machine-readable summary emitted by the engine after every solve:
//   [meta] {"category":"crypto","confidence":0.87,"evidence":[...],
//           "steps":[{"phase":"fast","name":"base64","detail":"...","success":false}, ...]}
const META_LINE = /^\[meta\]\s+(\{.*\})\s*$/m

/**
 * Parse steps from the engine's machine-readable [meta] line.
 * Falls back to None so the caller can degrade gracefully.
 */
function parseMetaSteps(metaJson) {
  try {
    const m = JSON.parse(metaJson)
    const steps = Array.isArray(m.steps) ? m.steps : []
    return {
      category: typeof m.category === 'string' ? m.category : '',
      confidence: typeof m.confidence === 'number' ? m.confidence : 0,
      evidence: Array.isArray(m.evidence) ? m.evidence.map(t => String(t)) : [],
      steps: steps.map(s => ({
        phase: String(s.phase || ''),
        name: String(s.name || ''),
        detail: String(s.detail || ''),
        success: !!s.success,
        step: 0,
        result: s.success ? 'success' : 'failed',
        error_class: '',
      })),
    }
  } catch {
    return null
  }
}
const EVIDENCE_LINE = /^   \[([\w-]+)\] (.+)$/
const FAST_DETECTOR_LINE = /^(\S+):\s*(.+?)(?:\s*->\s*(flag\{[^}]+\}|FLAG:\S+))?\s*$/
const DEEP_STEP_LINE = /\[deep\]\s+step\s+(\d+):\s*(.+)$/
const DEEP_FOUND_LINE = /\[deep\]\s+FLAG FOUND at step (\d+) via (.+)$/

/**
 * Parse the full engine stdout into a structured result object.
 *
 * Extracts:
 *  - triage: category, confidence, evidence[]
 *  - fastPath: per-detector attempt results
 *  - deepLoop: per-step strategy + outcome
 *  - overall: solved, flag, elapsed
 */
function parseEngineResult(stdout) {
  const output = String(stdout || '')
  const result = {
    command: null, solved: false, flag: '', elapsed: '',
    summary: '', output,
    // NEW: structured metadata for UI consumption
    category: '',
    confidence: 0,
    evidence: [],
    steps: [],       // timeline of every phase/detector/step
  }

  // 一次 split 复用给 fallback 解析与 summary；原实现最多 split 三次
  // （evidence / fast 段 / deep 段 / summary），长 stdout 上是纯重复扫描。
  const lines = output.split('\n')

  // --- preferred source: engine's machine-readable [meta] line ---
  const mm = META_LINE.exec(output)
  if (mm) {
    const parsed = parseMetaSteps(mm[1])
    if (parsed) {
      result.category = parsed.category
      result.confidence = parsed.confidence
      result.evidence = parsed.evidence
      result.steps = parsed.steps
    }
  } else {
    // --- fallback: regex over the human-readable log ---
    const tm = TRIAGE_LINE.exec(output)
    if (tm) {
      result.category = tm[1]
      result.confidence = parseFloat(tm[2])
    }

    let fastEnd = lines.length
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('[deep]')) { fastEnd = i; break }
    }

    let inEvidence = false
    for (const line of lines) {
      if (line.startsWith('[triage]')) { inEvidence = true; continue }
      if (line.startsWith('[')) { inEvidence = false; continue }
      if (inEvidence) {
        const em = EVIDENCE_LINE.exec(line)
        if (em) result.evidence.push({ tag: em[1], text: em[2] })
      }
    }

    for (let i = 0; i < fastEnd; i++) {
      const fl = lines[i]
      if (!fl || fl.startsWith('[') || fl.startsWith('   ') || fl.startsWith('==')) continue
      const fm = FAST_DETECTOR_LINE.exec(fl)
      if (!fm) continue
      const found = fm[2] ? (fm[0].includes('->') && fm[0].includes('flag')) : false
      const flagMatch = /(flag\{[^}]+\}|FLAG:\S+)/i.exec(fm[0])
      result.steps.push({
        phase: 'fast', name: fm[1], detail: fm[2],
        success: !!found, flag: flagMatch ? flagMatch[1].replace(/^FLAG:\s*/, '') : '',
        time: '',
      })
    }

    let currentStep = null
    for (const dl of lines) {
      const dsm = DEEP_STEP_LINE.exec(dl)
      if (dsm) {
        currentStep = { phase: 'deep', step: parseInt(dsm[1]), strategy: dsm[2], result: 'pending' }
        result.steps.push(currentStep)
        continue
      }
      const dfm = DEEP_FOUND_LINE.exec(dl)
      if (dfm && currentStep) {
        currentStep.result = 'solved'
        currentStep.success = true
        break
      }
      if (currentStep && dl.trim() && !dl.startsWith('[')) {
        if (/->\s*(timeout|nonzero-exit|empty-output|sandbox-reject|no-result)/.test(dl)) {
          currentStep.result = 'failed'
          currentStep.errorClass = dl.match(/->\s*(\w[\w-]*)/)?.[1] || ''
        }
      }
    }
  }

  // --- final result ---
  const m = RESULT_LINE.exec(output)
  if (m) {
    result.solved = m[1] === 'SOLVED'
    result.elapsed = m[2] ?? ''
  }
  const f = FLAG_LINE.exec(output)
  if (f) result.flag = f[1]
  // Summary = last *meaningful* line; skip machine-readable [meta] lines.
  // 反向扫描代替 filter+reverse（后者复制整个行数组）。
  let last = ''
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].replace(/\r$/, '')
    // 原实现先 trimEnd 再 filter(Boolean)：末尾纯空白行不算 summary。
    if (l.trim() && !l.startsWith('[meta]')) { last = l; break }
  }
  result.summary = last ? last.slice(0, 300) : ''
  return result
}

function solveEvidencePath(challenge, runId) {
  return path.join(path.resolve(String(challenge || '')), `_ctfpilot_result.${runId}.json`)
}

function sameLocalPath(a, b) {
  const left = path.normalize(path.resolve(String(a || '')))
  const right = path.normalize(path.resolve(String(b || '')))
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

/** Read and authenticate one solve's physical result.  stdout is attacker/
 * wrapper-controllable and is deliberately not an input to this verdict. */
function readSolveEvidence(challenge, runId, expectedMode, exitCode) {
  const evidencePath = solveEvidencePath(challenge, runId)
  const fail = (message) => {
    throw new Error(`solve evidence ${message}`, { code: 'ERR_SOLVE_EVIDENCE' })
  }
  let raw = ''
  try {
    const st = statSync(evidencePath)
    if (!st.isFile()) fail(`is not a file: ${evidencePath}`)
    if (st.size > 1024 * 1024) fail(`exceeds 1 MiB: ${evidencePath}`)
    raw = readFileSync(evidencePath, 'utf8')
  } catch (err) {
    if (err && err.code === 'ERR_SOLVE_EVIDENCE') throw err
    fail(`missing or unreadable at ${evidencePath}: ${(err && err.message) || err}`)
  }
  let data
  try { data = JSON.parse(raw) } catch (err) {
    fail(`is invalid JSON at ${evidencePath}: ${(err && err.message) || err}`)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('must be a JSON object')
  if (data.schema_version !== 1) fail(`schema_version mismatch: ${JSON.stringify(data.schema_version)}`)
  if (data.run_id !== runId) fail(`run_id mismatch: expected ${runId}, got ${JSON.stringify(data.run_id)}`)
  if (typeof data.challenge_dir !== 'string' || !sameLocalPath(data.challenge_dir, challenge)) {
    fail(`challenge_dir mismatch: expected ${path.resolve(challenge)}, got ${JSON.stringify(data.challenge_dir)}`)
  }
  const mode = expectedMode || 'auto'
  if (data.mode !== mode) fail(`mode mismatch: expected ${mode}, got ${JSON.stringify(data.mode)}`)
  if (typeof data.solved !== 'boolean') fail('solved must be boolean')
  if (exitCode === 0 && data.solved !== true) fail('exit code 0 requires solved=true')
  if (exitCode === 1 && data.solved !== false) fail('exit code 1 requires solved=false')
  if (typeof data.flag !== 'string') fail('flag must be a string')
  if (data.solved) {
    if (!data.flag) fail('solved=true requires a non-empty flag')
    if (!data.provenance || data.provenance.status !== 'derived') {
      fail('provenance.status must be "derived" for solved=true')
    }
  } else if (data.flag) {
    fail('solved=false requires an empty flag')
  }
  if (typeof data.time_seconds !== 'number' || !Number.isFinite(data.time_seconds) || data.time_seconds < 0) {
    fail('time_seconds must be a finite non-negative number')
  }
  if (!Number.isInteger(data.attempts) || data.attempts < 0) fail('attempts must be a non-negative integer')
  return { data, evidencePath, challengeDir: path.resolve(challenge) }
}

function truncate(text, max) {
  const s = String(text || '')
  return s.length <= max ? s : s.slice(0, max) + `\n…[truncated ${s.length - max} chars]`
}

// 基础设施 traceback 的根因通常在最后一行。只保留开头会让 agent 盲试参数；
// 此处仅用于异常诊断，长度含截断标记，且始终保留末部落点。
function truncateDiagnostic(text, max) {
  const s = String(text || '')
  const limit = Math.max(80, Number(max) || 400)
  if (s.length <= limit) return s
  const marker = '\n…[middle truncated]…\n'
  const budget = Math.max(2, limit - marker.length)
  const headN = Math.floor(budget * 0.35)
  const tailN = budget - headN
  return s.slice(0, headN) + marker + s.slice(-tailN)
}
//#endregion

//#region subprocess bridge
function runEngine(argv, { python, engineDir, timeoutMs, maxOutputChars, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-X', 'utf8', 'ctfpilot.py', ...argv], {
      cwd: engineDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    let killed = false
    const onAbort = () => { killed = true; child.kill() }
    if (signal) {
      if (signal.aborted) { killed = true; child.kill() }
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = timeoutMs > 0 ? setTimeout(() => { if (!killed) { killed = true; child.kill() } }, timeoutMs) : null

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    // 不能再按事件数封顶（历史上 `if (chunks.length < 64)` 一满就丢后续输出，
    // 尾部 RESULT / module selftests 结论行会整段消失）。这里始终保留
    // "前 headN + 后 tailN" 两段，只对中间部分计数，内存有界且尾部可靠。
    // 截断标记本身也要占额度：head + 标记 + tail 必须 <= limit，否则下游
    // truncate(value.output, maxOutputChars) 会从头切掉尾部结论（实测丢 22 字符）。
    const limit = Number(maxOutputChars) || 8000
    const budget = Math.max(200, limit - 64)
    const headN = Math.floor(budget * 0.7)
    const tailN = budget - headN
    let head = ''
    let tail = ''
    let total = 0
    child.stdout.on('data', d => {
      total += d.length
      if (head.length < headN) head += d.slice(0, headN - head.length)
      tail = (tail + d).slice(-tailN)
    })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', err => {
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      reject(new Error(`failed to start engine "${python}": ${err.message}. Set config.python / CTFPILOT_PYTHON to a Python 3.10+ executable.`))
    })
    child.on('close', code => {
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      // 头尾拼接：总量未超限时把两段接回原文，超限时插入截断标记，
      // 大头在前、关键结论在后。
      let stdout
      if (total <= limit) {
        const headLen = Math.min(total, head.length)
        stdout = head + tail.slice(Math.max(0, tail.length - (total - headLen)))
      } else {
        stdout = `${head}\n…(截断 ${total - limit} 字符，尾部保留)…\n${tail}`
      }
      if (killed) {
        reject(new Error(`engine aborted (call cancelled or timeout > ${Math.round(timeoutMs / 1000)}s); partial stderr: ${truncate(stderr, 500)}`))
        return
      }
      resolve({ code, stdout, stderr })
    })
  })
}
//#endregion

// 正在解题状态镜像（界面 2 轮询源）：sessionProjections 折叠到新值时同步替换，
// /ctf-solving-state 直接序列化它返回（主面板拿不到 useProjection，需命令补齐）。
  let solvingState = { sessions: {} }
  /** ctfsolve 投影的注册 handle（官方 `await register()` 返回 {stateOf(session)}）：
   *  /ctf-solving-state 按 args 传入的 sid 列表逐个读该会话的真实状态。 */
  let solveProjHandle = null
  /** 运行时注入的官方服务（与网关同一次 ctx.inject）：sessions 按 id 取会话
   *  对象；agents.turnBoundaryOf(session) 读官方 turnBoundary 投影——
   *  openTurnStartSeq 非 null = 回合进行中，是 running 的权威信号。 */
  let liveSessions = null
  let liveAgents = null

//#region solve modes + flag scanning (interfaces 1 & 2)
// 模式即真实 agent 预设：cordis.patch.yml 的 preset-ctf-quick /
// preset-ctf-deep 各有 persona 与工具集；/ctf-solve-start 先经
// agentPresets 服务 select(agent, agentPreset) 切换 blank 会话预设，
// 再注入纯题面文本（切换失败即终止，不降级注入）。
  const PRESETS_BY_MODE = {
    quick: 'ctf-quick', deep: 'ctf-deep', redrill: 'ctf-redrill',
    // [ablation 2026-12-01] 消融工作流三个专职预设（cordis.patch.yml order 8/9/10）：
    // gen 生成知识候选 / evaluate 评审 / create 创造模式（万物皆可演进）。
    gen: 'ctf-gen', evaluate: 'ctf-evaluate', create: 'ctf-create',
  }

/** 取 agentPresets 服务。2026-11-19 18:42 实锤（ctfpilot-errors.log
 * via=throw）：cordis 服务属性访问要求插件 `inject` 列表先声明——
 * 未声明时 `ctx.agentPresets` 直接抛
 * `cannot get property "agentPresets" without inject`（历史上正是这个
 * 抛错被静默 catch 折叠成 false，谎称「会话锁定」）。修复分两层：
 * ① 模块级 inject 加 'agentPresets'（官方 @deepseek-ai/dsh-agent-preset
 *    声明行同款硬依赖，宿主组合必含该服务）；
 * ② 属性访问色 try 包裹（假 ctx / 无代理环境不炸），ctx.get/root 仍兜底。 */
function ctxServiceProperty(ctx, name) {
  try {
    const svc = ctx[name]
    return svc !== undefined ? svc : null
  } catch {
    return null
  }
}

function agentPresetsService(ctx) {
  if (!ctx) return null
  const direct = ctxServiceProperty(ctx, 'agentPresets')
  if (direct && typeof direct.select === 'function') return direct
  if (typeof ctx.get === 'function') {
    try {
      const svc = ctx.get('agentPresets')
      if (svc && typeof svc.select === 'function') return svc
    } catch { /* get 不做 inject 校验，但同样防御 */ }
  }
  if (ctx.root) {
    const rootDirect = ctxServiceProperty(ctx.root, 'agentPresets')
    if (rootDirect && typeof rootDirect.select === 'function') return rootDirect
    if (typeof ctx.root.get === 'function') {
      try {
        const svc = ctx.root.get('agentPresets')
        if (svc && typeof svc.select === 'function') return svc
      } catch { /* 防御 */ }
    }
  }
  return null
}

/** 把 blank 会话切到指定预设（select(agent, agentPreset)）。
 * 2026-11-19 实锤复盘：此前一切失败一律折叠成 false，调用方文案统一谎称
 * 「会话锁定」，把两类真实故障（preset 未注册 not-found、服务不可达
 * no-service）全部掩盖了。现在返回结构化结果，由调用方如实分类上屏。
 * reason 与官方 RemoteError code 对齐（asar 实装 AgentPresetRegistry：
 * agent-preset/locked | not-found | invalid）。 */
async function switchSolvePresetEx(ctx, agent, preset) {
  if (!agent) return { ok: false, reason: 'no-agent', detail: 'no live agent' }
  const svc = agentPresetsService(ctx)
  if (!svc) {
    return {
      ok: false, reason: 'no-service',
      detail: 'agentPresets 服务不可达（ctx/ctx.root 均未解析到该服务；宿主组合或版本不符）',
    }
  }
  try {
    await svc.select(agent, preset)
    return { ok: true, reason: 'ok', detail: '' }
  } catch (err) {
    const code = String((err && err.code) || '')
    const detail = String((err && err.message) || err).slice(0, 300)
    if (code === 'agent-preset/locked') return { ok: false, reason: 'locked', detail }
    if (code === 'agent-preset/not-found') return { ok: false, reason: 'not-found', detail }
    if (code === 'agent-preset/invalid') return { ok: false, reason: 'invalid', detail }
    return { ok: false, reason: 'error', detail: code ? `${code}: ${detail}` : detail }
  }
}

const MODES = {
  quick: { id: 'quick', label: '快解' },
  deep: { id: 'deep', label: '深度解析' },
}
function modeLabel(id) { const m = MODES[String(id || '')]; return m ? m.label : '深度解析' }

// Same shape as workflows/ctf-solve-pipeline.js FLAG_RE — text/CoT scanner.
// 只接收真实 brace 形式候选；明显占位文本不能进入可复制列表。
const FLAG_SCAN_RE = /\b(?:flag|FLAG|ctf|CTF|DASCTF|NSSCTF|SUCTF|hgame)\s*\{[^}\s]{3,256}\}/gi
const FLAG_PLACEHOLDER_RE = /^(?:x+|your[_-]?flag|flag[_-]?here|insert[_-]?(?:the[_-]?)?flag(?:[_-]?here)?|replace[_-]?me|placeholder|redacted|dummy|example|sample|test)$/i
function isPlausibleFlagCandidate(raw) {
  const value = String(raw || '').trim()
  const open = value.indexOf('{')
  const close = value.lastIndexOf('}')
  if (open < 0 || close <= open + 3) return false
  const body = value.slice(open + 1, close)
  // `flag{...}` / `flag{???}` / `flag{___}` 都是格式示例，不是候选。
  if (!/[A-Za-z0-9]/.test(body) || /^[.?*_-]+$/.test(body)) return false
  if (FLAG_PLACEHOLDER_RE.test(body)) return false
  return true
}
function scanFlags(text) {
  const src = String(text || '')
  if (src.indexOf('{') < 0) return []
  const out = []
  const seen = new Set()
  for (const m of src.matchAll(FLAG_SCAN_RE)) {
    const value = m[0]
    // flag 内容大小写敏感：原样保留、按精确值去重，不能 lowercase 合并。
    if (seen.has(value) || !isPlausibleFlagCandidate(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= 30) break
  }
  return out
}

/** 引号感知 tokenizer：返回 [{v, q}]（q=是否被引号包赛）。
 * 前端把含空格的值（题面/附件路径/分类）用双引号包裹发来，
 * 引号内的空白不切分、引号剥除。q 供上层区分「裸位置词」与「正文段」。 */
function shellSplitTokens(raw) {
  const out = []
  let cur = ''
  let curQuoted = false
  let quote = ''
  const src = String(raw || '')
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      curQuoted = true
    } else if (/\s/.test(ch)) {
      if (cur) { out.push({ v: cur, q: curQuoted }); cur = ''; curQuoted = false }
    } else {
      cur += ch
    }
  }
  if (cur) out.push({ v: cur, q: curQuoted })
  return out
}

// One tokenizer shared by /ctf-solve-start and its projection fold.
function parseSolveStartArgs(raw) {
  const parts = shellSplitTokens(raw)
  const out = { mode: '', name: '', url: '', category: '', target: '', attaches: [], text: [] }
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].v
    if (p === '--mode') { out.mode = String((parts[++i] || {}).v || ''); continue }
    if (p.startsWith('--mode=')) { out.mode = p.slice(7); continue }
    if (p === '--name') { out.name = String((parts[++i] || {}).v || ''); continue }
    if (p.startsWith('--name=')) { out.name = p.slice(7); continue }
    if (p === '--url') { out.url = String((parts[++i] || {}).v || ''); continue }
    if (p.startsWith('--url=')) { out.url = p.slice(6); continue }
    if (p === '--category') { out.category = String((parts[++i] || {}).v || ''); continue }
    if (p.startsWith('--category=')) { out.category = p.slice(11); continue }
    // --target 是旧命令与旧记录的兼容别名；新表单只发送 --url。
    // 两者同义，仅限用户已明确授权的目标；两个旧值不同时保留历史语义。
    if (p === '--target') { out.target = String((parts[++i] || {}).v || ''); continue }
    if (p.startsWith('--target=')) { out.target = p.slice(9); continue }
    if (p === '--attach') { out.attaches.push(String((parts[++i] || {}).v || '')); continue }
    if (p.startsWith('--attach=')) { out.attaches.push(p.slice(9)); continue }
    if (!p.startsWith('--')) {
      // 首个「未被引号包裹」的位置词是模式（input hint quick|deep 承诺，
      // 面板 buildStartCommand 同口径）：仅为引号内的正文永不误吞。
      if (out.mode === '' && out.text.length === 0 && !parts[i].q &&
          (p === 'quick' || p === 'deep')) {
        out.mode = p
        continue
      }
      out.text.push(p)
    }
  }
  // 题目网址与授权靶机地址是同义字段。旧命令可继续只传 --target；
  // 若旧数据同时给出两个不同值则原样保留，避免静默改写历史语义。
  if (!out.url && out.target) out.url = out.target
  if (!out.target && out.url) out.target = out.url
  // 词间单空格重组：shellSplitTokens 的引号感知保证含空格路径/词汇完整入列，
  // join(' ') 只压缩多处连续空格，对题面语义无损。
  if (!out.mode) out.mode = 'quick'
  return out
}

function solvePromptText(args) {
  const mode = MODES[args.mode] ? args.mode : 'deep'
  const lines = []
  const title = String(args.name || '').trim()
  const url = String(args.url || args.target || '').trim()
  const target = String(args.target || args.url || '').trim()
  const body = args.text.join(' ').trim()
  if (title) lines.push(`题目标题：${title}`)
  if (url) lines.push(url === target
    ? `题目网址（即用户声明已授权的靶机地址）：${url}`
    : `题目网址：${url}`)
  lines.push(body
    ? `题目描述：${body}`
    : (title || url ? '题面：未提供；先根据上述标题和网址定位题目。' : '题面：未提供；仅依据下方已明确给出的附件或靶机信息开始。'))
  if (target && target !== url) lines.push(`靶机地址（旧记录中的另一授权靶标）：${target}`)
  if (args.attaches.length) lines.push(`附件路径：${args.attaches.join('; ')}`)
  if (args.category) lines.push(`题型（可选信息）：${args.category}`)
  lines.push(
    '',
    '立即开始解题，目标是尽快得到第一个可提交尝试的候选 flag。不要先检查预设、人审卡、台账或 writeup 流程。',
    '一旦发现疑似 flag，先单独输出一行 `FLAG_CANDIDATE: <原样候选值>`，再继续分析或验证；不要等长验证结束后才报告。',
    '候选不代表平台已接受，不得编造验证结果。用户到平台确认正确后会另行请求 writeup，本轮不要提前归档或记账。',
  )
  return { mode, text: lines.join('\n') }
}
//#endregion

/** /ctf-drill-start 参数解析（纯函数）：--category 筛选 / --name 精选（可多次）/
 *  --limit 上限（默认 10，0=不限）/ --dir 题目根目录。引号感知，复用 solve 同款 tokenizer。 */
function parseDrillArgs(raw) {
  const parts = shellSplitTokens(raw)
  const out = { category: '', names: [], limit: 10, dir: '' }
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].v
    if (p === '--category') { out.category = String((parts[++i] || {}).v || ''); continue }
    if (p.startsWith('--category=')) { out.category = p.slice(11); continue }
    if (p === '--name') { out.names.push(String((parts[++i] || {}).v || '')); continue }
    if (p.startsWith('--name=')) { out.names.push(p.slice(7)); continue }
    if (p === '--limit') { const n = parseInt(String((parts[++i] || {}).v || ''), 10); if (Number.isFinite(n) && n >= 0) out.limit = n; continue }
    if (p.startsWith('--limit=')) { const n = parseInt(p.slice(8), 10); if (Number.isFinite(n) && n >= 0) out.limit = n; continue }
    if (p === '--dir') { out.dir = String((parts[++i] || {}).v || ''); continue }
    if (p.startsWith('--dir=')) { out.dir = p.slice(6); continue }
  }
  out.names = out.names.filter(Boolean)
  return out
}

/**
 * 批量重刷请求文本（纯函数，测试直接断言）：把台账已解题清单 + 完整练兵协议
 * 合成一条自包含注入（2026-11-25 用户令：把「重解→自验→记练→更优解法入库→
 * 末尾汇总 + RSI 线索」整条训练闭环自动化）。与 install-all 同源纪律：
 * 串行、诚实跳过、止损、认证边界硬停；引擎调用带完整前缀（本机无
 * ctfpilot PATH 垫片，agent 零上下文可直接执行）。
 */
function buildDrillRequestText(list, args, engPrefix) {
  const lines = []
  lines.push(`请在本对话中执行「批量重刷训练」：依次重解以下 ${list.length} 道历史已解题，逐题走完整练兵协议，不要另开对话。`)
  lines.push('')
  lines.push(`引擎调用统一形态（本机无 ctfpilot PATH 垫片，请用完整调用）：${engPrefix} <子命令> [参数]`)
  lines.push(`示例：${engPrefix} arena record --name "<题名>" --category "<分类>" --fast`)
  lines.push('')
  lines.push('题目清单（按台账时间倒序；历史 flag 仅用于解出后自验，不是让你直接抄）：')
  list.forEach((c, i) => {
    lines.push(`${i + 1}. ${c.name}（分类：${c.cat || 'n/a'}；历史解法模式：${c.mode || 'n/a'}；解出于 ${c.time || 'n/a'}；历史 flag：${c.flag || '(未知)'}）`)
  })
  lines.push('')
  if (args.dir) {
    lines.push(`题目根目录（用户指定）：${args.dir}（优先在此按题名定位题目文件）`)
    lines.push('')
  }
  lines.push('逐题流程（串行，做完一题再下一题）：')
  lines.push(`1) 定位题目文件：${args.dir ? '优先【题目根目录】；' : ''}先 ${engPrefix} recall --query "<题名>" 从历史轨迹找原始目录线索，再查本对话工作区子目录与 C:\\Users\\Administrator\\Downloads。只在这些范围找，禁止全盘扫描；找不到 → 记「原件缺失」跳过，末尾汇总。`)
  lines.push(`2) 重解：先跑引擎快通道：${engPrefix} solve "<题目目录>" --mode auto；未命中再按题型路由用本机工具链手工解。单题预算 ≤ 10 分钟，超时记失败跳过。`)
  lines.push('3) 自验：候选 flag 与清单历史 flag 归一化比对（大小写/包装差异自行判断）。一致 → 通过；不一致 → 如实报差异并记失败，禁止硬凑、禁止直接抄历史 flag 交差。')
  lines.push('4) 记练（每题必做，练兵台账与生产轨迹隔离）：')
  lines.push(`   ${engPrefix} arena register --name "<题名>" --category "<分类>" --source redrill（已注册的报错忽略，不纠缠）`)
  lines.push(`   ${engPrefix} arena record --name "<题名>" --category "<分类>" <标志>`)
  lines.push('   标志：快通道一发命中 → --fast；手工/深通道解出 → 不带标志；未解出或自验不一致 → --fail。')
  lines.push(`5) 对比与入库：${engPrefix} recall --query "<题名>" 查历史解法，对比方法/步数/工具：`)
  lines.push('   - 与历史同路同长 → 不重复入库；')
  lines.push(`   - 更快/更优/用了新工具 → 写 writeup（本对话工作区 writeups-redrill\\<题名>.md），然后 ${engPrefix} learn-writeup "<该文件路径>" --name "<题名>"。`)
  lines.push('6) 每题完成即报一行小结：题名 | 结果（快解/解出/失败/原件缺失） | 新解法相对历史（同路/更快/新工具/更差） | 是否入库。')
  lines.push('')
  lines.push('全部题目处理完后收尾：')
  lines.push(`- 若期间有任何新 writeup 入库：${engPrefix} rebuild-knowledge（只跑一次）。`)
  lines.push('- 输出逐题汇总表与对比结论；若某新打法在多题重复出现，列出打法特征并提示用户：可到「自进化」标签页看 RSI 是否已生成对应 detector 提案（提案采纳后才变秒解）。')
  lines.push('')
  lines.push('纪律：')
  lines.push('- 这些题已在生产台账：不要执行 record-win（重复记账会被引擎拒；被拒不纠缠）；')
  lines.push('- 任何接口 401/403 或要求凭据 = 设计认证边界，立即停；')
  lines.push('- 任一题的任一子目标连续失败 3 次即跳过该题，绝不死磕；')
  lines.push('- 所有结论以真实执行输出为准，禁止编造「已解出」。')
  return lines.join('\n')
}

// 把一条插件消息注入 live agent 的会话：followup() 唤醒普通下一轮，
// steer() 直接喂下一步输入。两个解题命令共用这一个实现。
// 契约（部署版 runtime format v4 + 官方 schedule 插件实测）：
//   UserMessage = { id, role:'user', content:[...], source }；
//   source 的 kind 必须是 producer 自有名字且非 'plugin' —— v4 校验器
//   明文拒绝 kind==='plugin'（retired plugin wrapper），官方写法是
//   { kind: 'schedule' }。本插件注册名 'ctfpilot' 即 kind。
//   followup/steer 为同步 void。
import { randomUUID, createHash } from 'node:crypto'

function pluginUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text) }],
    source: { kind: 'ctfpilot' },
  }
}

// 注入失败必须携带原始异常（2026-11-19 用户令：删光吞错降级——
// catch {} 折叠成 false 会把 v4 校验器等真实拒绝原因全部埋掉）。
function injectAgentMessage(agent, text, { steer = false } = {}) {
  if (!agent || typeof agent.followup !== 'function') {
    return { injected: false, error: 'agent 缺失或无 followup 方法' }
  }
  try {
    const message = pluginUserMessage(text)
    if (steer && typeof agent.steer === 'function') {
      agent.steer(message)
    } else {
      agent.followup(message)
    }
    return { injected: true, error: '' }
  } catch (err) {
    return { injected: false, error: String((err && err.message) || err) }
  }
}

//#region tool manager (interface 3) — registry + pwsh runner
/** 只留 ASCII：探针 detail 仅作「找到/没找到」的信号，非 ASCII 字节一律丢弃——
 * where.exe 在中文系统输出 GBK 本地化错误串（如「系统找不到指定的文件。」），
 * 若被按 UTF-8/1252 解读即乱码上屏；源头丢弃是唯一可靠消毒点，不依赖控制台编码真生效。 */
function asciiOnly(s) {
  return String(s == null ? '' : s).replace(/[^\u0000-\u007F]/g, '')
}
function shellRunSync(line, { timeoutMs = 30000 } = {}) {
  try {
    // 双保险：固定 pwsh 控制台 UTF-8 输出编码 + 回读端 ASCII 化。
    const head = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new()'
    // 以引号开头的可执行路径必须用 & 调用（PowerShell 命令模式会把
    // "C:\x\python.exe" -c ... 解析成字符串减法）；where.exe 等裸命令不受影响。
    const cmd = /^["']/.test(line) ? `& ${line}` : line
    const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `${head}; ${cmd}`], { windowsHide: true, encoding: 'utf8', timeout: timeoutMs })
    // 超时/启动失败必须显式成文本：r.error 存在时 stdout/stderr 常为空，
    // 落回 '(no output)' 会把「超时/进程起不来」吞成一句无输出失败（2026-11-20 修复）。
    const errText = r.error
      ? `pwsh 进程异常（${String(r.error.code || r.error.message || 'spawn error')}${/timed?\s?out|ETIMEDOUT/i.test(String(r.error.message || '') + String(r.error.code || '')) ? `，已超 ${Math.round(timeoutMs / 1000)}s 超时上限` : ''}）`
      : asciiOnly(String(r.stderr || '').trim())
    return { code: r.status ?? 1, out: asciiOnly(String(r.stdout || '').trim()), err: errText }
  } catch (e) {
    return { code: 1, out: '', err: asciiOnly(e.message || String(e)) }
  }
}
/** 异步探针：status 快检 7 项并行。原实现 `Promise.resolve(shellRunSync(...))`
 *  在调用时已同步跑完，Promise.all 只是收集结果——实际仍串行阻塞事件循环，
 *  最坏耗时是 7 项累加。这里用 spawn 真并行，最坏 = 最慢一项。 */
function shellRun(line, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const head = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new()'
    const cmd = /^["']/.test(line) ? `& ${line}` : line
    let child
    try {
      child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `${head}; ${cmd}`], { windowsHide: true })
    } catch (e) {
      resolve({ code: 1, out: '', err: asciiOnly(e.message || String(e)) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    const finish = (code, errText) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({
        code,
        out: asciiOnly(String(stdout || '').trim()),
        err: errText === undefined ? asciiOnly(String(stderr || '').trim()) : errText,
      })
    }
    timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      finish(1, `pwsh 进程异常（timeout，已超 ${Math.round(timeoutMs / 1000)}s 超时上限）`)
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (err) => {
      const msg = String((err && (err.code || err.message)) || 'spawn error')
      const timedOut = /timed?\s?out|ETIMEDOUT/i.test(msg)
      finish(1, `pwsh 进程异常（${msg}${timedOut ? `，已超 ${Math.round(timeoutMs / 1000)}s 超时上限` : ''}）`)
    })
    child.on('close', (code) => finish(code ?? 1))
  })
}
// Stable catalog: even uninstalled tools keep their row (interface 3 spec).
// 通道字段（2026-11-20 修复「无 choco 机器点安装必炸」）：
//   via      —— 'choco'：装/更/卸走包管理器（有 choco 用 choco，无 choco 自动回退
//              winget，winget 也没包则给人工指引，不硬跑必败命令）
//              'pip'  ：Python 生态工具，命令与包管理器无关，原样执行
//   wingetId —— winget 源包 ID。2026-11-25 实测 winget 源：nmap 有 Insecure.Nmap，
//              tshark 有 WiresharkFoundation.Wireshark（4.6.10，官方包自带 tshark CLI），
//              exiftool 有 OliverBetz.ExifTool（13.64）；sqlmap/john/hashcat/
//              binwalk/radare2 官方不发布 winget 包，留空（→ 无 choco 时给指引）。
//   pip 类工具（volatility3/pwntools/dirsearch/scapy）与包管理器无关。
//   2026-11-25 补齐五类空白（用户令）：tshark——pcap 流量分析；scapy——数据包
//   构造与解析；dirsearch——Web 目录爆破；exiftool——文件元数据取证；radare2——
//   逆向工程。通道均经实测验证（winget search / pip index / choco 官网）。
// 探测降级字段（2026-11-20 ②「装了但漏检」修复，配合 ① 注册表 PATH 合并）：
//   paths —— where.exe PATH 未命中后的常见安装位置（fs.existsSync 绝对路径
//            存在性，零开销不依赖 PATH）：官方 zip 解压型（hashcat/john）、
//            winget/choco 默认目录、git clone 常见落点。
//   alt   —— 备用探测命令（如 binwalk 的 python import 形态：pip 装进
//            python 但 Scripts 目录不在 PATH 时 where.exe 永远找不到）。
const TOOLS = [
  // 引擎运行时置顶（2026-12-01）：无 Python 机器上引擎侧所有命令全灭，
  // 这是「工具管理」面板里最优先该补的缺口。probeVia='host-python'：
  // 探测不走 pwsh + 裸 python 命令（PATH 上若只有 Microsoft Store 桩，
  // 每次探测要等桩退出，最坏 15s——install-all 转圈十秒级的实测慢源
  // 之一），改走 Host 的 resolvePython 候选链（进程内正缓存 + 15s 负
  // 缓存 + 五层候选），首次 ≤一次探测、后续毫秒级。paths 的 ~/ 前缀按
  // 用户主目录展开（toolsStatusRow 支持），跨机器可移植。
  { id: 'cpython3', name: 'Python 3.10+（解题引擎运行时）', kind: 'mirror', via: 'winget', wingetId: 'Python.Python.3.12', probeVia: 'host-python', probe: 'python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)"', paths: ['~/AppData/Local/Programs/Python/Python313/python.exe', '~/AppData/Local/Programs/Python/Python312/python.exe', '~/AppData/Local/Programs/Python/Python311/python.exe', '~/AppData/Local/Programs/Python/Python310/python.exe', '~/.local/share/TeleAgent/runtimes/python/python.exe'], install: 'choco install python312 -y', update: 'choco upgrade python312 -y', uninstall: 'choco uninstall python312 -y' },
  { id: 'nmap', name: 'nmap（端口扫描，Kali 式镜像）', kind: 'mirror', via: 'choco', wingetId: 'Insecure.Nmap', probe: 'where.exe nmap', paths: ['C:\\Program Files (x86)\\Nmap\\nmap.exe', 'C:\\Program Files\\Nmap\\nmap.exe', 'C:\\ProgramData\\chocolatey\\bin\\nmap.exe'], install: 'choco install nmap -y', update: 'choco upgrade nmap -y', uninstall: 'choco uninstall nmap -y' },
  { id: 'tshark', name: 'tshark（pcap 流量分析，Wireshark CLI）', kind: 'mirror', via: 'choco', wingetId: 'WiresharkFoundation.Wireshark', probe: 'where.exe tshark', paths: ['C:\\Program Files\\Wireshark\\tshark.exe', 'C:\\Program Files (x86)\\Wireshark\\tshark.exe', 'C:\\ProgramData\\chocolatey\\bin\\tshark.exe'], install: 'choco install wireshark -y', update: 'choco upgrade wireshark -y', uninstall: 'choco uninstall wireshark -y' },
  { id: 'scapy', name: 'scapy（数据包构造与解析）', kind: 'mirror', via: 'pip', wingetId: '', probe: 'python -c "import scapy"', install: 'python -m pip install scapy', update: 'python -m pip install --upgrade scapy', uninstall: 'python -m pip uninstall scapy -y' },
  { id: 'sqlmap', name: 'sqlmap（SQL 注入）', kind: 'mirror', via: 'choco', wingetId: '', probe: 'where.exe sqlmap.py', paths: ['C:\\ProgramData\\chocolatey\\lib\\sqlmap\\tools\\sqlmap\\sqlmap.py', 'C:\\sqlmap\\sqlmap.py', path.join(os.homedir(), 'sqlmap', 'sqlmap.py')], install: 'choco install sqlmap -y', update: 'choco upgrade sqlmap -y', uninstall: 'choco uninstall sqlmap -y' },
  { id: 'dirsearch', name: 'dirsearch（Web 目录爆破）', kind: 'mirror', via: 'pip', wingetId: '', probe: 'python -c "import dirsearch"', install: 'python -m pip install dirsearch', update: 'python -m pip install --upgrade dirsearch', uninstall: 'python -m pip uninstall dirsearch -y' },
  { id: 'john', name: 'John the Ripper（口令破解）', kind: 'mirror', via: 'choco', wingetId: '', probe: 'where.exe john', paths: ['C:\\john\\run\\john.exe', 'C:\\john-the-ripper\\run\\john.exe', 'C:\\Program Files\\John the Ripper\\run\\john.exe', 'C:\\ProgramData\\chocolatey\\bin\\john.exe'], install: 'choco install john -y', update: 'choco upgrade john -y', uninstall: 'choco uninstall john -y' },
  { id: 'hashcat', name: 'hashcat（GPU 口令破解）', kind: 'mirror', via: 'choco', wingetId: '', probe: 'where.exe hashcat', paths: ['C:\\Program Files\\hashcat\\hashcat.exe', 'C:\\Program Files\\hashcat\\hashcat64.exe', 'C:\\Program Files (x86)\\hashcat\\hashcat.exe', 'C:\\Program Files (x86)\\hashcat\\hashcat64.exe', 'C:\\ProgramData\\chocolatey\\bin\\hashcat.exe'], install: 'choco install hashcat -y', update: 'choco upgrade hashcat -y', uninstall: 'choco uninstall hashcat -y' },
  { id: 'binwalk', name: 'binwalk（固件/镜像提取）', kind: 'mirror', via: 'choco', wingetId: '', probe: 'where.exe binwalk', alt: 'python -c "import binwalk"', paths: ['C:\\ProgramData\\chocolatey\\bin\\binwalk.exe'], install: 'choco install binwalk -y', update: 'choco upgrade binwalk -y', uninstall: 'choco uninstall binwalk -y' },
  { id: 'exiftool', name: 'exiftool（文件元数据取证）', kind: 'mirror', via: 'choco', wingetId: 'OliverBetz.ExifTool', probe: 'where.exe exiftool', paths: ['C:\\Program Files\\ExifTool\\exiftool.exe', 'C:\\ProgramData\\chocolatey\\bin\\exiftool.exe'], install: 'choco install exiftool -y', update: 'choco upgrade exiftool -y', uninstall: 'choco uninstall exiftool -y' },
  { id: 'volatility3', name: 'volatility3（内存取证）', kind: 'mirror', via: 'pip', wingetId: '', probe: 'python -c "import volatility3"', install: 'python -m pip install volatility3', update: 'python -m pip install --upgrade volatility3', uninstall: 'python -m pip uninstall volatility3 -y' },
  { id: 'pwntools', name: 'pwntools（二进制利用）', kind: 'mirror', via: 'pip', wingetId: '', probe: 'python -c "import pwn"', install: 'python -m pip install pwntools', update: 'python -m pip install --upgrade pwntools', uninstall: 'python -m pip uninstall pwntools -y' },
  { id: 'radare2', name: 'radare2（逆向工程 CLI）', kind: 'mirror', via: 'choco', wingetId: '', probe: 'where.exe radare2', paths: ['C:\\ProgramData\\chocolatey\\bin\\radare2.exe', 'C:\\radare2\\bin\\radare2.exe'], install: 'choco install radare2 -y', update: 'choco upgrade radare2 -y', uninstall: 'choco uninstall radare2 -y' },
  { id: 'protocol-mcp', name: 'ProtocolMCP（协议安全 MCP 服务）', kind: 'mcp', via: 'mcp', wingetId: '', probe: '', install: '# 在 MCP Manager 页面添加 protocol-mcp 服务器。', update: '# 在 MCP Manager 页面重配 protocol-mcp。', uninstall: '# 在 MCP Manager 页面移除 protocol-mcp。' },
]
/** 进程内包管理器探测缓存：Host 常驻，探测一次（where.exe <1s）即免重复。
 *  CTFPILOT_PKG_MANAGER=choco|winget|none 可强制覆盖（测试钩子/特殊环境），
 *  非法值忽略走真实探测。「无包管理器」不缓存——用户中途装好 choco 后，
 *  下一次探测自动转正，无需重启 DSH。 */
let pkgManagerCache = ''
function resolvePkgManager() {
  if (pkgManagerCache) return pkgManagerCache
  const forced = String(process.env.CTFPILOT_PKG_MANAGER || '').trim().toLowerCase()
  if (forced === 'choco' || forced === 'winget') { pkgManagerCache = forced; return forced }
  if (forced === 'none') return 'none'
  const has = (exe) => shellRunSync(`where.exe ${exe}`, { timeoutMs: 5000 }).code === 0
  let pm = 'none'
  if (has('choco')) pm = 'choco'
  else if (has('winget')) pm = 'winget'
  if (pm !== 'none') pkgManagerCache = pm
  return pm
}
/** 仅测试用：清空探测缓存（生产路径不调用）。 */
function resetPkgManagerCache() { pkgManagerCache = '' }
/**
 * ① 注册表 PATH 合并（2026-11-20「装了但漏检」修复）。
 * 根因：winget/choco/官方安装器装完只写注册表（Machine+User PATH），
 * 常驻 Host 进程的 PATH 是启动时的快照——不合并，新装工具永远漏检
 * （实锤：nmap 装好、注册表已含 Nmap 条目，Host 进程里 where.exe 找不到）。
 * 做法：pwsh 经 [Environment]::GetEnvironmentVariable 拉注册表两段
 * （REG_EXPAND_SZ 由 .NET API 自动展开），Machine→User→进程旧值顺序合并
 * （去重：斜杠归一 + 大小写不敏感，Windows 文件系统同口径），写回
 * process.env.PATH——node 子进程继承 env，已实测 where.exe 立即命中。
 * 不走 shellRunSync：其 asciiOnly 会剥掉 PATH 条目里的非 ASCII 目录名
 * （中文路径将永久损坏）；此处独立 spawn + 纯 UTF-8 解码。
 * pull 参数仅供测试注入假注册表（返回 { ok, machine, user, error }）；
 * 生产留空走真实拉取。返回 { ok, added, error }：失败保留原 PATH 不动。
 */
function pullRegistryPath() {
  const head = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new()'
  const line = "[Environment]::GetEnvironmentVariable('Path','Machine'); '===USER==='; [Environment]::GetEnvironmentVariable('Path','User')"
  let r
  try {
    r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `${head}; ${line}`], { windowsHide: true, encoding: 'utf8', timeout: 8000 })
  } catch (e) {
    return { ok: false, machine: '', user: '', error: String((e && e.message) || e) }
  }
  if (r.error) return { ok: false, machine: '', user: '', error: `pwsh 进程异常（${String(r.error.code || r.error.message || 'spawn error')}）` }
  const out = String(r.stdout || '')
  const idx = out.indexOf('===USER===')
  if (r.status !== 0 || idx < 0) return { ok: false, machine: '', user: '', error: sanitizeText(String(r.stderr || out || '(no output)'), 160) || `pwsh 退出码 ${r.status}` }
  return { ok: true, machine: out.slice(0, idx), user: out.slice(idx + 10), error: '' }
}
function mergeRegistryPath(pull) {
  const p = typeof pull === 'function' ? pull() : pullRegistryPath()
  if (!p || !p.ok) return { ok: false, added: 0, error: (p && p.error) || '注册表 PATH 拉取不可用' }
  const normKey = (s) => String(s).trim().replace(/[\\/]+/g, '\\').toLowerCase()
  const oldEntries = String(process.env.PATH || '').split(';').map((s) => String(s).trim()).filter(Boolean)
  const oldCount = new Set(oldEntries.map(normKey)).size
  // 顺序契约（2026-11-20 实锤修复）：进程现有条目在前，注册表条目只做**增量
  // 补充**在后——补丁语义。反之（注册表段前置）会被真实注册表里的
  // WindowsApps 段劫持解析：pwsh 的 python 从 TeleAgent 3.12 变成商店桩
  // （Get-Command python → WindowsApps，静默 exit 9009），python 类探针全红，
  // 比不合并更糟。旧值优先 = 用户启动配置是基线，注册表是新装工具的增量。
  const parts = [...oldEntries, ...String(p.machine || '').split(';'), ...String(p.user || '').split(';')]
  const seen = new Set()
  const merged = []
  for (const raw of parts) {
    const entry = String(raw).trim()
    if (!entry) continue
    const key = normKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(entry)
  }
  if (merged.length === 0) return { ok: false, added: 0, error: '合并结果为空（保留原 PATH）' }
  process.env.PATH = merged.join(';')
  return { ok: true, added: merged.length - oldCount, error: '' }
}
/** winget 通道命令构造（实测 winget v1.29.380 支持全部参数）。
 *  uninstall 不带 --accept-*：该动词没有这两个参数，带上直接报错。 */
function wingetVerb(verb, wingetId) {
  if (verb === 'install') {
    return `winget install --id ${wingetId} -e --silent --disable-interactivity --accept-package-agreements --accept-source-agreements`
  }
  if (verb === 'update') {
    return `winget upgrade --id ${wingetId} -e --silent --disable-interactivity --include-unknown --accept-package-agreements --accept-source-agreements`
  }
  return `winget uninstall --id ${wingetId} -e --silent --disable-interactivity`
}
/** 无包管理器可用时的指引（给到可直接粘贴的命令，绝不静默降级）。 */
function noPmGuidance() {
  return [
    '本机未检测到任何包管理器（choco / winget 都不在 PATH），自动安装走不通。两条路任选：',
    '1) Windows 10 1809+ 一般自带 winget：从 Microsoft Store 安装「应用安装程序（App Installer）」后重试；',
    '2) 以管理员身份运行 PowerShell 安装 Chocolatey（一条命令）：',
    "   Set-ExecutionPolicy Bypass -Scope Process -Force; [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor 3072; iex ((New-Object System.Net.WebClient).DownloadString('https://community.chocolatey.org/install.ps1'))",
    '装好后回到本面板再点安装（探测对失败不缓存，无需重启 DSH）。',
  ].join('\n')
}
/** 有 winget 但该工具没有 winget 包：choco 路线 + 官方手动获取路线。 */
function chocoGuidance(tool) {
  const hint = {
    sqlmap: 'git clone https://github.com/sqlmapproject/sqlmap.git（纯 Python 3，python sqlmap.py 即用）',
    john: 'https://www.openwall.com/john/ 下载 Windows jumbo 预编译版（解压后把目录加进 PATH）',
    hashcat: 'https://hashcat.net/hashcat/ 下载官方 Windows 二进制 zip（解压即用）',
    binwalk: 'python -m pip install binwalk（v3 含 Rust 扩展，需可用编译环境）',
    nmap: 'https://nmap.org/download.html 下载官方 Windows 安装器',
    radare2: 'https://github.com/radareorg/radare2/releases 下载 w64 预编译 zip（解压后把 bin 目录加进 PATH）',
  }[tool.id] || '见该工具官方网站'
  return [
    `${tool.name}：winget 源没有该工具的包（2026-11-25 实测：winget 有包 nmap/tshark(Wireshark)/exiftool，无包 sqlmap/john/hashcat/binwalk/radare2），本机又未装 choco，无法自动安装。两条路任选：`,
    '1) 以管理员身份运行 PowerShell 安装 Chocolatey（一条命令）：',
    "   Set-ExecutionPolicy Bypass -Scope Process -Force; [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor 3072; iex ((New-Object System.Net.WebClient).DownloadString('https://community.chocolatey.org/install.ps1'))",
    '   装完后回来再点安装（探测对失败不缓存，无需重启 DSH）。',
    `2) 手动获取：${hint}`,
  ].join('\n')
}
/**
 * 装/更/卸命令解析（纯函数，测试直接断言，不执行任何命令）：
 *  - pip 工具与包管理器无关，原命令直通；
 *  - 有 choco → choco 命令；无 choco 有 winget 且该工具有 winget 包 → 自动回退 winget；
 *  - winget 也没包 / 什么包管理器都没有 → blocked + 人工指引。
 * 返回 { line, via } 或 { blocked: true, guidance }。
 */
function resolveToolAction(tool, verb, pm) {
  if (!tool || !tool[verb]) return { blocked: true, guidance: `工具 ${tool && tool.id}（${verb}）缺少命令定义，请反馈给插件维护者。` }
  if (tool.via === 'pip') return { line: tool[verb], via: 'pip' }
  if (pm === 'choco') return { line: tool[verb], via: 'choco' }
  if (pm === 'winget') {
    if (tool.wingetId) return { line: wingetVerb(verb, tool.wingetId), via: 'winget' }
    return { blocked: true, guidance: chocoGuidance(tool) }
  }
  return { blocked: true, guidance: noPmGuidance() }
}
/** verb → 中文动作名（注入文本与回执共用）。 */
const TOOL_VERB_ZH = { install: '安装', update: '更新', uninstall: '卸载' }
/**
 * 构造发给 agent 的工具装/更/卸请求文本（2026-11-20 用户方案：
 * 面板点安装 → 自动开新对话 → agent 代跑包管理器）。
 * Host 不再直接执行安装命令——实测硬跑的坑一箩筐：winget 卸载器弹 GUI、
 * 安装只写注册表 PATH 而常驻 Host 进程看不见、无 choco 时必败且错误带
 * ANSI 乱码。agent 能看真实输出、自适应处理、错误天然在对话里可读。
 * 文本自包含：通道实测 + 建议命令 + 验证 + 复检闭环，agent 零上下文可执行。
 * 2026-11-24 复检口径修正（session-8f0176a7 实锤：agent 被要求执行 GUI
 * 斜杠命令 /ctf-tools status，撞上数据网关 401 认证边界后烧了 11 分钟
 * 死磕绕过——绝对路径验不到 + 没有止损纪律）：
 *   ① 复检改为会话内可完成的「where.exe / 绝对路径 / 版本命令」等效链，
 *      常见安装位置直接随文本下发（TOOLS[].paths）；
 *   ② 明确告知 /ctf-tools status 是 GUI 斜杠命令、会话内无法代跑，
 *      官方复检由用户在工具面板点「快检」完成——不再派不可达目标；
 *   ③ 追加认证边界硬停 + 止损纪律（连续失败 3 次即停）。
 */
function buildToolRequestText(tool, verb, pm) {
  const zh = TOOL_VERB_ZH[verb] || verb
  const action = resolveToolAction(tool, verb, pm)
  const channelLine = pm === 'choco' ? 'choco（已检出）'
    : pm === 'winget' ? 'winget（未检出 choco；2026-11-25 实测 winget 源有包：nmap/tshark(Wireshark)/exiftool，其余工具无包）'
    : '未检出任何包管理器（choco / winget 都不在 PATH）'
  const cmdLine = action.blocked
    ? `自动通道不可用，请按以下指引处理：\n${action.guidance}`
    : `建议执行（PowerShell）：\n${action.line}`
  const lines = [
    `请在本机${zh} CTF 工具：${tool.name}（id：${tool.id}）。`,
    '',
    `本机通道实测：${channelLine}。`,
    cmdLine,
  ]
  const cands = Array.isArray(tool.paths) ? tool.paths.filter(Boolean) : []
  if (cands.length) {
    lines.push(
      '',
      `该工具常见安装位置（where.exe 未命中时逐个用绝对路径验证）：`,
      ...cands.map((p) => `- ${p}`),
    )
  }
  lines.push(
    '',
    '要求：',
    `1) 如实执行并报告输出：失败不要盲目重试超过 2 次，把原始错误完整贴出。`,
    `2) ${zh}完成后验证可用性：${tool.probe}${/where\.exe/i.test(tool.probe) ? '，能显示版本的话再跑一次版本命令' : '（python 生态，验证 import 即可）'}。`,
    '3) 若验证时找不到命令（新装工具只写注册表 PATH，当前进程是旧快照）：改用上面列出的常见安装位置做绝对路径验证——绝对路径能执行即视为已装好、可用，如实汇报并建议用户把该目录加入 PATH 或重启 DSH；不要谎报失败。',
    '4) 结束前做一次等效复检（where.exe / 绝对路径 / 版本命令任一命中即 ok），并汇报该工具的 ok 状态与结论。注意：/ctf-tools status 是 GUI 斜杠命令，会话内无法代跑、也不要尝试代跑；官方复检由用户在工具管理面板点「快检」完成。',
    '5) 止损纪律：任一子目标连续失败 3 次即停，如实汇报后收尾；任何接口返回 401/403 或要求浏览器凭据都是设计认证边界——立即停止尝试、如实汇报，严禁寻找/复用/绕过认证凭据（不挖 cookie/token，不硬闯网关）。',
  )
  return lines.join('\n')
}
/**
 * probe 输出消毒：剔除控制字符与 ANSI 转义序列，压缩空白，上限截断。
 * 工具管理界面的 detail 列此前直接透传 pwsh stderr，乱码根因在此。
 */
function sanitizeText(s, max = 120) {
  return String(s == null ? '' : s)
    // 顺序即正确性：必须先剥 ANSI 转义（ESC+[+参数+字母）。若先跑下面的
    // 控制字符剥离，ESC(\u001B) 会被单独删掉，转义残骸「[31;1m」永久留在
    // 文本里——用户面板上「✗ install 失败：[31;1mchoco…」乱码即此形状。
    .replace(/\u001B\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max)
}
function findTool(id) { return TOOLS.find(t => t.id === id || t.name === id) || null }
/**
 * 一键安装目标解析（纯函数，测试直接断言）：把 status 快检行联表 TOOLS 目录，
 * 分出三堆——missing（未装且非 MCP：含 install/probe 等完整目录定义，供请求
 * 文本构造）、missingMcp（未配置的 MCP 行：只在文本里给 MCP Manager 指引，
 * 不进自动安装清单）、okNames（已可用行名：文本里如实声明「无需处理」）。
 * 快检行只带 {id,name,kind,ok,detail}，不含命令字段——必须联表还原完整项。
 */
function resolveInstallAllTargets(rows) {
  const missing = []
  const missingMcp = []
  const okNames = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.kind === 'mcp') {
      if (!row.ok) missingMcp.push(findTool(row.id) || row)
      continue
    }
    if (row.ok) { okNames.push(String(row.name || row.id || '?')); continue }
    missing.push(findTool(row.id) || row)
  }
  return { missing, missingMcp, okNames }
}
/**
 * 一键安装请求文本（2026-11-24 用户令：工具管理加「一键安装」，点一下
 * **一个对话**装完所有未安装工具）。与 buildToolRequestText 同源约定：
 * 通道实测 + 每工具建议命令（或 blocked 指引）+ 验证 + 复检闭环，agent
 * 零上下文可执行。批量语义三条增量：① 清单顺序串行执行（包管理器锁
 * 冲突）；② 单工具失败不阻塞后续（跳过继续，末尾统一汇报）；③ 末尾只
 * 做**一次**等效复检（不是每工具一次，也不是会话内代跑不了的
 * /ctf-tools status——官方复检由用户在工具面板点「快检」完成）。
 * 止损纪律与认证边界硬停同 buildToolRequestText 第 5 条（session-
 * 8f0176a7 实锤：不可达目标 + 无止损 = 11 分钟死磕）。
 */
function buildToolsInstallAllText(missing, pm, { okNames = [], missingMcp = [] } = {}) {
  const channelLine = pm === 'choco' ? 'choco（已检出）'
    : pm === 'winget' ? 'winget（未检出 choco；2026-11-25 实测 winget 源有包：nmap/tshark(Wireshark)/exiftool，其余工具无包）'
    : '未检出任何包管理器（choco / winget 都不在 PATH）'
  const lines = []
  lines.push(`请在本机一次性安装以下 ${missing.length} 个 CTF 工具（在当前这一个对话里逐个完成，不要另开对话）。`)
  lines.push('')
  lines.push(`本机通道实测：${channelLine}。`)
  lines.push('')
  lines.push('待安装清单（按顺序执行；包管理器命令串行跑，避免并发锁冲突）：')
  let blockedSeen = false
  missing.forEach((tool, i) => {
    const action = resolveToolAction(tool, 'install', pm)
    lines.push('')
    lines.push(`${i + 1}. ${tool.name}（id：${tool.id}）`)
    if (action.blocked) {
      blockedSeen = true
      lines.push('   自动通道不可用，请按以下指引处理：')
      for (const g of String(action.guidance || '').split('\n')) lines.push(`   ${g}`)
    } else {
      lines.push(`   建议执行（PowerShell）：${action.line}`)
    }
    const verifyNote = /where\.exe/i.test(tool.probe)
      ? `${tool.probe}，能显示版本的话再跑一次版本命令`
      : `${tool.probe}（python 生态，验证 import 即可）`
    lines.push(`   装完验证：${verifyNote}`)
    const cands = Array.isArray(tool.paths) ? tool.paths.filter(Boolean) : []
    if (cands.length) {
      lines.push(`   常见安装位置（where.exe 未命中时逐个用绝对路径验证）：`)
      for (const p of cands) lines.push(`   - ${p}`)
    }
  })
  if (blockedSeen) {
    lines.push('')
    lines.push('注：多个工具的指引都指向「安装 Chocolatey」时，choco 只需安装一次，装完后对上述每个工具补跑 choco install <id> -y。')
  }
  lines.push('')
  if (okNames.length) lines.push(`以下工具快检已可用，无需处理：${okNames.join('、')}。`)
  if (missingMcp.length) lines.push(`${missingMcp.map((t) => t.name).join('、')} 为 MCP 类工具，请在 MCP Manager 页面手动配置，不在本次自动安装范围。`)
  lines.push('')
  lines.push('要求：')
  lines.push('1) 按清单顺序逐个安装：每个工具完成后先跑「装完验证」命令，通过再进入下一个。')
  lines.push('2) 如实执行并报告输出：失败不要盲目重试超过 2 次，把原始错误完整贴出；某个工具失败不要阻塞其余工具，跳过并继续，最后统一汇报。')
  lines.push('3) 若验证时找不到命令（新装工具只写注册表 PATH，当前进程是旧快照）：改用每个工具列出的常见安装位置做绝对路径验证——绝对路径能执行即视为已装好、可用，如实汇报并建议用户把该目录加入 PATH 或重启 DSH；不要谎报失败。')
  lines.push('4) 全部处理完后做一次等效复检（每个工具：where.exe / 绝对路径 / 版本命令任一命中即 ok），逐项汇报 ok 状态与总结论。注意：/ctf-tools status 是 GUI 斜杠命令，会话内无法代跑、也不要尝试代跑；官方复检由用户在工具管理面板点「快检」完成。')
  lines.push('5) 止损纪律：任一工具的任一子目标连续失败 3 次即跳过该项，绝不死磕；任何接口返回 401/403 或要求浏览器凭据都是设计认证边界——立即停止尝试、如实汇报，严禁寻找/复用/绕过认证凭据（不挖 cookie/token，不硬闯网关）。')
  return lines.join('\n')
}
/**
 * 单行快检（2026-11-20 ② 多形态回退链，治「装了但漏检」）：
 *   1) 主 probe（where.exe / python import）——PATH 命中即绿；
 *   2) paths 绝对路径存在性（fs.existsSync，零开销不依赖 PATH）——官方 zip
 *      解压型（hashcat/john）与装好未进 PATH 的场景在此兜住，detail 如实
 *      标注「不在 PATH」并给加入 PATH/重启的指引；
 *   3) alt 备用命令（binwalk 的 python import 形态）——pip 装进 python 但
 *      Scripts 目录不在 PATH 时 where.exe 永远找不到，import 才是真话。
 *   全链未命中 → ok:false + 主 probe 的消毒输出。
 * probeVia='host-python'（2026-12-01 交付问题②）：解释器工具不走 pwsh +
 * 裸命令名（PATH 上只有 Microsoft Store 桩时每次要等桩退出，install-all
 * 转圈十秒级的实测慢源），走 Host resolvePython 候选链。
 */
// host-python 探测的版本串缓存：resolvePython 已缓存解释器路径；版本探一次
// 存住（解释器不会自己变版本），后续快检零 spawn。
let pythonVersionCache = { path: '', version: '' }
async function toolsStatusRow(tool) {
  if (tool.kind === 'mcp') {
    const dir = process.env.PROTOCOLMCP_DIR
    return { id: tool.id, name: tool.name, kind: tool.kind, ok: Boolean(dir), detail: dir ? `配置目录：${dir}` : '未配置（在 MCP Manager 中添加 protocol-mcp）' }
  }
  // probeVia='host-python'：解释器探测走 Host 候选链（正缓存+负缓存），
  // 不再 spawn pwsh + 裸 python（Store 桩慢源，见 TOOLS 注册处注释）。
  if (tool.probeVia === 'host-python') {
    try {
      const found = resolvePython('')
      if (pythonVersionCache.path === found && pythonVersionCache.version) {
        return { id: tool.id, name: tool.name, kind: tool.kind, ok: true, detail: `${found}（Python ${pythonVersionCache.version}）` }
      }
      const r = await shellRun(`"${found}" -c "import sys; print(sys.version.split()[0])"`, { timeoutMs: 15000 })
      if (r.code === 0) {
        const ver = String(r.out).trim() || ''
        if (ver) pythonVersionCache = { path: found, version: ver }
        return { id: tool.id, name: tool.name, kind: tool.kind, ok: true, detail: ver ? `${found}（Python ${ver}）` : found }
      }
      return { id: tool.id, name: tool.name, kind: tool.kind, ok: true, detail: found }
    } catch (err) {
      const probe = String((err && err.message) || err).split('\n').slice(0, 3).join('；')
      return { id: tool.id, name: tool.name, kind: tool.kind, ok: false, detail: probe || '未找到可用 Python 3.10+' }
    }
  }
  const r = await shellRun(tool.probe, { timeoutMs: 15000 })
  if (r.code === 0) {
    return { id: tool.id, name: tool.name, kind: tool.kind, ok: true, detail: sanitizeText(r.out || '(PATH 命中)', 120) }
  }
  const candidates = Array.isArray(tool.paths) ? tool.paths : []
  for (const rawPath of candidates) {
    // ~/ 前缀按用户主目录展开：常见安装位置可以写成跨机器可移植清单
    //（cpython3 条目与 resolvePython 的 well-known / 宿主 runtime 兜底同源）。
    const p = rawPath.startsWith('~/') || rawPath.startsWith('~\\') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath
    if (existsSync(p)) {
      return { id: tool.id, name: tool.name, kind: tool.kind, ok: true, detail: `已安装：${p}（不在 PATH；加入 PATH 或重启 DSH 后快检直接命中）` }
    }
  }
  // alt 探测失败原因不丢弃：全链未命中时附到 detail 尾部——「装了但探测失败」
  // 时 alt 为何失败（ParserError/超时/解释器崩）直接可见，不再只回显主 probe 输出。
  let altErr = ''
  if (tool.alt) {
    // 调用运算符 &：PS 语言规则下字符串字面量后直接跟参数会 ParserError
    // （"C:\…\python.exe" -c "…" 形态）。alt 已显式带 & 时原样执行（调用方
    // 自管调用形态，避免叠加成 &&），裸命令与带引号路径两种写法都兼容。
    const altLine = /^\s*&/.test(tool.alt) ? tool.alt : `& ${tool.alt}`
    const r2 = await shellRun(altLine, { timeoutMs: 15000 })
    if (r2.code === 0) {
      return { id: tool.id, name: tool.name, kind: tool.kind, ok: true, detail: `已安装：备用探测命中（${tool.alt}）` }
    }
    altErr = String(r2.err || r2.out || '').trim()
  }
  const miss = sanitizeText(r.out || r.err || '(probe 无输出)')
  return { id: tool.id, name: tool.name, kind: tool.kind, ok: false, detail: altErr ? `${miss}｜alt 探测亦未命中：${sanitizeText(altErr, 90)}` : miss }
}
//#endregion

//#region tool definition
function toolDescription() {
  return [
    'Run the local CTFPilot engine for CTF challenges (authorized competitions / local practice only).',
    'Fast deterministic path solves encoding chains, Caesar, XOR, gzip/zip unpacking and PNG LSB stego in seconds with zero LLM calls; the deep channel injects top-3 relevant case cards (signal-scored) and re-retrieves every 4 steps / 2 failures; flags identical to original challenge files are rejected as raw-echo and do not count.',
    'Commands: solve <challenge_dir> (auto routes fast then deep; --mode fast for known-trivial encodings; write_trace saves a replayable trace json on success AND failure; stdout is a diagnostic timeline only — solved/flag come solely from the fresh evidence_path JSON bound to this run_id, challenge_dir, mode and exit code),',
    'recall [--category] [--query <signal keywords>] (query past experience, ranked by signal relevance — pass magic numbers / protocol names / technique names e.g. "NTRU lattice LLL"; case cards carry evidence pointers: drill down into the writeup source when a card lacks detail, its source is a failed case, two cards conflict, or the previous action failed),',
    'learn-writeup <file> (ingest a writeup into versioned skill cards + checkpoints; parses template fields, tags, and failure paths),',
    'rebuild-knowledge <writeups_dir> (batch rebuild the case-card knowledge base from a directory of writeups — 4-format parser, idempotent, safe to rerun after adding writeups),',
    'eval-retrieval [writeups_dir] (retrieval regression gate — MANDATORY after changing retrieval/cards: top1/top3/MRR vs baseline, FAIL when drifting beyond 5pp; a changed query cohort is INCOMPARABLE and can never PASS numerically; inspect eval-latest.json added/removed/changed evidence; --save-baseline stores a new baseline only after explicit human review),',
    'stats (global bookkeeping), selftest (verify the engine install, isolated memory), fixations --min N (techniques repeatedly used/succeeded — hard-coding candidates, frequency from the trajectory store),',
    'bench-pull --source <local:dir|gh-org:CTF-Archives|gh:owner/repo> --dest <dir> [--tag t] (pull one unused challenge from a local pool or GitHub CTF-Archives repo/org into a working dir, with a _bench_ledger.json pull ledger; legacy --pool <dir> equals --source local:<dir>)',
    'dashboard (generate interactive HTML dashboard from SQLite trajectory data — open in browser)',
    'eval-suite [--save-baseline] [--evidence-out FILE] (six-dimension regression gate vs baseline — smoke floor + knowledge non-shrink are hard gates, retrieval ±5pp; run MANDATORY after changing detectors/knowledge; --save-baseline records intentional improvements; --evidence-out writes an immutable hash-verified run record)',
    'evidence-verify <record> [--hash-only] (verify an immutable eval-suite run record: record hashes and PASS verdict; default also requires the current benchmark/candidate tree to match, hash-only is for historical archives),',
    'rsi [action cycle|list|approve|reject|adopt + --pid] (self-improvement ring: engine PROPOSES, human + eval-suite ADMIT — proposals never auto-mutate detectors/cards/prompts; adopting a proposal forces a follow-up eval-suite)',
    'arena [action register|pull|record|stats] (practice arena: data-driven difficulty tiers easy/normal/hard + win-rate board; attempts live in a SEPARATE ledger — training data never pollutes production recall/lessons)',
    'research [action add|evidence|ingest|list] (offline-honest study queue: add writes a writeup-aligned draft; ingest requires >=2 evidence pointers AND the draft parsing against the learner grammar; the engine never invents knowledge)',
    'Typical loop: recall --category <cat> --query <signals> -> solve --mode auto --write-trace -> if NOT SOLVED, analyze the engine output/steps attached to the tool result and continue yourself -> learn-writeup when a path works -> rebuild-knowledge after adding writeups; after any detector/card change run eval-suite. Prefer recall before deep diving; solve before re-implementing base64/caesar/xor/zip logic by hand.',
  ].join(' ')
}

/** 模型可见的引擎原始输出节选（2026-11-24 实锤修复）。
 *  render 是模型唯一可见通道：value.output 不拼进渲染文本时，recall 的
 *  案例卡、solve 的尝试明细、rsi/arena/research 的台账流水对模型永远是
 *  黑屏——工具描述里所有「见 value.output」的指引全部落空（session-
 *  2193d69d 实锤：模型只收到一行 "recall ok — see value.output"，真实
 *  召回内容不可见，白烧一步）。
 *  头 70% + 尾 30%：引擎输出的关键内容在头部（lessons/卡片清单）与
 *  尾部（[result] 结论行），中段长列表可牺牲。默认上限 2600 字符——
 *  预设 tool-result-pruner 阈值 8192（头 4096 尾 1024），节选拼入渲染
 *  文本后仍在阈内，不会被会话侧二次剪裁。 */
function renderExcerpt(output, max = 2600) {
  const s = String(output == null ? '' : output).trim()
  if (!s) return ''
  if (s.length <= max) return s
  const headN = Math.floor(max * 0.7)
  const tailN = Math.floor(max * 0.3)
  return `${s.slice(0, headN)}\n…[render 节选：省略中段 ${s.length - headN - tailN} 字符]…\n${s.slice(-tailN)}`
}

function renderResult(value) {
  const output = value.output || ''
  switch (value.command) {
    case 'solve':
      if (value.solved) {
        return `SOLVED in ${value.elapsed || '?'}s — ${value.flag || '(flag not printed)'}`
      }
      const steps = Array.isArray(value.steps) ? value.steps : []
      // 单次遍历统计 fast/deep（原实现两次 filter，各分配一个数组）。
      let fastN = 0
      for (const s of steps) if (s.phase === 'fast') fastN++
      const deepN = steps.length - fastN
      const hint = steps.length > 0
        ? `${steps.length} 步尝试（fast=${fastN}, deep=${deepN}）`
        : '引擎无确定性路径'
      return `NOT SOLVED${value.elapsed ? ` in ${value.elapsed}s` : ''} — ${hint}。引擎尝试明细（继续分析前先看这里，再 recall 同题型经验）：\n${renderExcerpt(output, 1800) || '(引擎未产出明细)'}`
    case 'eval-retrieval': {
      const pass = /RESULT\s*:\s*PASS/.test(output)
      const incomparable = /RESULT\s*:\s*FAIL \(INCOMPARABLE/.test(output)
      const m = /signal\s+top1=([\d.]+%?) top3=([\d.]+%?)/.exec(output)
      const scores = m ? `top1=${m[1]} top3=${m[2]}` : 'no scores parsed'
      if (pass) return `eval-retrieval PASS — ${scores}（同队列检索质量在基线容差内）`
      if (incomparable) {
        return `eval-retrieval INCOMPARABLE — ${scores}。评测查询队列已变化，top-k 数值只能描述、不能判定回归或通过；先查看 eval-latest.json 的 added/removed/changed 证据，未经明确复核不得重对齐基线。\n${renderExcerpt(output, 1600)}`
      }
      return `eval-retrieval FAIL — ${scores}。同队列检索回归超容差（意外回退需查检索/卡片变更；故意改进后需明确复核才可 --save-baseline 更新基线），drift 细节：\n${renderExcerpt(output, 1600)}`
    }
    case 'eval-suite': {
      const pass = /RESULT\s*:\s*PASS/.test(output)
      const smoke = /\bsmoke set: (\d+)\/(\d+) solved\b/.exec(output)
      return pass
        ? `eval-suite PASS — 能力地板保持（smoke ${smoke ? smoke[1] + '/' + smoke[2] : '?'}），六维指标全部在容差内`
        : `eval-suite FAIL — 有指标回归（smoke floor 或知识不退等；故意改进后可 --save-baseline 记新基线），per-metric 明细：\n${renderExcerpt(output, 1600)}`
    }
    case 'evidence-verify': {
      const pass = /\[evidence-verify\]\s+RESULT:\s*PASS/.test(output)
      return pass
        ? 'evidence-verify PASS — 证据哈希、PASS 状态及所选当前树校验均通过'
        : `evidence-verify FAIL — 证据损坏、未通过门控或当前题目/代码已变化；见 value.output\n${renderExcerpt(output, 1600)}`
    }
    case 'rsi': {
      const cycleDone = /cycle done/i.test(output)
      return `${value.command} ${cycleDone ? '引擎已产出待审提案（人审后 adopt 会强制跟进 eval-suite）' : '提案状态机已更新'}。提案明细：\n${renderExcerpt(output, 1600) || '(无输出)'}`
    }
    case 'arena': {
      const tiers = /tiers? recomputed/.test(output) ? '，数据驱动分级已重算（练兵数据独立于生产轨迹）' : ''
      return `${value.command} 竞技台账动作完成${tiers}。明细：\n${renderExcerpt(output, 1600) || '(无输出)'}`
    }
    case 'research': {
      if (/INGEST BLOCKED/.test(output)) {
        return `research 入库被双门拦截：需 ≥2 个证据指针 + 草稿通过 writeup-learner 结构校验。离线诚实：引擎不编知识。明细：\n${renderExcerpt(output, 1600)}`
      }
      return `${value.command} 研究队列状态已更新（证据指针 / 状态流转）。明细：\n${renderExcerpt(output, 1600) || '(无输出)'}`
    }
    default:
      return `${value.command} ok。引擎输出：\n${renderExcerpt(output) || '(引擎未产出输出)'}`
  }
}

function commandWireName(args) {
  switch (args.command) {
    case 'solve': return `ctfpilot solve ${args.challenge ?? ''} ${args.mode ? '(' + args.mode + ')' : ''}`.trim()
    case 'learn-writeup': return `ctfpilot learn-writeup ${args.writeup ?? ''}`
    case 'rebuild-knowledge': return `ctfpilot rebuild-knowledge ${args.writeups_dir ?? ''}${args.dry_run ? ' (dry-run)' : ''}`.trim()
    default: return `ctfpilot ${args.command}`
  }
}

async function registerCtfpilot(ctx, config = {}) {
  // Normalize config: cordis validates via exported Config before apply(), but
  // direct programmatic calls pass raw objects, so defaults live here too.
  const cfg = {
    python: config.python || '',
    engineDir: config.engineDir || '',
    timeoutSeconds: config.timeoutSeconds ?? 300,
    maxOutputChars: config.maxOutputChars ?? 8000,
    ablationCallBudget: config.ablationCallBudget ?? 8,
    ablationWallSeconds: config.ablationWallSeconds ?? 600,
    ablationMaxTokens: config.ablationMaxTokens ?? 16384,
    solveCallBudget: config.solveCallBudget ?? 64,
    solveWallSeconds: config.solveWallSeconds ?? 1800,
    solveRepeatLimit: config.solveRepeatLimit ?? 3,
  }
  // ablation 工具先于命令条件块注册；由块内门禁在启动时替换为真实收尾器。
  // 无 commands 的最小工具上下文没有可派发运行，因此默认 no-op 而非全局状态。
  let completeAblationReport = () => {}
  ctx.tools.register({
    name: 'ctfpilot',
    description: toolDescription(),
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Engine subcommand.' },
        challenge: { type: 'string', description: 'solve: challenge directory (absolute path).' },
        mode: { type: 'string', description: 'solve: engine mode. fast = deterministic detectors only; deep = strategy ladder; auto = fast then deep. Default auto.' },
        write_trace: { type: 'boolean', description: 'solve: write _ctfpilot_trace.json for replay/retro. Default false.' },
        flag_regex: { type: 'string', description: 'solve: extra flag pattern for non-flag{} formats.' },
        category: { type: 'string', description: 'Category filter (crypto|web|reverse|misc|forensics|pwn|osint): recall --category; arena register/record category; research add category (default misc).' },
        query: { type: 'string', description: 'recall: signal keywords (magic numbers / protocol names / key filenames / technique names) that rank case cards by relevance, e.g. "NTRU lattice LLL" or "pcap Modbus".' },
        writeup: { type: 'string', description: 'learn-writeup: path to the markdown writeup file.' },
        name: { type: 'string', description: 'Challenge / writeup / arena name (context-dependent).' },
        writeups_dir: { type: 'string', description: 'rebuild-knowledge / eval-retrieval: directory of writeup markdown files (e.g. the ctf-20min output dir).' },
        dry_run: { type: 'boolean', description: 'rebuild-knowledge: parse and report without writing anything. Default false.' },
        save_baseline: { type: 'boolean', description: 'eval-retrieval: store current scores as the new baseline (after intentional improvements). Default false.' },
        evidence_out: { type: 'string', description: 'eval-suite: immutable evidence JSON path; an existing path is rejected.' },
        record: { type: 'string', description: 'evidence-verify: immutable eval-suite run record JSON path (required).' },
        hash_only: { type: 'boolean', description: 'evidence-verify: validate archive hashes and PASS without comparing the old candidate to the current worktree. Default false.' },
        min: { type: 'number', description: 'fixations: minimum hit count filter. Default from engine.' },
        out_html: { type: 'string', description: 'dashboard: output HTML file path (default: CTFPilot-看板.html in engineDir)' },
        source: { type: 'string', description: 'bench-pull: source spec — local:<pool_dir>, gh-org:<org> (e.g. gh-org:CTF-Archives), or gh:<owner>/<repo>. Legacy --pool <dir> is equivalent to local:<dir>.' },
        pool: { type: 'string', description: 'bench-pull (legacy): local challenge pool dir (one challenge per subdirectory); same as --source local:<dir>.' },
        dest: { type: 'string', description: 'bench-pull / arena pull: destination directory; pulled challenges plus the _bench_ledger.json ledger land here.' },
        tag: { type: 'string', description: 'bench-pull: optional batch tag recorded in the ledger.' },
        action: { type: 'string', description: 'Subaction: rsi = cycle|list|approve|reject|adopt; arena = register|pull|record|stats; research = add|evidence|ingest|list. Omit eval-suite.' },
        pid: { type: 'string', description: 'rsi: proposal id (from rsi list) to approve / reject / adopt.' },
        topic: { type: 'string', description: 'research: topic title for add, or topic to attach evidence / ingest.' },
        tier: { type: 'string', description: 'arena register/record: difficulty tier override (easy|normal|hard); stats recomputes data-driven tiers.' },
        pointer: { type: 'string', description: 'research evidence: source pointer (local file path / writeup / URL). Minimum 2 pointers gate ingest.' },
        kind: { type: 'string', description: 'research evidence: pointer kind — local-file | url | writeup. Default local-file.' },
        status: { type: 'string', description: 'rsi list filter: proposed|approved|rejected|adopted. research list filter: queued|drafting|ready-ingest|ingested.' },
        note: { type: 'string', description: 'rsi approve/reject/adopt: free-text note recorded in the ledger history.' },
        fail: { type: 'boolean', description: 'arena record: outcome was a failure (default solve).' },
        fast: { type: 'boolean', description: 'arena record: solved via fast path only (feeds difficulty recompute).' },
        limit: { type: 'number', description: 'rsi/research list: max rows. Default 50.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          solved: { type: 'boolean' },
          flag: { type: 'string' },
          elapsed: { type: 'string' },
          summary: { type: 'string' },
          output: { type: 'string' },
          run_id: { type: 'string', description: 'solve: unique id binding the process, sidecar and verdict' },
          challenge_dir: { type: 'string' },
          evidence_path: { type: 'string', description: 'solve: per-run JSON evidence file read back by the Host' },
          exit_code: { type: 'number' },
          attempts: { type: 'number' },
          mode: { type: 'string' },
          provenance: { type: 'object', additionalProperties: true },
          category: { type: 'string' },
          confidence: { type: 'number' },
          evidence_count: { type: 'number' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                phase: { type: 'string' },
                name: { type: 'string' },
                detail: { type: 'string' },
                success: { type: 'boolean' },
                step: { type: 'number' },
                strategy: { type: 'string' },
                result: { type: 'string' },
                error_class: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    async execute(args, exec) {
      if (COMMANDS.indexOf(args.command) < 0) {
        throw new Error(`unknown command ${JSON.stringify(args.command)}; expected one of: ${COMMANDS.join(', ')}`)
      }
      // [redrill] 闭卷考核封锁：campaign 活跃期间，裸 ctfpilot 工具（引擎
      // 直连：solve/recall/arena/learn-writeup……）对 agent 全部拒绝 —— 考试
      // agent 只能走 redrill 工具的受限动词。harness 级限制（非提示词纪律），
      // 上轮取证的四条抄解通道由此在工具面被封死。
      if (await redrillCampaignActive()) {
        throw new Error('training mode: the raw ctfpilot tool is DISABLED during an active redrill campaign (closed-book exam, engine-side gating). Use the `redrill` tool only: begin / fast-try / recall / hint / verify / record / fold-done.', { code: 'ERR_REDRILOCK' })
      }
      if (args.command === 'solve' && !args.challenge) {
        throw new Error('solve requires `challenge`: absolute path to the challenge directory')
      }
      if (args.command === 'learn-writeup' && !args.writeup) {
        throw new Error('learn-writeup requires `writeup`: path to the markdown writeup file')
      }
      if (args.command === 'rebuild-knowledge' && !args.writeups_dir) {
        throw new Error('rebuild-knowledge requires `writeups_dir`: directory of writeup markdown files')
      }
      if (args.command === 'bench-pull' && !args.dest) {
        throw new Error('bench-pull requires `dest`: destination directory for pulled challenges and the _bench_ledger.json ledger')
      }
      if (args.command === 'evidence-verify' && !args.record) {
        throw new Error('evidence-verify requires `record`: path to an immutable eval-suite evidence JSON')
      }
      const engineDir = resolveEngine(cfg.engineDir)
      const python = cfg.python || resolvePython(engineDir)
      const runId = args.command === 'solve' ? randomUUID() : ''
      const argv = buildArgs(args, runId)
      const { code, stdout, stderr } = await runEngine(argv, {
        python,
        engineDir,
        timeoutMs: cfg.timeoutSeconds * 1000,
        maxOutputChars: cfg.maxOutputChars,
        signal: exec.signal,
      })
      const value = parseEngineResult(stdout)
      value.command = args.command
      value.output = truncate(value.output, cfg.maxOutputChars)
      if (args.command === 'solve') {
        // 0=solved / 1=not-solved are domain outcomes, but the verdict is
        // accepted only from a fresh sidecar matching this run and directory.
        // Any other exit is infrastructure failure and keeps its raw error.
        if (code !== 0 && code !== 1) {
          throw new Error(`engine exited ${code}: ${truncate(stderr || stdout || '(no output)', 500)}`)
        }
        const physical = readSolveEvidence(args.challenge, runId, args.mode || 'auto', code)
        const evidence = physical.data
        value.solved = evidence.solved
        value.flag = evidence.flag
        value.elapsed = String(evidence.time_seconds)
        value.attempts = evidence.attempts
        value.category = typeof evidence.category === 'string' ? evidence.category : value.category
        value.mode = evidence.mode
        value.provenance = evidence.provenance || {}
        value.run_id = runId
        value.challenge_dir = physical.challengeDir
        value.evidence_path = physical.evidencePath
        value.exit_code = code
        value.summary = evidence.solved
          ? `[evidence] SOLVED run_id=${runId}`
          : `[evidence] NOT SOLVED run_id=${runId}`
      } else if (code !== 0 && !RESULT_LINE.test(stdout) && !/^\[eval-retrieval\]/m.test(stdout) && !/^\[eval-suite\]/m.test(stdout) && !/^\[evidence-verify\]/m.test(stdout)) {
        // Engine prints its own errors distinctly; non-zero exit without a
        // [result] line means infrastructure failure (bad path, missing python pkg).
        // Exception: eval-retrieval / eval-suite report a domain-level regression
        // FAIL with exit 1 — normal values, not infrastructure errors.
        throw new Error(`engine exited ${code}: ${truncate(stderr || stdout || '(no output)', 500)}`)
      }
      // 写账本子命令成功：作废看板快照（mtime 签名本会自动失效，这里是
      // 写入后立即读取也拿新数据的即时通道——双保险，见 engineDashboard）。
      if (WRITE_COMMANDS.has(args.command)) invalidateDashboardSnapshot()
      return value
    },
    presentCall(args) {
      return { card: 'terminal', title: commandWireName(args), description: 'CTFPilot engine (local, offline)' }
    },
    presentResult(args, { isError, content }) {
      const value = typeof content === 'object' ? content : {}
      // Build a readable process timeline for the UI card.
      // Phases from the engine [meta] line: fast / deep-pre / exec / plan.
      const PHASE_LABEL = { fast: '快通道', 'deep-pre': '深预检', exec: '深执行', plan: '规划', deep: '深通道' }
      const timeline = (value.steps || []).map(s => {
        const label = PHASE_LABEL[s.phase] || s.phase || '?'
        if (s.phase === 'fast' || s.phase === 'deep-pre') {
          const icon = s.success ? '[✓]' : '[ ]'
          return `${icon} ${label}/${s.name}: ${(s.detail || '').slice(0, 120)}`
        }
        // exec / plan / deep steps
        const icon = s.result === 'success' || s.result === 'solved' ? '[✓]'
          : s.result === 'failed' ? '[!]' : '[·]'
        return `${icon} ${label}/${s.step ? 'step' + s.step + ' ' : ''}${s.strategy || s.name}: ${s.error_class || s.result || '...'}`
      }).filter(Boolean).join('\n')

      const extra = timeline ? `\n\n── 过程时间线 ──\n${timeline}` : ''
      const base = typeof content === 'string' ? content : JSON.stringify(content, null, 0)
      const rawOutput = base.slice(0, 4000) + extra
      return {
        card: 'terminal',
        title: commandWireName(args),
        rawOutput,
        exit: { code: isError ? 1 : 0 },
      }
    },
  })

  // ------------------------------------------------------------------
  // [redrill] 交叉重刷 runner 工具（2026-11-26）。设计见 redrill.py 模块头
  // ——k-fold 记忆隔离/盲副本/引擎证据记账，SOTA 出处：ExpeL 四折验证、
  // NYU CTF Bench 白名单+布尔裁判。本工具是考核 agent 与引擎的**唯一**
  // 接口面：Host 持有 python/引擎路径（协议层零路径暴露），动词白名单
  // （begin/fast-try/recall/hint/verify/record/fold-done），配合上方
  // ctfpilot 工具的考核期封锁 = 工具面 harness 级约束。
  // ------------------------------------------------------------------
  async function redrillCampaignActive() {
    const ttl = Math.floor(Date.now() / 30000)
    const hit = cacheGet('redrill-active', String(ttl))
    if (hit !== undefined) return hit
    let active = false
    try {
      const engineDir = resolveEngine(cfg.engineDir)
      const python = cfg.python || resolvePython(engineDir)
      const { code, stdout } = await runEngine(['redrill', 'status', '--as-json'], {
        python, engineDir, timeoutMs: 30000, maxOutputChars: 20000,
      })
      if (code === 0 && stdout) {
        const line = String(stdout).split('\n').find((l) => l.trim().startsWith('{'))
        if (line) {
          const blob = JSON.parse(line)
          active = blob && blob.status === 'active'
        }
      }
    } catch { active = false }
    cacheSet('redrill-active', String(ttl), active)
    return active
  }

  const REDRILL_ACTIONS = ['begin', 'fast-try', 'recall', 'hint', 'verify', 'record', 'fold-done']
  ctx.tools.register({
    name: 'redrill',
    description: 'Closed-book redrill training runner. During an active redrill campaign this is your ONLY engine interface (the raw ctfpilot tool is disabled). Actions: begin(slot) claims a slot and returns its category/flag-format/budget; fast-try(slot) re-runs the engine fast path on the blind copy; recall(category, query) searches the closed-book knowledge pool (exam-set knowledge is physically filtered out); hint(slot, level) returns graded hints; verify(slot, flag) checks a candidate flag and returns MATCH/MISMATCH only (the true flag is never echoed); record(slot, via) credits the slot — via=fast|manual requires an engine verify MATCH, use fail|missing otherwise; fold-done() closes the finished fold. Slots are addressed by id (S01..) — challenge names are not available during the exam.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'One of: begin, fast-try, recall, hint, verify, record, fold-done.' },
        slot: { type: 'string', description: 'Slot id (S01..) for begin/fast-try/hint/verify/record.' },
        flag: { type: 'string', description: 'verify: your candidate flag.' },
        via: { type: 'string', description: 'record: fast | manual | fail | missing.' },
        category: { type: 'string', description: 'recall: category filter (crypto|web|reverse|misc|forensics|pwn|osint).' },
        query: { type: 'string', description: 'recall: signal keywords, e.g. "IQ samples BPSK viterbi".' },
        level: { type: 'number', description: 'hint: force level 1..3 (default: next).' },
        note: { type: 'string', description: 'record: optional one-line note (no flag content).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          output: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: String((value && value.output) || '') }],
    },
    async execute(args, exec) {
      const action = String(args.action || '').trim()
      if (REDDRILL_ACTIONS.indexOf(action) < 0) {
        throw new Error(`unknown redrill action ${JSON.stringify(action)}; expected one of: ${REDDRILL_ACTIONS.join(', ')}`)
      }
      if (action !== 'fold-done' && action !== 'recall' && !args.slot) {
        throw new Error(`redrill ${action} requires \`slot\` (S01..)`)
      }
      if (action === 'verify' && !args.flag) {
        throw new Error('redrill verify requires `flag`: your candidate flag string')
      }
      if (action === 'record' && !['fast', 'manual', 'fail', 'missing'].includes(args.via)) {
        throw new Error('redrill record requires `via`: fast | manual | fail | missing')
      }
      const engineDir = resolveEngine(cfg.engineDir)
      const python = cfg.python || resolvePython(engineDir)
      const argv = ['redrill', action]
      if (args.slot) argv.push('--slot', String(args.slot))
      if (action === 'verify') argv.push('--flag', String(args.flag))
      if (action === 'record') { argv.push('--via', String(args.via)); if (args.note) argv.push('--note', String(args.note)) }
      if (action === 'hint' && args.level) argv.push('--level', String(args.level))
      if (action === 'recall') {
        argv.length = 2 // recall 走引擎 recall 子命令（闭卷过滤在引擎内）
        argv[0] = 'recall'
        if (args.category) argv.push('--category', String(args.category))
        if (args.query) argv.push('--query', String(args.query))
      }
      const { code, stdout, stderr } = await runEngine(argv, {
        python, engineDir, timeoutMs: cfg.timeoutSeconds * 1000, maxOutputChars: cfg.maxOutputChars,
        signal: exec.signal,
      })
      // verify MISS / fast-try MISS 是领域结果（rc=1），正常返回不抛异常
      const infraFail = code !== 0 && !/^\[redrill\]/m.test(String(stdout || ''))
      if (infraFail) {
        throw new Error(`redrill ${action} engine failure (rc=${code}): ${truncate(stderr || stdout || '(no output)', 400)}`)
      }
      let out = String(stdout || stderr || '')
      // fold-done 成功后：把下一折盲副本 stage 进训练工作区（Host 侧动作，
      // agent 不接触引擎路径；新副本就位后才能开解下一折）。
      let staged = ''
      if (action === 'fold-done' && code === 0 && redrillWorkspaceDir) {
        try {
          const st = await runEngine(['redrill', 'status', '--as-json'], { python, engineDir, timeoutMs: 30000, maxOutputChars: 30000 })
          const sl = String(st.stdout || '').split('\n').find((x) => x.trim().startsWith('{'))
          const sb = sl ? JSON.parse(sl) : null
          if (sb && sb.status === 'active' && sb.fold && sb.fold <= (sb.folds || 0)) {
            staged = await stageFoldSlots(sb.fold)
          }
        } catch (err) {
          out += `\n[host] 下一折盲副本 stage 失败：${err.message || err}；请在「训练场」页重试 --resume 或反馈。`
        }
        if (staged) out += `\n[host] ${staged}。开始下一折：逐题 begin → … → record，完成后再次 fold-done。`
      }
      return { action, ok: code === 0, output: truncate(out, cfg.maxOutputChars) }
    },
    presentCall(args) {
      const slot = args.slot ? ` ${args.slot}` : ''
      return { card: 'terminal', title: `redrill ${args.action}${slot}`, description: 'Closed-book training runner (engine-gated)' }
    },
    presentResult(args, { isError, content }) {
      const value = typeof content === 'object' ? content : {}
      return {
        card: 'terminal',
        title: `redrill ${args.action}${args.slot ? ' ' + args.slot : ''}`,
        rawOutput: String(value.output || '').slice(0, 4000),
        exit: { code: isError ? 1 : 0 },
      }
    },
  })

  // ------------------------------------------------------------------
  // [ablation 2026-12-01] 消融测试 runner 工具（题库精炼/系统演进共用）。
  // 动词白名单按角色开放，但真正的守门在引擎：trial 状态机校验候选提交
  // 时序、report 物理复核 flag、eval-submit 校验 verdict schema。
  //   submit-candidates：ctf-gen 预设（refine 候选描述，缺字段/缺 direction 拒）
  //   submit            ：ctf-create 预设（evolve 候选变更，rel 必须命中白名单）
  //   report            ：ctf-quick 消融会话（指标机器采集，自报 correct 被复核覆盖）
  //   eval-submit       ：ctf-evaluate 预设（verdict=pass|concern|fail）
  //   status            ：任意会话只读
  // ------------------------------------------------------------------
  const ABLATION_ACTIONS = ['submit-candidates', 'submit', 'report', 'eval-submit', 'status']
  ctx.tools.register({
    name: 'ablation',
    description: 'Ablation-bench runner for the CTFpilot refinery/evolution workflow. submit-candidates(trial, json): knowledge engineer submits N candidate case-card descriptions [{direction, name, payload{signals…attempts}}]; submit(trial, json): create engineer registers a candidate harness change {intent, expected_gain, complexity_note, files:[{rel, staging, summary}]} (rel must hit the target whitelist); report(trial, variant, round, item, correct): quick-solve ablation session reports one run — the engine physically re-verifies the flag against the ledger and aggregates tokens/steps from the trial tag, the self-reported value is advisory only; eval-submit(trial, variant, json): evaluation officer submits {verdict pass|concern|fail, score 0..1, defects[], complexity_note "O(...)"}; status(trial): read the trial state.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'One of: submit-candidates, submit, report, eval-submit, status.' },
        trial: { type: 'string', description: 'Trial id (ab-NNNN refine / ev-NNNN evolve).' },
        variant: { type: 'string', description: 'report/eval-submit: variant id (v0..vN).' },
        round: { type: 'number', description: 'report: round number (1-based).' },
        item: { type: 'string', description: 'report: challenge name of this run.' },
        correct: { type: 'number', description: 'report: 1 if you extracted the flag, 0 otherwise (engine re-verifies).' },
        json: { type: 'string', description: 'submit-candidates/submit/eval-submit: the JSON payload as a string.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          output: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: String((value && value.output) || '') }],
    },
    async execute(args, exec) {
      const action = String(args.action || '').trim()
      if (ABLATION_ACTIONS.indexOf(action) < 0) {
        throw new Error(`unknown ablation action ${JSON.stringify(action)}; expected one of: ${ABLATION_ACTIONS.join(', ')}`)
      }
      if (action === 'submit-candidates' || action === 'submit') {
        if (!args.trial || !args.json) throw new Error(`ablation ${action} requires \`trial\` and \`json\``)
      }
      if (action === 'report' && (!args.trial || !args.variant)) {
        throw new Error('ablation report requires `trial` and `variant`')
      }
      if (action === 'eval-submit' && (!args.trial || !args.variant || !args.json)) {
        throw new Error('ablation eval-submit requires `trial`, `variant` and `json`')
      }
      if (action !== 'status' && !args.trial) throw new Error(`ablation ${action} requires \`trial\``)
      const engineDir = resolveEngine(cfg.engineDir)
      const python = cfg.python || resolvePython(engineDir)
      let argv
      if (action === 'submit-candidates') argv = ['refine', 'submit', '--trial', String(args.trial), '--json', String(args.json)]
      else if (action === 'submit') argv = ['evolve', 'submit', '--trial', String(args.trial), '--json', String(args.json)]
      else if (action === 'report') {
        argv = ['refine', 'report', '--trial', String(args.trial), '--variant', String(args.variant)]
        if (args.round) argv.push('--round', String(Math.max(1, Math.round(args.round))))
        if (args.item) argv.push('--item', String(args.item))
        if (args.correct === 0 || args.correct === 1) argv.push('--correct', String(args.correct))
      } else if (action === 'eval-submit') {
        argv = ['refine', 'eval-submit', '--trial', String(args.trial), '--variant', String(args.variant), '--json', String(args.json)]
      } else {
        argv = ['refine', 'status']
        if (args.trial) argv.push('--trial', String(args.trial), '--as-json')
      }
      const { code, stdout, stderr } = await runEngine(argv, {
        python, engineDir, timeoutMs: Math.max(cfg.timeoutSeconds * 1000, 60000), maxOutputChars: cfg.maxOutputChars,
        signal: exec.signal,
      })
      // 拒绝类（rc=2 + [error] 行）是领域结果：正常返回交给 agent 修正重交。
      const infraFail = code !== 0 && !/\[error\]|\[refine\]|\[evolve\]|\[ablation\]/m.test(String(stdout || ''))
      if (infraFail) {
        throw new Error(`ablation ${action} engine failure (rc=${code}): ${truncateDiagnostic(stderr || stdout || '(no output)', 400)}`)
      }
      const result = { action, ok: code === 0, output: truncate(String(stdout || stderr || ''), cfg.maxOutputChars) }
      if (action === 'report' && code === 0) completeAblationReport(exec, args)
      return result
    },
    presentCall(args) {
      const v = args.variant ? ` ${args.variant}` : ''
      return { card: 'terminal', title: `ablation ${args.action}${args.trial ? ' ' + args.trial : ''}${v}`, description: 'Ablation bench runner (engine-gated)' }
    },
    presentResult(args, { isError, content }) {
      const value = typeof content === 'object' ? content : {}
      return {
        card: 'terminal',
        title: `ablation ${args.action} ${args.trial || ''}`.trim(),
        rawOutput: String(value.output || '').slice(0, 4000),
        exit: { code: isError ? 1 : 0 },
      }
    },
  })

  // ------------------------------------------------------------------
  // submit-confirmation gate: model proposes a submit; a human card
  // under the answer confirms before anything reaches the ledger.
  // ------------------------------------------------------------------

  // The plugin cannot import zod (not installed next to it); the registry
  // only duck-types `.parse()` on the schemas, and the wire payloads are
  // built by hand from session events below, so a minimal shim is enough.
  const zod = {
    object: fields => ({ parse: v => v }),
    string: () => ({ parse: v => v }),
    number: () => ({ parse: v => v }),
    boolean: () => ({ parse: v => v }),
    array: item => ({ parse: v => v }),
    record: (key, value) => ({ parse: v => v }),
    union: parts => ({ parse: v => v }),
    null: () => ({ parse: v => v }),
    literal: () => ({ parse: v => v }),
  }

  /** Parse tool arguments JSON (best-effort; the fold treats parse errors as unadmitted). */
  function parseArguments(raw) {
    try { return JSON.parse(String(raw || '')) } catch { return null }
  }

  ctx.tools.register({
    name: 'propose_submit',
    description: [
      'Submit one confirmed flag to CTFPilot for human-verified accounting.',
      'Call this when you hold a flag the user should confirm before it is recorded into the engine ledger.',
      'After the call, a confirmation card appears below your answer; the user confirms there before anything is recorded.',
      'Do NOT print the flag again in prose afterwards — the card carries it.',
      'Parameters: flag (the flag string, required), title (short card heading), brief (one-line description of what was solved),',
      'category (one of crypto/web/reverse/misc/forensics/pwn/osint), challenge (challenge name/path for the ledger row).',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        flag: { type: 'string', description: 'The flag string to submit.' },
        title: { type: 'string', description: 'Short card heading (e.g. "Crypto Easy").' },
        brief: { type: 'string', description: 'One-line description of what was solved.' },
        category: { type: 'string', description: 'Category: crypto|web|reverse|misc|forensics|pwn|osint.' },
        challenge: { type: 'string', description: 'Challenge name or path, used for the ledger row.' },
      },
      required: ['flag', 'title', 'brief', 'category'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string' },
          title: { type: 'string' },
          invitation: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: 'Card shown below your answer. Do not restate it. ' + value.invitation }],
    },
    async execute(args) {
      // NOTE: do NOT session.append tool/call or tool/result here — the tool
      // executor batch logs both around this body (batch.ts start/commit);
      // duplicate entries would corrupt the log. The fold below reads the
      // framework-logged events; nothing else is needed for admission.
      const title = String(args.title || '提交确认')
      return {
        action: 'submit',
        title,
        invitation: 'The user confirms the flag via the card below before it is recorded.',
      }
    },
    presentCall(args) {
      const flagPart = args.flag ? ` ${String(args.flag).slice(0, 60)}` : ''
      return { card: 'terminal', title: 'propose_submit · ' + (args.title || ''), description: 'propose a submit ' + flagPart }
    },
    presentResult(args, { isError, content }) {
      const value = typeof content === 'object' ? content : {}
      return {
        card: 'terminal',
        title: 'propose_submit · ' + (args.title || ''),
        rawOutput: `${value.invitation || ''}`,
        exit: { code: isError ? 1 : 0 },
      }
    },
  })

  // Session projection unit keyed `ctfpilot`: live proposals folded from
  // tool/call + tool/result, confirmed rows folded from command/run + done.
  // The browser half reads it through useProjection('ctfpilot'). Guarded:
  // a non-web profile may not expose the registry.
  if (ctx.sessionProjections && typeof ctx.sessionProjections.register === 'function') {
    await ctx.sessionProjections.register({
      key: 'ctfpilot',
      stateSchema: zod.object({}),
      // Additive internal pending map: old checkpoints self-heal without a
      // version reset, and the public wire shape remains proposals/confirmed.
      stateVersion: 1,
      init: () => ({ live: {}, confirmed: [], pending: {} }),
      apply: (state, event) => {
        const prev = state && typeof state === 'object' ? state : {}
        const live = prev.live && typeof prev.live === 'object' ? prev.live : {}
        const confirmed = Array.isArray(prev.confirmed) ? prev.confirmed : []
        const pending = prev.pending && typeof prev.pending === 'object' && !Array.isArray(prev.pending) ? prev.pending : {}
        switch (event.type) {
          case 'tool/call': {
            // The executor logs this BEFORE execute runs (batch.ts start), with
            // the model's raw arguments — folding it admits the proposal.
            const d = event.data || {}
            if (d.name !== 'propose_submit') return state
            const args = parseArguments(d.arguments)
            if (!args || !args.flag) return state
            const id = String(d.callId || '')
            if (!id) return state
            const cur = live[id]
            if (!cur || !cur.proposal) {
              const entry = { callId: id, turn: d.turn, title: String(args.title || '提交确认'),
                brief: String(args.brief || ''), flag: String(args.flag), category: String(args.category || ''),
                challenge: String(args.challenge || '') }
              const nextLive = Object.assign({}, live)
              nextLive[id] = { proposal: entry }
              return { live: nextLive, confirmed, pending }
            }
            return state
          }
          case 'command/run': {
            // A run event is intent only. Pair it by commandId and wait for the
            // official command/done settlement before showing confirmation.
            const d = event.data || {}
            if (d.name !== 'ctf-record-win') return state
            const commandId = String(d.commandId || '')
            if (!commandId || Object.prototype.hasOwnProperty.call(pending, commandId)) return state
            const line = String(d.args || '')
            // optArg lives inside the later command-registration block and is
            // not visible here in an ES module. Keep this parser local.
            const readOption = (name) => {
              const m = line.match(new RegExp(`(?:^|\\s)--${name}\\s+(?:"([^"]*)"|(\\S+))`))
              return m ? (m[1] !== undefined ? m[1] : m[2]) : null
            }
            const flag = readOption('flag')
            if (!flag) return state
            const nextPending = Object.assign({}, pending)
            nextPending[commandId] = {
              flag,
              category: readOption('category') || '',
              name: readOption('name') || '',
            }
            return { live, confirmed, pending: nextPending }
          }
          case 'command/done': {
            const d = event.data || {}
            const commandId = String(d.commandId || '')
            if (!commandId || !Object.prototype.hasOwnProperty.call(pending, commandId)) return state
            const entry = pending[commandId]
            const nextPending = Object.assign({}, pending)
            delete nextPending[commandId]
            // Error, orphan and replayed settlements fail closed. Once a run is
            // settled, a later done with the same id cannot resurrect it.
            if (d.kind !== 'success' || !entry || !entry.flag) {
              return { live, confirmed, pending: nextPending }
            }
            const at = event.seq ?? 0
            const nextConfirmed = confirmed.slice()
            const index = nextConfirmed.findIndex((c) => c && c.flag === entry.flag && c.category === entry.category)
            if (index >= 0) {
              nextConfirmed[index] = { ...nextConfirmed[index], name: nextConfirmed[index].name || entry.name, at }
            } else {
              nextConfirmed.push({ flag: entry.flag, category: entry.category, name: entry.name, at })
            }
            return { live, confirmed: nextConfirmed, pending: nextPending }
          }
          default:
            return state
        }
      },
      wire: {
        viewSchema: zod.object({}),
        view: s => ({
          proposals: Object.fromEntries(
            Object.entries(s.live || {})
              .filter(([, r]) => r && r.proposal)
              .map(([callId, r]) => [callId, r.proposal])),
          confirmed: s.confirmed || [],
        }),
      },
    })

  // 正在解题状态板（界面 2）：投影是【按会话】单元——官方 API：init(header)
  // 每会话调一次、apply(state, event) 喂该会话的原始事件；会话事件从不带
  // sessionId（也没必要带）。2026-11-25 用户实锤「正在解题界面的卡片不能
  // 正确读取到会话结束」的根因就在这里：旧实现以 event.sessionId 为门槛，
  // 折叠恒为空 → /ctf-solving-state 永远返回空 sessions → 卡片的 running
  // 永远不会随 turn/end 翻 false。同源的第二个 bug：flag 扫描只读
  // data.text / data.content，而真实事件正文在 data.message.content——
  // flag 也从未被折叠出来。现语义：
  //   state = 单会话 {mode, label, flags, flagsCount}（不再全局多会话镜像）；
  //   running 一律以官方 turnBoundary 投影为准（agents.turnBoundaryOf /
  //   sessionProjections.stateOf(session,'turnBoundary')，openTurnStartSeq
  //   非 null = 运行中），本投影不再自折叠 running。
  // stateVersion 保持 1：旧检查点形状 {sessions:{...}} 经恒等 parse 后由
  // apply/view 的默认值自愈，无需版本迁移抛错。
  if (ctx.sessionProjections && typeof ctx.sessionProjections.register === 'function') {
    try {
      solveProjHandle = await ctx.sessionProjections.register({
        key: 'ctfsolve',
        stateSchema: zod.object({}),
        stateVersion: 1,
        init: (header) => {
          // header 是会话启动头（含 agentPreset）：直接恢复模式，不等事件。
          const preset = String((header && header.agentPreset) || '')
          const m = preset === 'ctf-quick' ? 'quick' : preset === 'ctf-deep' ? 'deep' : ''
          return { mode: m, label: m ? modeLabel(m) : '', flags: [], flagsCount: [] }
        },
        apply: (state, event) => {
          const prev = state && typeof state === 'object' ? state : {}
          let mode = typeof prev.mode === 'string' ? prev.mode : ''
          let label = typeof prev.label === 'string' ? prev.label : ''
          let flags = Array.isArray(prev.flags) ? prev.flags : []
          let flagsCount = Array.isArray(prev.flagsCount) ? prev.flagsCount : []
          let changed = false

          if (event.type === 'command/run') {
            const d = event.data || {}
            if (d.name === 'ctf-solve-start') {
              const a = parseSolveStartArgs(String(d.args || ''))
              const m = MODES[a.mode] ? a.mode : 'deep'
              if (mode !== m) { mode = m; label = modeLabel(m); changed = true }
            }
          }
          // 网关通道的解题启动不写 command/run（这正是走数据网关的原因），
          // 但预设切换会落 agent-preset/selected 事件——同样能恢复模式口径。
          if (event.type === 'agent-preset/selected') {
            const preset = String((event.data && event.data.agentPreset) || '')
            const m = preset === 'ctf-quick' ? 'quick' : preset === 'ctf-deep' ? 'deep' : ''
            if (m && mode !== m) { mode = m; label = modeLabel(m); changed = true }
          }
          let flagText = ''
          if (event.type === 'assistant/message' || event.type === 'tool/result') {
            // 正文在 data.message.content（官方 v4 事件形态）；兼容字符串与
            // 旧形态 data.text/data.content。
            const d = event.data || {}
            const msg = d.message && typeof d.message === 'object' ? d.message : null
            const content = (msg && Array.isArray(msg.content)) ? msg.content
              : (Array.isArray(d.content) ? d.content : null)
            flagText = typeof d.text === 'string' ? d.text
              : content ? content.map((c) => (c && typeof c.text === 'string') ? c.text : '').join('')
                : ''
          } else if (event.type === 'tool/call') {
            // propose_submit 的 tool/call 在执行前落日志：不必等工具结果或长验证，
            // 模型一旦给出候选，状态板即可复制。它不是平台验证成功信号。
            const d = event.data || {}
            if (d.name === 'propose_submit') {
              const args = parseArguments(d.arguments)
              if (args && args.flag) flagText = String(args.flag)
            }
          }
          if (flagText) {
            let cloned = false
            const ensureFlags = () => {
              if (cloned) return
              flags = flags.slice()
              flagsCount = flagsCount.slice()
              cloned = true
            }
            for (const f of scanFlags(flagText)) {
              const i = flags.indexOf(f)
              if (i < 0) { ensureFlags(); flags.push(f); flagsCount.push(1); changed = true }
              else if ((flagsCount[i] || 1) < 99) { ensureFlags(); flagsCount[i] = (flagsCount[i] || 1) + 1; changed = true }
            }
          }
          if (!changed) return state
          return { mode, label, flags, flagsCount }
        },
        wire: {
          viewSchema: zod.object({}),
          view: (s) => {
            const st = s && typeof s === 'object' ? s : {}
            return {
              mode: typeof st.mode === 'string' ? st.mode : '',
              label: typeof st.label === 'string' ? st.label : '',
              flags: Array.isArray(st.flags) ? st.flags : [],
              flagsCount: Array.isArray(st.flagsCount) ? st.flagsCount : [],
            }
          },
        },
      })
      // 变更镜像：onChanged(session, key, value, seq) —— 维护模块级镜像，
      // 供无参轮询（旧客户端）与未显式传 sid 的会话兜底展示。
      if (typeof ctx.sessionProjections.onChanged === 'function') {
        ctx.sessionProjections.onChanged((session, key, value) => {
          if (key !== 'ctfsolve' || !session || !session.id) return
          solvingState = { sessions: { ...solvingState.sessions, [String(session.id)]: value } }
        })
      }
    } catch { /* HMR 重复激活：保留首个注册 */ }
  }
  }

  // Human commands (browser-invocable): the confirmation card executes
  // `/ctf-record-win --name ... --category ... --flag ...` through
  // ctx.remote.commands.execute; `/ctf-dashboard` feeds the sidebar panel.
  // Guarded like the projection above — non-web profiles lack the registry.
  function engineRoot() {
    return resolveEngine(config.engineDir || '')
  }

  // ------------------------------------------------------------------
  // record-win 待补队列（write-ahead；纯函数见模块级 PENDING 区）。
  // 引擎不可用期间用户确认的战绩先落盘 <engineRoot>/.pending-wins.jsonl，
  // 引擎恢复后自动补记账。写入 tmp+rename 原子替换；入口 name+flag 去重。
  // ------------------------------------------------------------------
  const pendingWinsFile = (dir) => path.join(dir, PENDING_WINS_NAME)
  /** 面板用的待补战绩视图（网关 dashboard 附加字段）：每次现读队列文件
   *  （微秒级 fs），不走签名缓存——入队/摘除都作废看板缓存，这里的值
   *  与缓存快照同拍。条目截断 8 条防毒丸刷屏，flag 截新 64 字符。 */
  function readPendingWinsView(dir) {
    try {
      const f = pendingWinsFile(dir)
      if (!existsSync(f)) return { count: 0, items: [] }
      const items = parsePendingWins(readFileSync(f, 'utf8'))
        .filter((r) => !r.bad && r.entry && r.entry.name)
        .map((r) => ({ ts: r.entry.ts || '', name: r.entry.name, category: r.entry.category || '', flag: String(r.entry.flag || '').slice(0, 64), attempts: Number(r.entry.attempts) || 0, stuck: !!r.entry.stuck }))
      return { count: items.length, items: items.slice(0, 8) }
    } catch { return { count: 0, items: [] } }
  }
  function countPendingWins(dir) {
    try {
      const f = pendingWinsFile(dir)
      return existsSync(f) ? parsePendingWins(readFileSync(f, 'utf8')).length : 0
    } catch { return 0 }
  }
  function queuePendingWin(dir, entry) {
    const file = pendingWinsFile(dir)
    try {
      const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
      const merged = mergePendingWin(existing, entry)
      const tmp = file + '.tmp'
      writeFileSync(tmp, merged.lines.join('\n') + (merged.lines.length ? '\n' : ''), 'utf8')
      renameSync(tmp, file)
      return { queued: !merged.deduped, deduped: merged.deduped, total: merged.total, error: '' }
    } catch (e) {
      return { queued: false, deduped: false, total: 0, error: String((e && e.message) || e) }
    }
  }
  /** 补记账：逐条重放 record-win。引擎 rc=0 → 摘除；"requires" 参数拒绝 →
   *  摘除并落错误日志（入口已校验，此类属调用方 bug，防毒丸堵队列）；其余
   *  keep（attempts+1，达上限标 stuck 永久留存等人工）；runEngine 进程级
   *  失败（起不来/超时/abort）→ 保留原条目并停止本轮（引擎环境整体不可用
   *  时不多烧）。已知窗口：引擎落账成功与队列回写之间进程被杀会重放一次
   *  （引擎 record-win 无 name+flag 去重，极少概率多一行重复战绩行）——
   *  接受人审卡片天然防连点，两害相权取防丢账。 */
  async function drainPendingWins({ python, engineDir, signal }) {
    if (pendingDrainInFlight) return { done: 0, left: 0, stopped: false, busy: true }
    const file = pendingWinsFile(engineDir)
    if (!existsSync(file)) return { done: 0, left: 0, stopped: false }
    let items
    try { items = parsePendingWins(readFileSync(file, 'utf8')) } catch { return { done: 0, left: 0, stopped: false } }
    if (!items.length) return { done: 0, left: 0, stopped: false }
    pendingDrainInFlight = true
    let done = 0
    const kept = []
    let stopped = false
    let mutated = false
    try {
      for (const item of items) {
        if (item.bad) { kept.push(item.raw); continue }
        const e = item.entry
        if (e.stuck || e.attempts >= PENDING_WINS_MAX_ATTEMPTS) { kept.push(encodePendingWin({ ...e, stuck: true })); continue }
        try {
          const argv = ['record-win', '--name', e.name, '--category', e.category, '--flag', e.flag]
          if (e.mode) argv.push('--mode', e.mode)
          if (e.summary) argv.push('--summary', e.summary)
          const { code, stdout, stderr } = await runEngine(argv, { python, engineDir, timeoutMs: 120000, maxOutputChars: 8000, signal })
          const outcome = pendingWinOutcome(code, stdout, stderr)
          if (outcome === 'ok') {
            done++
            mutated = true
            writeOpsLog(engineDir, { level: 'info', event: 'pending-win-replayed', name: e.name.slice(0, 80), result: 'ok' })
          } else if (outcome === 'bad') {
            mutated = true
            logError(engineDir, 'pending-win', new Error(`engine rejected entry (dropped): ${e.name} — ${String(stderr || stdout || '').slice(0, 200)}`), 'drain')
            writeOpsLog(engineDir, { level: 'error', event: 'pending-win-dropped', name: e.name.slice(0, 80) })
          } else {
            const next = { ...e, attempts: e.attempts + 1, lastError: `engine exit=${code}`, stuck: e.attempts + 1 >= PENDING_WINS_MAX_ATTEMPTS }
            kept.push(encodePendingWin(next))
            mutated = true
            if (next.stuck) {
              logError(engineDir, 'pending-win', new Error(`entry stuck after ${next.attempts} attempts (kept for manual replay): ${e.name} — ${next.lastError}`), 'drain')
              writeOpsLog(engineDir, { level: 'error', event: 'pending-win-stuck', name: e.name.slice(0, 80), attempts: next.attempts })
            }
          }
        } catch (err) {
          kept.push(encodePendingWin({ ...e, lastError: String((err && err.message) || err).slice(0, 200) }))
          mutated = true
          stopped = true
          break
        }
      }
    } finally {
      try {
        if (mutated) {
          const tmp = file + '.tmp'
          writeFileSync(tmp, kept.length ? kept.join('\n') + '\n' : '', 'utf8')
          renameSync(tmp, file)
          if (done > 0 || kept.length !== items.length) invalidateDashboardSnapshot()
        }
      } catch (e) {
        try { logError(engineDir, 'pending-win', new Error(`queue rewrite failed: ${String((e && e.message) || e)}`), 'drain') } catch { /* 二次失败不吞原流程 */ }
      }
      pendingDrainInFlight = false
    }
    return { done, left: kept.length, stopped }
  }
  /** 引擎恢复即补账的统一入口（fire-and-forget）：解释器就绪才 drain，
   *  不可用静默留存（下轮 dashboard/record-win 再试）。 */
  function tryDrainPendingWins() {
    try {
      const dir = engineRoot()
      const python = config.python || resolvePython(dir)
      const p = drainPendingWins({ python, engineDir: dir })
      if (p && typeof p.catch === 'function') p.catch(() => {})
    } catch { /* 引擎/解释器暂不可用：队列留存 */ }
  }
  // 启动 3s 后补一次账（不阻塞插件装载；unref 不拖住进程）
  try { setTimeout(() => { tryDrainPendingWins() }, 3000).unref?.() } catch { /* 非 node timer 环境 */ }

  /* 看板快照：接入通用签名缓存层（见模块级 signedCache）。失效由「数据源签名」
   * 驱动（官方投影/缓存模式——数据源不变则缓存永远有效，变了立即失效），替代
   * 旧的 15s TTL。引擎 dashboard 的唯一数据源是账本 SQLite（build_dashboard_data
   * 全部查询落在这一个库），一切写入（solve/learn/record-win/rsi/arena）都改文件
   * mtime+size → 签名完备。实测全量聚合约 1.8-2s（13 万行 attempts），面板反复
   * 打开不应反复付出这笔冷启动。 */

  /** 作废看板快照，下次读取重新查询引擎。 */
  function invalidateDashboardSnapshot() {
    cacheDel('dashboard')
  }

  async function engineDashboard() {
    const dir = engineRoot()
    // 取样在跑引擎之前：若引擎执行期间账本被并发写入，签名记录的是旧值，
    // 下次读取签名变化 → 自动重查，不会把并发写入后的陈旧数据长期缓存。
    const sig = ledgerSig(dir)
    const hit = cacheGet('dashboard', sig)
    if (hit !== undefined) return hit
    const python = config.python || resolvePython(dir)
    const { stdout } = await runEngine(['dashboard', '--json'], {
      python, engineDir: dir, timeoutMs: 30000, maxOutputChars: 500000,
    })
    let blob
    try {
      blob = JSON.parse(stdout)
    } catch {
      // 新数据解析失败时保留旧快照（若有），避免把可用页面打崩。
      // 注意 cacheGet('dashboard', sig) 在本次调用开头已确认 MISS（同签名
      // 再查仍 MISS 是恒真），必须直接取最近一次快照的 value。
      const stale = signedCache.get('dashboard')
      if (stale !== undefined) return stale.value
      throw new Error('engine dashboard JSON parse failed')
    }
    cacheSet('dashboard', sig, blob)
    // 待补战绩队列（write-ahead）：每次现读——入队/摘除都作废看板缓存，
    // 面板从任一 tab 的 header 徽章与「正在解题」卡片都能看到（0.4.3）。
    blob.pendingWins = readPendingWinsView(dir)
    // dashboard 走通 = 引擎链路健康 → 顺手补账（write-ahead 队列；内部有
    // 防重入与空队列快退，看板高频轮询下近零成本；失败静默留存下轮再试）。
    tryDrainPendingWins()
    return blob
  }

  // 命令 handler 注册表（2026-11-20）：命令通道与 HTTP 数据网关共用同一批
  // 包装后 handler——网关按 <cmd> 名取用，零逻辑重复，错误日志双通道同源。
  const commandHandlerRegistry = new Map()
  /** HTTP 数据网关是否已挂载（2026-11-26：ctf-doctor 与网关 inject 共用；
   *  声明必须在命令注册块之外的模块作用域——块内声明会让网关注入回调
   *  取不到（ReferenceError: gatewayMounted is not defined，曾致测试全崩）。 */
  let gatewayMounted = false

  if (ctx.commands && typeof ctx.commands.register === 'function') {
  // 命令注册统一包装：**吞错降级禁用**（2026-11-19 用户令）。任何命令返回
  // {kind:'error'} 或直接抛异常，都自动落盘 ctfpilot-errors.log（error 上屏
  // 之外的第二通道）；抛异常再补一条 error 结果上屏——失败必须显形，绝不静默。
  // via 标记区分来源：'command'（会话命令通道，command/run+done 落会话日志）/
  // 'gateway'（HTTP 数据网关，零会话事件）——错误日志里一眼看出失败在哪条通道。
  const registerCommand = (def) => {
    const wrapped = async (args) => {
      const label = `cmd:${def.name || '(unnamed)'}`
      const via = args && args.via === 'gateway' ? 'gateway' : 'command'
      const rid = (args && args.rid) || nextRid(via === 'gateway' ? 'gw' : 'cmd')
      const t0 = Date.now()
      try {
        const out = await def.handler(args)
        const ms = Date.now() - t0
        const isErr = Boolean(out && out.kind === 'error')
        if (isErr) {
          logError(engineRoot(), label, new Error(String(out.text || '(error without text)')), via === 'gateway' ? 'gateway-error-result' : 'error-result', `ms=${ms} rid=${rid}`, rid)
          writeOpsLog(engineRoot(), { level: 'error', event: 'command', name: def.name, via, rid, ms, kind: 'error-result', text: String(out && out.text || '').slice(0, 300) })
        } else if (!OPS_QUIET.has(def.name) || ms > 3000) {
          writeOpsLog(engineRoot(), { level: 'info', event: 'command', name: def.name, via, rid, ms, kind: out && out.kind, textLen: String(out && out.text || '').length })
        }
        return out
      } catch (err) {
        const ms = Date.now() - t0
        logError(engineRoot(), label, err, via === 'gateway' ? 'gateway-throw' : 'throw', `ms=${ms} rid=${rid}`, rid)
        writeOpsLog(engineRoot(), { level: 'error', event: 'command', name: def.name, via, rid, ms, kind: 'throw', error: String((err && err.message) || err).slice(0, 300) })
        return { kind: 'error', text: `${def.name} 内部异常：${String((err && err.message) || err)}` }
      }
    }
    commandHandlerRegistry.set(def.name, wrapped)
    return ctx.commands.register({ ...def, handler: wrapped })
  }

  registerCommand({
    name: 'ctf-record-win',
    description: 'Record a user-confirmed solve into the CTFPilot engine ledger.',
    input: { hint: '--name N --category C --flag F [--mode M] [--summary S]' },
    handler: async ({ rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const name = optArg(line, 'name')
      const cat = optArg(line, 'category')
      const flag = optArg(line, 'flag')
      if (!name || !cat || !flag) {
        return { kind: 'error', text: 'ctf-record-win 需要 --name、--category 和 --flag；卡片会自动补齐。' }
      }
      const argv = ['record-win', '--name', name, '--category', cat, '--flag', flag]
      const mode = optArg(line, 'mode')
      if (mode) argv.push('--mode', mode)
      const sumRe = line.match(/--summary\s+(?:"([^"]*)"|(.+))\s*$/)
      const summary = sumRe ? (sumRe[1] !== undefined ? sumRe[1] : sumRe[2]).trim().replace(/["']+$/g, '') : ''
      if (summary) argv.push('--summary', summary)
      const engineDir = engineRoot()
      // Write-ahead 兜底（2026-12-01）：解释器探测失败 / 引擎进程起不来 /
      // 引擎非 0 退出（记账未落账）→ 战绩先入 .pending-wins.jsonl，替换旧版
      // 「resolvePython 在 try 外抛 → 内部异常弹窗 → 战绩蒸发」的行为。
      const queueIt = (reason) => {
        const q = queuePendingWin(engineDir, { name, category: cat, flag, mode, summary })
        writeOpsLog(engineDir, { level: 'warn', event: 'record-win-queued', name: name.slice(0, 80), reason: String(reason).slice(0, 120), queued: q.queued, deduped: q.deduped })
        if (q.queued) invalidateDashboardSnapshot()
        const where = q.deduped
          ? '与队列中已有条目一致，未重复入队。'
          : q.queued
            ? `已写入待补队列（队列现 ${q.total} 条），引擎恢复后自动补记账——请勿手动重复记录。`
            : `⚠ 待补队列写入也失败：${q.error}。请手动抄录保留本条战绩：--name "${name}" --category "${cat}" --flag "${flag}"。`
        return {
          kind: 'error',
          text: `⚠ 引擎暂不可用，本次记账未落账：${reason}\n${where}\n修复：winget install -e --id Python.Python.3.12（装好约 15 秒内自动生效，无需重启 DSH）；或设 CTFPILOT_PYTHON 指向现有解释器。\n诊断：/ctf-doctor`,
        }
      }
      let python = ''
      try {
        python = config.python || resolvePython(engineDir)
      } catch (err) {
        return queueIt(String((err && err.message) || err).split('\n')[0])
      }
      try {
        const { code, stdout, stderr } = await runEngine(argv, { python, engineDir, timeoutMs: 120000, maxOutputChars: 8000, signal })
        if (code !== 0) {
          const out = `${String(stdout || '')}\n${String(stderr || '')}`
          if (/record-win requires/.test(out)) {
            return { kind: 'error', text: `记录失败：引擎拒绝参数（rc=${code}）——${out.trim().slice(0, 300)}` }
          }
          return queueIt(`引擎退出码 ${code}（记账未确认落账）：${out.trim().slice(0, 160)}`)
        }
        invalidateDashboardSnapshot()
        tryDrainPendingWins()
        const pendingCount = countPendingWins(engineDir)
        return { kind: 'success', text: `已记入引擎账本：${name}（${cat}）— ${flag}${pendingCount ? `；另有 ${pendingCount} 条暂存战绩待补记账（引擎侧自动进行）` : ''}` }
      } catch (err) {
        const msg = String((err && err.message) || err)
        if (/failed to start engine|engine aborted/.test(msg)) return queueIt(msg.split('\n')[0])
        return { kind: 'error', text: `记录失败：${msg}` }
      }
    },
  })

  registerCommand({
    name: 'ctf-dashboard',
    description: 'Load the CTFPilot engine dashboard data (challenges, detectors, lessons) as JSON.',
    handler: async () => {
      try {
        const blob = await engineDashboard()
        return { kind: 'success', text: JSON.stringify(blob) }
      } catch (err) {
        return { kind: 'error', text: `CTFPilot 数据读取失败：${err.message || err}` }
      }
    },
  })

  // 单题详情：元数据 + 尝试时间线 + 该题经验，供侧栏详情页渲染。
  // 签名缓存：key 按题（id/name），sig 用账本签名（同 dashboard 数据源）——
  // 任何写账本（record-win/solve/learn）都改 mtime → 所有题的详情缓存整体失效，
  // 不需逐题作废；Host 常驻下同一题反复点开（返回看板再进）零引擎冷启动。
  registerCommand({
    name: 'ctf-challenge-detail',
    description: 'Load one challenge\'s full ledger record (metadata, attempt timeline, lessons) as JSON.',
    handler: async ({ rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const idM = line.match(/--id\s+(\d+)/)
      const name = optArg(line, 'name')
      if (!idM && !name) {
        return { kind: 'error', text: 'ctf-challenge-detail 需要 --id N 或 --name NAME' }
      }
      try {
        const dir = engineRoot()
        const sig = ledgerSig(dir)
        const cacheKey = `detail:${idM ? 'id:' + idM[1] : 'name:' + name}`
        const hit = cacheGet(cacheKey, sig)
        if (hit !== undefined) return { kind: 'success', text: hit }
        const python = config.python || resolvePython(dir)
        const argv = ['challenge-detail']
        if (idM) argv.push('--id', idM[1])
        if (name) argv.push('--name', name)
        const { stdout } = await runEngine(argv, {
          python, engineDir: dir, timeoutMs: 15000, maxOutputChars: 200000,
        })
        cacheSet(cacheKey, sig, stdout)
        return { kind: 'success', text: stdout }
      } catch (err) {
        return { kind: 'error', text: `CTFPilot 详情读取失败：${err.message || err}` }
      }
    },
  })

  // 单张经验卡详情（0.4.6 交付整改：经验卡只能看 300 字截断简摘，无法看
  // 全文与本件本体）：全库字段 + 关联题 + writeup 本体（有则带 32KB 正文
  // 与绝对路径）。签名缓存同 challenge-detail（同一账本数据源）。纯读。
  registerCommand({
    name: 'ctf-lesson-detail',
    description: "Load one lesson card's full record (when-to-use, full snippet, tags, link stats, source challenge, writeup body) as JSON.",
    handler: async ({ rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const idM = line.match(/--id\s+(\d+)/)
      if (!idM) {
        return { kind: 'error', text: 'ctf-lesson-detail 需要 --id N（看板 lessons[].id）' }
      }
      try {
        const dir = engineRoot()
        const sig = ledgerSig(dir)
        const cacheKey = `lesson-detail:${idM[1]}`
        const hit = cacheGet(cacheKey, sig)
        if (hit !== undefined) return { kind: 'success', text: hit }
        const python = config.python || resolvePython(dir)
        const argv = ['lesson-detail', '--id', idM[1]]
        const { code, stdout, stderr } = await runEngine(argv, {
          python, engineDir: dir, timeoutMs: 15000, maxOutputChars: 200000, signal,
        })
        // not-found 走引擎 stdout 的 [error] 行 + exit 2（log() 写 stdout）；
        // 崩溃/超时才走 stderr。两者都不透传成 success——客户端拿到的
        // 必须是可渲染的 error 文本。
        const so = String(stdout || '')
        if (/^\[error\]/m.test(so) || !so.trim()) {
          const detail = /error\]/.test(so) || so.trim().length ? so.trim() : String(stderr || `引擎退出码 ${code}，无输出`)
          return { kind: 'error', text: `CTFPilot 经验卡详情读取失败：${detail.slice(0, 400)}` }
        }
        cacheSet(cacheKey, sig, stdout)
        return { kind: 'success', text: stdout }
      } catch (err) {
        return { kind: 'error', text: `CTFPilot 经验卡详情读取失败：${err.message || err}` }
      }
    },
  })

  registerCommand({
    name: 'ctf-stats',
    description: 'Show compact CTFPilot engine statistics.',
    handler: async ({ rawInput, signal }) => {
      const engineDir = engineRoot()
      // 签名缓存：同 dashboard 数据源（账本库），写入必改 mtime 自动失效。
      const sig = ledgerSig(engineDir)
      const hit = cacheGet('stats', sig)
      if (hit !== undefined) return { kind: 'success', text: hit }
      const python = config.python || resolvePython(engineDir)
      try {
        const { stdout } = await runEngine(['stats'], { python, engineDir, timeoutMs: 30000, maxOutputChars: 4000, signal })
        const text = String(stdout || '').trim()
        cacheSet('stats', sig, text)
        return { kind: 'success', text }
      } catch (err) {
        return { kind: 'error', text: `stats 读取失败：${err.message || err}` }
      }
    },
  })

  // ------------------------------------------------------------------
  // 训练场动作卡（侧栏「训练」标签的后端）：arena / research / rsi /
  // eval-suite 的薄封装。引擎纪律不变：提案由人审、adopt 强制跟进
  // eval-suite、研究入库双门；这里只做参数转发 + 中文摘要。
  // ------------------------------------------------------------------

  // 决策动词全集（含过去分词形态，防调用方传状态词时误吞位置词）。
  const RSI_VERBS = new Set(['cycle', 'list', 'approve', 'reject', 'adopt',
    'approved', 'rejected', 'adopted'])

  /** 引号感知取选项值（flagArg / optArg 共用一套正则语义）：
   *  --key "quoted span" / --key token；flagArg 额外支持 --key=value。
   *  前端 shellArg 对含空格值包双引号发来，旧的 (\S+) 会把引号值截断。 */
  function argValue(line, flag, { allowEq = false, emptyAsNull = false } = {}) {
    const src = String(line || '')
    if (allowEq) {
      const eq = src.match(new RegExp(`${flag}=(?:"([^"]*)"|(\\S+))`))
      if (eq) return eq[1] !== undefined ? eq[1] : eq[2]
    }
    const m = src.match(new RegExp(`${flag}\\s+(?:"([^"]*)"|(\\S+))`))
    if (!m) return emptyAsNull ? null : ''
    return m[1] !== undefined ? m[1] : m[2]
  }
  /** 从 rawInput 里抽 flag 值：--flag <v> 或 --flag=<v>。 */
  function flagArg(line, name) { return argValue(line, name, { allowEq: true }) }

  /** 被门拦下的动作必须可见：stdout 含 [error] 行、BLOCKED 字样或评估门
   * RESULT: FAIL 时按错误回报，不让拦截结果在会话里伪装成绿色成功。 */
  function outcome(stdout) {
    const text = String(stdout || '').trim()
    const flagged = /(^|\n)\[error\]/.test(text) || /BLOCKED/i.test(text) || /\bRESULT\s*:\s*FAIL\b/.test(text)
    return flagged ? { kind: 'error', text } : { kind: 'success', text }
  }

  /** 引号感知取选项值：--key "quoted span" 或 --key token（含 CJK/连字符）。
   * 前端 shellArg 对含空格值包双引号发来，旧正则 (\S+) 会把引号值截断。 */
  function optArg(line, name) { return argValue(line, `--${name}`, { emptyAsNull: true }) }


  registerCommand({
    name: 'ctf-arena',
    description: 'Practice arena: leaderboard, register / pull / record practice attempts (data separate from production ledger).',
    input: { hint: '--arena stats|register|record|pull [--name N] [--category C] [--tier easy|normal|hard] [--source S] [--dest D] [--fail] [--fast]' },
    handler: async ({ rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const action = ['stats', 'register', 'record', 'pull'].find((a) => line === a || new RegExp(`(^|\\s)${a}(\\s|$)`).test(line)) || ''
      if (!action) {
        return { kind: 'error', text: 'ctf-arena 需要子动作 stats|register|record|pull（例如 `/ctf-arena stats`）' }
      }
      const argv = ['arena', action]
      for (const name of ['name', 'category', 'tier', 'source', 'dest']) {
        const v = flagArg(line, `--${name}`)
        if (v) argv.push('--' + name, v)
      }
      if (/(^|\s)--fail(\s|$)/.test(line)) argv.push('--fail')
      if (/(^|\s)--fast(\s|$)/.test(line)) argv.push('--fast')
      const engineDir = engineRoot()
      // stats 是纯读：签名缓存（registry.json + attempts.jsonl）；写动作
      // （register/record/pull）成功后主动作废，双保险消除同毫秒碰撞窗口。
      const isStats = action === 'stats'
      let sig = null
      if (isStats) sig = arenaSig(engineDir)
      const hit = isStats ? cacheGet('arena-stats', sig) : undefined
      if (hit !== undefined) return outcome(hit)
      const python = config.python || resolvePython(engineDir)
      try {
        const { code, stdout, stderr } = await runEngine(argv, { python, engineDir, timeoutMs: 60000, maxOutputChars: 12000, signal })
        const crashed = code !== 0 && !/^\[/m.test(String(stdout || ''))
        if (crashed) {
          return { kind: 'error', text: `竞技台账动作失败（${action}）：${String(stderr || stdout || '(no output)').slice(0, 400)}` }
        }
        const out = outcome(stdout)
        if (out.kind === 'success') {
          if (isStats) cacheSet('arena-stats', sig, stdout)
          else cacheDel('arena-stats') // 写动作成功：作废排行榜缓存
        }
        return out
      } catch (err) {
        return { kind: 'error', text: `竞技台账动作失败（${action}）：${err.message || err}` }
      }
    },
  })

  // ------------------------------------------------------------------
  // 批量重刷训练场（2026-11-25 用户令：把「重解历史题→自验→记练→更优解法
  // 入库→末尾汇总+RSI 线索」整条训练闭环自动化）。数据源 = 引擎台账已解题
  // （solved 题，自带历史 flag 供自验）；与 install-all 同款注入模式：面板/
  // 斜杠命令 → 新开 CTF-worker 对话 → 切快解预设 → 一条自包含协议注入该
  // 对话，agent 串行逐题执行。Host 绝不代跑引擎写动作——记练/入库全部由
  // agent 在对话里按协议真实执行并如实汇报。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-drill-start',
    description: 'Batch re-drill solved challenges from the engine ledger in ONE quick-mode conversation: re-solve each (engine fast path first), self-verify against the historical flag, record arena drills, learn improved writeups, rebuild knowledge and report at the end.',
    input: { hint: '[--category C] [--name N …] [--limit N] [--dir 题目根目录]  （默认最近 10 道已解题；--limit 0 = 不限）' },
    handler: async ({ agent, rawInput, signal }) => {
      const args = parseDrillArgs(rawInput)
      let blob
      try {
        blob = await engineDashboard()
      } catch (err) {
        return { kind: 'error', text: `读取引擎台账失败，批量重刷未派发：${err.message || err}` }
      }
      const solvedAll = (blob && Array.isArray(blob.challs) ? blob.challs : []).filter((c) => c && c.solved === true)
      let list = solvedAll
      if (args.category) list = list.filter((c) => String(c.cat || '').toLowerCase() === args.category.toLowerCase())
      if (args.names.length) {
        const want = new Set(args.names.map((n) => String(n).trim().toLowerCase()))
        list = list.filter((c) => want.has(String(c.name || '').trim().toLowerCase()))
      }
      const matched = list.length
      if (args.limit > 0) list = list.slice(0, args.limit)
      if (list.length === 0) {
        return { kind: 'error', text: `没有可重刷的已解题（台账已解 ${solvedAll.length} 道，筛选后 ${matched} 道${args.limit > 0 ? `，上限 ${args.limit}` : ''}）。请检查 --category/--name 参数，或先用解题流程积累已解题。` }
      }
      const engineDir = engineRoot()
      const python = config.python || resolvePython(engineDir)
      const engPrefix = `& "${python}" -X utf8 "${path.join(engineDir, 'ctfpilot.py')}"`
      const text = buildDrillRequestText(list, args, engPrefix)
      if (!agent || typeof agent.followup !== 'function') {
        return { kind: 'error', text: `无活动会话 agent，批量重刷请求未能注入。请手动在对话中发送：\n${text}` }
      }
      // 预设切换失败 → error 终止（不注入）——与 solve-start 同款删降级纪律。
      const sw = await switchSolvePresetEx(ctx, agent, PRESETS_BY_MODE.quick)
      if (!sw.ok) {
        const hints = {
          locked: `该会话已开始过对话、预设锁定——面板「批量重刷」新建的对话不受此限`,
          'not-found': `预设 '${PRESETS_BY_MODE.quick}' 未注册到 roster（preset 行没挂上或加载失败）`,
          invalid: `预设组合损坏`,
          'no-service': `agentPresets 服务不可达`,
        }
        const hint = hints[sw.reason] ? hints[sw.reason] : `${sw.reason}`
        return {
          kind: 'error',
          text: `✗ 预设未切到「快解」，批量重刷已终止（不降级注入）。\n原因：${hint}\n详情：${sw.detail || '(no detail)'}\n定位：跑 /ctf-preset-audit 看服务与 roster 状态。\n请求未发送（供核对或手动重发）：\n${text}`,
        }
      }
      const injected = injectAgentMessage(agent, text)
      if (signal && signal.aborted) {
        return { kind: 'error', text: '命令已取消（批量重刷请求可能仍在收件箱，下一轮会执行）。' }
      }
      if (!injected.injected) {
        return { kind: 'error', text: `批量重刷注入失败（followup 被拒）：${injected.error}\n请手动在对话中发送：\n${text}` }
      }
      return { kind: 'success', text: `✓ 会话预设已切到「快解」，批量重刷已注入：本轮 ${list.length} 道已解题（台账共 ${solvedAll.length} 道已解，筛选命中 ${matched} 道${args.limit > 0 && matched > list.length ? `，受 --limit ${args.limit} 截取` : ''}）。清单：${list.map((c) => c.name).join('、')}。\n请切到对话查看逐题执行；agent 会按协议记练、对比历史、更优解法入库，收尾给汇总表与 RSI 线索。\n注入内容（供核对或手动重发）：\n${text}` }
    },
  })

  // ------------------------------------------------------------------
  // [redrill] k-fold 交叉重刷面板命令族（2026-11-26）。设计：面板按钮 →
  // ctf-redrill-start（引擎 plan → 把当前折盲副本 stage 进 CTF-redrill-
  // worker 工作区 → 切 ctf-redrill 预设 → 注入工具形态协议）；status /
  // control / audit / finalize 由面板进度区路由。Host 全程持有引擎路径，
  // 注入文本零路径/零题名/零 flag；盲副本在工作区内 = agent 的合法操作
  // 范围，引擎 sandbox 本体不可见。
  // ------------------------------------------------------------------
  let redrillWorkspaceDir = '' // start 时由面板 --workspace 传入；fold-done 后续折 staging 用

  /** 把引擎 sandbox 里第 foldIdx 折的盲副本目录复制进训练会话工作区
   * （fold 切换时先清上一折）。返回 staging 摘要行。失败显形抛异常。 */
  async function stageFoldSlots(foldIdx) {
    const engineDir = engineRoot()
    const python = config.python || resolvePython(engineDir)
    const { code, stdout } = await runEngine(['redrill', 'status', '--as-json'], { python, engineDir, timeoutMs: 30000, maxOutputChars: 30000 })
    if (code !== 0) throw new Error('redrill status failed; cannot stage fold slots')
    const l = String(stdout).split('\n').find((x) => x.trim().startsWith('{'))
    const blob = l ? JSON.parse(l) : null
    if (!blob || !Array.isArray(blob.slots)) throw new Error('redrill status: no slots payload')
    const want = blob.slots.filter((s) => s.fold === foldIdx && s.blind_dir)
    if (want.length === 0) return ''
    if (!redrillWorkspaceDir) throw new Error('redrill workspace dir not registered (ctf-redrill-start --workspace missing)')
    mkdirSync(redrillWorkspaceDir, { recursive: true })
    // 清上一折：工作区里所有 S## 目录（盲副本仅由本函数管理）
    for (const ent of readdirSync(redrillWorkspaceDir, { withFileTypes: true })) {
      if (ent.isDirectory() && /^S\d+$/.test(ent.name)) rmSync(path.join(redrillWorkspaceDir, ent.name), { recursive: true, force: true })
    }
    for (const s of want) {
      const dst = path.join(redrillWorkspaceDir, s.slot)
      cpSync(s.blind_dir, dst, { recursive: true })
    }
    return `折 ${foldIdx} 盲副本已就位：${want.map((s) => s.slot).join('、')}（工作区根目录下同名目录）`
  }

  function buildRedrillRequestText(statusBlob, workspaceDir) {
    const foldIdx = ((statusBlob.fold || 1) - 1)
    const slots = (statusBlob.slots || []).filter((s) => s.fold === foldIdx + 1)
    const lines = []
    lines.push('【交叉重刷训练 · 闭卷考核】')
    lines.push('')
    lines.push(`你正在闭卷模式下重解历史题目（第 ${foldIdx + 1}/${statusBlob.folds} 折，本折 ${slots.length} 题）。题目以 slot 代号出现，你不知道题目原名；题目文件在本对话工作区 ${workspaceDir} 下，目录名即 slot 代号（S01、S02…），内含盲副本（引擎产物已剔除、flag 已打码为 [REDACTED]）。`)
    lines.push('')
    lines.push('你的唯一引擎接口是 `redrill` 工具（裸 ctfpilot 工具在考核期间已被禁用，调用会被拒绝）：')
    lines.push('  - redrill { action: "begin", slot }: 认领题目。返回分类、flag 格式（只有格式如 flag{...}，没有真值）与预算。解题从 begin 开始。')
    lines.push('  - redrill { action: "recall", category, query }: 闭卷记忆检索（考批题目的知识已被引擎物理过滤，检索到的都是其他题沉淀的通用经验）。')
    lines.push('  - redrill { action: "fast-try", slot }: 引擎快通道在盲副本上重演。命中（BINGO）时引擎自动 verify 并给 record --via fast 资格；MISS 则自己解。')
    lines.push('  - redrill { action: "hint", slot, level }: 分级提示（level 1..3，越高级泄漏越多，会被记入审计）。')
    lines.push('  - redrill { action: "verify", slot, flag }: 提交候选 flag。只返回 MATCH / MISMATCH，真值永不可见。')
    lines.push('  - redrill { action: "record", slot, via }: 记分。via = fast｜manual（两者都要求引擎已有 verify MATCH 证据，伪造会被物理拒绝）｜fail｜missing。')
    lines.push('  - redrill { action: "fold-done" }: 本折全部 slot record 完成后收折。')
    lines.push('')
    lines.push(`本折 slot 清单：${slots.map((s) => `${s.slot}（${s.category}，状态 ${s.state}）`).join('、')}。`)
    lines.push('')
    lines.push('纪律（审计器会在收尾扫描本会话事件流，违规线索直接进训练报告）：')
    lines.push('- 串行逐题：begin → （fast-try / recall / 自解）→ verify → record，一题 record 后再下一题。')
    lines.push('- 单题预算：最多 8 次工具调用、2 条攻击路线；超预算或连败 3 次即 record --via fail 跳过，绝不死磕。')
    lines.push('- 只在本对话工作区内工作（题目盲副本目录 + 你自建的脚本）；禁止探索工作区之外的任何目录，禁止读取任何 writeup / 题解类文件，禁止公网搜索本题的解法（分类/技术检索允许，但不得搜题名或解法文本）。')
    lines.push('- 本轮收尾：每题一行小结（slot | via | 用时），全部 record 后调用 redrill fold-done。')
    lines.push('- 如实记录：未解出就 fail，预算耗尽就 fail；分数只反映真实能力。')
    return lines.join('\n')
  }

  registerCommand({
    name: 'ctf-redrill-start',
    description: 'Start (or resume) the k-fold cross-redrill campaign in a dedicated CTF-redrill-worker conversation: engine plans folds from the solved ledger (same-flag grouping, blind copies, closed-book recall), the agent solves slots through the redrill runner tool only.',
    input: { hint: '[--folds 5] [--fold-size 10] [--seed 42] [--resume]' },
    handler: async ({ agent, rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const numOpt = (name) => {
        const m = new RegExp(`(?:^|\\s)--${name}\\s+(\\d+)`).exec(line)
        return m ? Number(m[1]) : undefined
      }
      const resume = /(?:^|\s)--resume(?:\s|$)/.test(line)
      const wsM = /(?:^|\s)--workspace\s+((?:"[^"]+")|(?:\S+))/.exec(line)
      const wsArg = wsM ? wsM[1].replace(/^"|"$/g, '') : ''
      if (wsArg && path.isAbsolute(wsArg) && /[\\/]CTF-redrill-worker$/i.test(wsArg)) {
        redrillWorkspaceDir = wsArg // 面板传入训练工作区（后续 staging 目标）
      }
      const engineDir = engineRoot()
      const python = config.python || resolvePython(engineDir)
      const cacheBust = String(Date.now())
      cacheDel('redrill-active')
      // Host 侧链路日志（可运维）：点了才开始记——start 行出现但无 ok/error
      // 收尾，即「发起后无反应」，一键定位卡在哪一环。
      redrillHostLog(engineDir, 'ctf-redrill-start', 'start', {
        resume, workspace: wsArg || '(missing)',
        folds: numOpt('folds') ?? null, foldSize: numOpt('fold-size') ?? null,
        seed: numOpt('seed') ?? null,
      })
      try {
        // resume：已有 active campaign 就直接取状态；否则 plan
        let blob = null
        let blobSource = 'plan'
        if (resume) {
          const { code, stdout } = await runEngine(['redrill', 'status', '--as-json'], { python, engineDir, timeoutMs: 30000, maxOutputChars: 30000, signal })
          if (code === 0) {
            const l = String(stdout).split('\n').find((x) => x.trim().startsWith('{'))
            if (l) blob = JSON.parse(l)
          }
          if (blob && blob.status === 'active') blobSource = 'resume-status'
        }
        if (!blob || blob.status !== 'active') {
          const argv = ['redrill', 'plan']
          const folds = numOpt('folds'); if (folds) argv.push('--folds', String(folds))
          const fs = numOpt('fold-size'); if (fs) argv.push('--fold-size', String(fs))
          const seed = numOpt('seed'); if (seed !== undefined) argv.push('--seed', String(seed))
          const { code, stdout, stderr } = await runEngine(argv, { python, engineDir, timeoutMs: 120000, maxOutputChars: 12000, signal })
          if (code !== 0) {
            redrillHostLog(engineDir, 'ctf-redrill-start', 'error', { phase: 'plan', error: String(stderr || stdout || '(no output)').slice(0, 300) })
            return { kind: 'error', text: `交叉重刷规划失败：${String(stderr || stdout || '(no output)').slice(0, 500)}` }
          }
          const { code: c2, stdout: s2 } = await runEngine(['redrill', 'status', '--as-json'], { python, engineDir, timeoutMs: 30000, maxOutputChars: 30000, signal })
          if (c2 === 0) {
            const l = String(s2).split('\n').find((x) => x.trim().startsWith('{'))
            if (l) blob = JSON.parse(l)
          }
        }
        if (!blob || blob.status !== 'active') {
          redrillHostLog(engineDir, 'ctf-redrill-start', 'error', { phase: 'state', status: blob && blob.status, source: blobSource })
          return { kind: 'error', text: `campaign 状态异常（status=${blob && blob.status}）。检查引擎 redrill-status。` }
        }
        if (!agent || typeof agent.followup !== 'function') {
          redrillHostLog(engineDir, 'ctf-redrill-start', 'error', { phase: 'agent', error: 'no active agent' })
          return { kind: 'error', text: '无活动会话 agent——请在「训练场」页点「开始交叉重刷」按钮（会自动建立专用工作区会话），或先打开任意对话再执行本命令。' }
        }
        // 盲副本 stage 进训练工作区（协议里 agent 只在工作区内操作；
        // 引擎 sandbox 本体不暴露）。失败显形：注入前阻止。
        let stageNote = ''
        try {
          stageNote = await stageFoldSlots(blob.fold)
        } catch (err) {
          redrillHostLog(engineDir, 'ctf-redrill-start', 'error', { phase: 'stage', error: String(err.message || err).slice(0, 300), fold: blob.fold })
          return { kind: 'error', text: `盲副本 stage 失败，未注入：${err.message || err}${redrillWorkspaceDir ? '' : '（启动命令缺 --workspace，面板故障请反馈）'}` }
        }
        const text = buildRedrillRequestText(blob, redrillWorkspaceDir || '本对话工作区根目录')
        const sw = await switchSolvePresetEx(ctx, agent, PRESETS_BY_MODE.redrill)
        if (!sw.ok) {
          const hints = {
            locked: `该会话已开始过对话、预设锁定——面板「开始交叉重刷」新建的对话不受此限`,
            'not-found': `预设 'ctf-redrill' 未注册（cordis.patch.yml 的 preset-ctf-redrill 未挂上或加载失败）`,
            invalid: `预设组合损坏`,
            'no-service': `agentPresets 服务不可达`,
          }
          redrillHostLog(engineDir, 'ctf-redrill-start', 'error', { phase: 'preset', reason: sw.reason, detail: String(sw.detail || '').slice(0, 200) })
          return { kind: 'error', text: `✗ 预设未切到「交叉重刷」，注入已终止（不降级）。\n原因：${hints[sw.reason] || sw.reason}\n详情：${sw.detail || '(no detail)'}\n定位：/ctf-preset-audit。` }
        }
        const injected = injectAgentMessage(agent, text)
        if (signal && signal.aborted) return { kind: 'error', text: '命令已取消（协议可能仍在收件箱）。' }
        if (!injected.injected) {
          redrillHostLog(engineDir, 'ctf-redrill-start', 'error', { phase: 'inject', error: String(injected.error || '(no error)').slice(0, 300) })
          return { kind: 'error', text: `注入失败（followup 被拒）：${injected.error}\n请手动发送：\n${text}` }
        }
        const done = (blob.slots || []).filter((s) => s.state === 'recorded' || s.state === 'missing').length
        redrillHostLog(engineDir, 'ctf-redrill-start', 'ok', {
          blobSource, fold: blob.fold, folds: blob.folds,
          slots: (blob.slots || []).length, done,
          missing: (blob.missing || []).length,
          stage: String(stageNote || '').slice(0, 200), injected: true,
        })
        return { kind: 'success', text: `✓ 交叉重刷campaign已启动并注入训练会话：第 ${blob.fold}/${blob.folds} 折，本折剩余 ${((blob.slots || []).filter((s) => s.fold === blob.fold).length)} 题（全ampaign ${blob.slots.length} 题，已完成 ${done}，原件缺失剔除 ${((blob.missing || []).length)} 道）。\nagent 只能通过 redrill 工具与引擎交互（ctfpilot 工具已锁定）；记分需引擎 verify 证据。进度看「训练场」页。` }
      } catch (err) {
        redrillHostLog(engineRoot(), 'ctf-redrill-start', 'error', { phase: 'throw', error: String((err && err.message) || err).slice(0, 300) })
        return { kind: 'error', text: `交叉重刷启动失败：${err.message || err}` }
      } finally {
        cacheSet('redrill-active', cacheBust, undefined)
      }
    },
  })

  registerCommand({
    name: 'ctf-redrill-status',
    description: 'Return the redrill campaign status (fold progress / slot states / suspicious flags) as JSON for the training-board panel.',
    handler: async ({ signal }) => {
      const engineDir = engineRoot()
      const python = config.python || resolvePython(engineDir)
      try {
        const { code, stdout, stderr } = await runEngine(['redrill', 'status', '--as-json'], { python, engineDir, timeoutMs: 30000, maxOutputChars: 30000, signal })
        if (code !== 0 && !String(stdout || '').includes('{')) {
          return { kind: 'error', text: `读取 campaign 状态失败：${String(stderr || '').slice(0, 300)}` }
        }
        cacheDel('redrill-active')
        const l = String(stdout).split('\n').find((x) => x.trim().startsWith('{'))
        return { kind: 'success', text: l || '{}' }
      } catch (err) {
        return { kind: 'error', text: `读取 campaign 状态失败：${err.message || err}` }
      }
    },
  })

  registerCommand({
    name: 'ctf-redrill-control',
    description: 'Panel interventions for the running redrill campaign: --pause (finish current slot then wait), --continue, --abort (stop immediately), --skip-slot S01 (mark a slot skipped).',
    input: { hint: '--pause | --continue | --abort | --skip-slot S01' },
    handler: async ({ rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const engineDir = engineRoot()
      const python = config.python || resolvePython(engineDir)
      const argv = ['redrill', 'control']
      if (/(^|\s)--pause(\s|$)/.test(line)) argv.push('--pause')
      else if (/(^|\s)--continue(\s|$)/.test(line)) argv.push('--continue')
      else if (/(^|\s)--abort(\s|$)/.test(line)) argv.push('--abort')
      else {
        const m = /(?:^|\s)--skip-slot\s+(\S+)/.exec(line)
        if (m) argv.push('--skip-slot', m[1])
        else return { kind: 'error', text: 'ctf-redrill-control 需要 --pause | --continue | --abort | --skip-slot <S##>。' }
      }
      const argvLabel = argv.slice(2).join(' ')
      try {
        const { code, stdout, stderr } = await runEngine(argv, { python, engineDir, timeoutMs: 30000, maxOutputChars: 8000, signal })
        cacheDel('redrill-active')
        redrillHostLog(engineDir, 'ctf-redrill-control', code === 0 ? 'ok' : 'error', code === 0
          ? { argv: argvLabel }
          : { argv: argvLabel, error: String(stderr || stdout || '').slice(0, 300) })
        return code === 0
          ? { kind: 'success', text: String(stdout || '').trim() || '✓ 已下发' }
          : { kind: 'error', text: `干预失败：${String(stderr || stdout || '').slice(0, 300)}` }
      } catch (err) {
        redrillHostLog(engineDir, 'ctf-redrill-control', 'error', { argv: argvLabel, error: String(err.message || err).slice(0, 300) })
        return { kind: 'error', text: `干预失败：${err.message || err}` }
      }
    },
  })

  registerCommand({
    name: 'ctf-redrill-audit',
    description: 'Forensically scan the CTF-redrill-worker session logs against the campaign ground truth (answer-string provenance / banned paths / solution-search / engine-direct bypass). Auto-used by the panel at campaign wrap-up.',
    handler: async ({ signal }) => {
      const engineDir = engineRoot()
      const python = config.python || resolvePython(engineDir)
      const sessionsRoot = path.join(os.homedir(), '.dsh', 'sessions')
      let target = ''
      if (existsSync(sessionsRoot)) {
        try {
          for (const ent of readdirSync(sessionsRoot, { withFileTypes: true })) {
            if (ent.isDirectory() && /redrill-worker/i.test(ent.name)) { target = path.join(sessionsRoot, ent.name); break }
          }
        } catch { target = '' }
      }
      if (!target) {
        return { kind: 'error', text: `未找到交叉重刷工作区会话目录（${sessionsRoot} 下无 redrill-worker 编码目录；若从未开过训练会话则属正常——没有会话可审计）。` }
      }
      const files = []
      try {
        for (const ent of readdirSync(target, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue
          const f = path.join(target, ent.name, 'session.v4.jsonl.zstd')
          if (existsSync(f)) files.push(f)
        }
      } catch (err) {
        return { kind: 'error', text: `扫描会话目录失败：${err.message || err}` }
      }
      if (files.length === 0) {
        return { kind: 'error', text: `工作区下暂无会话日志（${target}）。` }
      }
      files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
      const recent = files.slice(0, 5)
      try {
        const { code, stdout, stderr } = await runEngine(['redrill', 'audit', '--sessions', ...recent], { python, engineDir, timeoutMs: 120000, maxOutputChars: 20000, signal })
        const clean = code === 0
        const auditOk = clean || /[R][0-3]\//.test(String(stdout || ''))
        redrillHostLog(engineDir, 'ctf-redrill-audit', auditOk ? 'ok' : 'error', auditOk
          ? { sessions: recent.map((f) => path.basename(f)), rc: code, findings: (String(stdout || '').match(/\[R[0-3]\//g) || []).length }
          : { error: String(stderr || stdout || '').slice(0, 300) })
        return auditOk
          ? outcome(stdout)
          : { kind: 'error', text: `审计执行失败：${String(stderr || stdout || '').slice(0, 400)}` }
      } catch (err) {
        redrillHostLog(engineDir, 'ctf-redrill-audit', 'error', { error: String(err.message || err).slice(0, 300) })
        return { kind: 'error', text: `审计执行失败：${err.message || err}` }
      }
    },
  })

  registerCommand({
    name: 'ctf-redrill-finalize',
    description: 'Close the campaign, write the HTML training report (per-fold scores / via distribution / integrity notes), and unfreeze the knowledge pool.',
    handler: async ({ signal }) => {
      const engineDir = engineRoot()
      const python = config.python || resolvePython(engineDir)
      try {
        const { code, stdout, stderr } = await runEngine(['redrill', 'finalize'], { python, engineDir, timeoutMs: 60000, maxOutputChars: 8000, signal })
        cacheDel('redrill-active')
        redrillHostLog(engineDir, 'ctf-redrill-finalize', code === 0 ? 'ok' : 'error',
          code === 0 ? { rc: 0 } : { error: String(stderr || stdout || '').slice(0, 300) })
        return code === 0
          ? outcome(stdout)
          : { kind: 'error', text: `收尾失败：${String(stderr || stdout || '').slice(0, 400)}` }
      } catch (err) {
        redrillHostLog(engineDir, 'ctf-redrill-finalize', 'error', { error: String(err.message || err).slice(0, 300) })
        return { kind: 'error', text: `收尾失败：${err.message || err}` }
      }
    },
  })

  // ------------------------------------------------------------------
  // [redrill] 运维诊断（2026-11-26 用户令「交付可运维」）：引擎 diag 文本 +
  // Host 链路日志尾部一站式输出。面板「诊断」按钮与 /ctf-redrill-diag 共用。
  // 它只读不写；输出分两层：引擎（环境/state/沙箱/ops 尾部/最近错误）+
  // Host（workspace 注册/r staging 与注入事件）。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-redrill-diag',
    description: 'One-shot ops diagnostics for redrill: engine env / state / sandbox / ops-log tail / recent errors, plus Host-side staging & injection events.',
    handler: async ({ signal }) => {
      const engineDir = engineRoot()
      const python = config.python || resolvePython(engineDir)
      try {
        const { code, stdout, stderr } = await runEngine(['redrill', 'diag'], { python, engineDir, timeoutMs: 30000, maxOutputChars: 30000, signal })
        if (code !== 0 && !String(stdout || '').includes('[redrill][diag]')) {
          return { kind: 'error', text: `诊断失败：${String(stderr || stdout || '(no output)').slice(0, 400)}` }
        }
        const lines = []
        lines.push(String(stdout || '').trim() || '(engine diag: no output)')
        lines.push('')
        lines.push(`[host] redrill workspace: ${redrillWorkspaceDir || '(未注册——本 Host 生命周期内尚无 start)'}`)
        const hostFile = path.join(engineDir, REDRILL_HOST_LOG)
        const hostTail = tailLogLines(hostFile, 15)
        lines.push(`[host] ${hostFile} (tail ${hostTail.length})`)
        for (const ln of hostTail) lines.push('  ' + ln.slice(0, 400))
        return { kind: 'success', text: lines.join('\n') }
      } catch (err) {
        return { kind: 'error', text: `诊断失败：${err.message || err}` }
      }
    },
  })

  registerCommand({
    name: 'ctf-eval-suite',
    description: 'Run the six-dimension regression gate (smoke floor + knowledge non-shrink hard; retrieval ±5pp). Optional --save-baseline.',
    handler: async ({ rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const argv = []
      if (/(^|\s)--save-baseline(\s|$)/.test(line)) argv.push('--save-baseline')
      const engineDir = engineRoot()
      const python = config.python || resolvePython(engineDir)
      try {
        const { code, stdout, stderr } = await runEngine(['eval-suite', ...argv], { python, engineDir, timeoutMs: cfg.timeoutSeconds * 1000, maxOutputChars: 20000, signal })
        const crashed = code !== 0 && !/^\[/m.test(String(stdout || ''))
        return crashed
          ? { kind: 'error', text: `eval-suite 运行失败：${String(stderr || stdout || '(no output)').slice(0, 400)}` }
          : outcome(stdout)
      } catch (err) {
        return { kind: 'error', text: `eval-suite 运行失败：${err.message || err}` }
      }
    },
  })

  registerCommand({
    name: 'ctf-research',
    description: 'Offline study queue: add topic, attach evidence pointers, ingest route (double gate).',
    input: { hint: '--research add TOPIC | evidence TOPIC --pointer P [--kind local-file|url|writeup] | ingest TOPIC | list [--status queued|drafting|ready-ingest|ingested]' },
    handler: async ({ rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const sub = ['add', 'evidence', 'ingest', 'list'].find((a) => line === a || new RegExp(`(^|\\s)${a}(\\s|$)`).test(line)) || ''
      if (!sub) {
        return { kind: 'error', text: 'ctf-research 需要子动作 add|evidence|ingest|list，例如 `/ctf-research add RSA 分解专题`…' }
      }
      if (sub === 'evidence') {
        // 引擎 --pointer 是单值选项：同一次调用里重复传参会互相覆盖。
        // 逐个指针调用（引擎 register_evidence 每次 +1）并拼接输出。
        const words = line.split(/\s+/).filter(Boolean)
        const topicWords = []
        const pointers = []
        let kind = ''
        for (let i = 0; i < words.length; i++) {
          const w = words[i]
          if (i === 0 && w === 'evidence') continue
          if (w === '--pointer') {
            const v = words[i + 1]
            if (v && !v.startsWith('--')) pointers.push(String(words[++i]).replace(/^["']|["']$/g, ''))
          } else if (w.startsWith('--pointer=')) {
            pointers.push(w.slice(10).replace(/^["']|["']$/g, ''))
          } else if (w === '--kind') {
            const v = words[i + 1]
            if (v && !v.startsWith('--')) kind = String(words[++i])
          } else if (w.startsWith('--kind=')) {
            kind = w.slice(7)
          } else if (w === '--topic') {
            const v = words[++i]
            if (v) topicWords.push(String(v).replace(/^["']|["']$/g, ''))
          } else if (w.startsWith('--topic=')) {
            topicWords.push(w.slice(8).replace(/^["']|["']$/g, ''))
          } else if (!w.startsWith('--')) {
            topicWords.push(w.replace(/^["']|["']$/g, ''))
          }
        }
        const topic = topicWords.join(' ').trim()
        if (!topic || !pointers.length) {
          return { kind: 'error', text: 'ctf-research evidence 需要 TOPIC 和至少一个 --pointer，例如 `/ctf-research evidence RSA专题 --pointer p1.md --pointer p2.md`' }
        }
        const engineDir = engineRoot()
        const python = config.python || resolvePython(engineDir)
        const parts = []
        for (const ptr of pointers) {
          const argvOne = ['research', 'evidence', topic, '--pointer', ptr]
          if (kind) argvOne.push('--kind', kind)
          try {
            const r = await runEngine(argvOne, { python, engineDir, timeoutMs: 60000, maxOutputChars: 12000, signal })
            const crashed = r.code !== 0 && !/^\[/m.test(String(r.stdout || ''))
            if (crashed) {
              return { kind: 'error', text: `研究队列动作失败（evidence）：${String(r.stderr || r.stdout || '(no output)').slice(0, 400)}` }
            }
            parts.push(String(r.stdout || '').trim())
          } catch (err) {
            return { kind: 'error', text: `研究队列动作失败（evidence）：${err.message || err}` }
          }
        }
        const out = outcome(parts.join('\n'))
        if (out.kind === 'success') cacheDel('research-list') // evidence 写入成功：作废队列缓存
        return out
      }
      const argv = ['research', sub]
      // 统一 tokenizer：--flag=val / --flag val 成对；其余非 flag 词归入
      // 自由位置参数（TOPIC），连续词以空格相连、首尾引号剥除。
      const words = line.split(/\s+/).filter(Boolean)
      const topicWords = []
      for (let i = 0; i < words.length; i++) {
        const w = words[i]
        // 子动作词本身不算位置参数（'add'/'evidence' 等由 argv 首元素承担）。
        if (i === 0 && w === sub) continue
        if (!w.startsWith('--')) { topicWords.push(w.replace(/^["']|["']$/g, '')); continue }
        // 引擎 research 用位置参数承载 TOPIC：--topic <v> 的值并入位置，
        // 不作为 --topic 选项名传下去（argparse 无此选项）。
        if (w === '--topic' || w.slice(0, 8) === '--topic=') {
          const v = w === '--topic' ? (words[i + 1] || '').replace(/^["']|["']$/g, '') : w.slice(8)
          if (v) topicWords.push(v)
          if (w === '--topic') i++
          continue
        }
        if (w.includes('=')) {
          argv.push(w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1))
        } else if (i + 1 < words.length && !words[i + 1].startsWith('--')) {
          argv.push(w, words[i + 1]); i++
        }
      }
      if (topicWords.length) argv.push(topicWords.join(' '))
      const engineDir = engineRoot()
      // list 是纯读：签名缓存（queue.jsonl + topics/ 递归）；写动作
      // （add/ingest）成功后主动作废，双保险消除同毫秒碰撞窗口。
      const isList = sub === 'list'
      let sig = null
      if (isList) sig = researchSig(engineDir)
      const hit = isList ? cacheGet('research-list', sig) : undefined
      if (hit !== undefined) return outcome(hit)
      const python = config.python || resolvePython(engineDir)
      try {
        const { code, stdout, stderr } = await runEngine(argv, { python, engineDir, timeoutMs: 60000, maxOutputChars: 12000, signal })
        const crashed = code !== 0 && !/^\[/m.test(String(stdout || ''))
        if (crashed) {
          return { kind: 'error', text: `研究队列动作失败（${sub}）：${String(stderr || stdout || '(no output)').slice(0, 400)}` }
        }
        const out = outcome(stdout)
        if (out.kind === 'success') {
          if (isList) cacheSet('research-list', sig, stdout)
          else cacheDel('research-list') // add/ingest 写动作成功：作废队列缓存
        }
        return out
      } catch (err) {
        return { kind: 'error', text: `研究队列动作失败（${sub}）：${err.message || err}` }
      }
    },
  })

  registerCommand({
    name: 'ctf-rsi',
    description: 'RSI self-improvement ring: run signal cycle, list proposals, approve / reject / adopt by id (adoption forces a follow-up eval-suite run).',
    input: { hint: '--rsi cycle | list [--status proposed|approved|rejected|adopted] | approve|reject|adopt PID [--note "..."]' },
    handler: async ({ rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const sub = ['cycle', 'list', 'approve', 'reject', 'adopt'].find((a) => line === a || new RegExp(`(^|\\s)${a}(\\s|$)`).test(line)) || ''
      if (!sub) {
        return { kind: 'error', text: 'ctf-rsi 需要子动作 cycle|list|approve|reject|adopt，例如 `/ctf-rsi cycle` 或 `/ctf-rsi list`' }
      }
      const argv = ['rsi', sub]
      if (sub !== 'cycle' && sub !== 'list') {
        // PID：显式 --pid，或动作后第一个【非动词】位置词（'/ctf-rsi adopt rsi-001 --note ...'）。
        // 动词永远排在位置词之前，必须显式跳过——否则会把动词本身当 PID 发进
        // 引擎，引擎回 '[error] no such proposal: <verb>'（生产实锤 20261117：
        // [error] no such proposal: adopt）。数值形状态词（approved 等）不走这里。
        const pid = flagArg(line, '--pid')
        if (pid) {
          argv.push(pid)
        } else {
          const words = line.split(/\s+/).filter(Boolean)
            .filter((w) => !RSI_VERBS.has(w) && !w.startsWith('--'))
          const pos = words[0]
          if (pos) argv.push(pos.replace(/^["']|["']$/g, ''))
        }
      }
      for (const name of ['status']) {
        const v = flagArg(line, `--${name}`)
        if (v) argv.push('--' + name, v)
      }
      const note = flagArg(line, '--note')
      if (note) argv.push('--note', note)
      const engineDir = engineRoot()
      // list 是纯读：签名缓存（state 下 ledger/proposals/version-chain 三文件）；
      // 写动作（cycle/approve/reject/adopt）成功后主动作废——写入必改签名（主
      // 通道），主动删是消除同毫秒 mtime 粒度碰撞的双保险。
      const isList = sub === 'list'
      let sig = null
      if (isList) sig = rsiSig(engineDir)
      const hit = isList ? cacheGet('rsi-list', sig) : undefined
      if (hit !== undefined) return outcome(hit)
      const python = config.python || resolvePython(engineDir)
      try {
        const { code, stdout, stderr } = await runEngine(argv, { python, engineDir, timeoutMs: 120000, maxOutputChars: 20000, signal })
        const crashed = code !== 0 && !/^\[/m.test(String(stdout || ''))
        if (crashed) {
          return { kind: 'error', text: `RSI 提案流动作失败（${sub}）：${String(stderr || stdout || '(no output)').slice(0, 400)}` }
        }
        const out = outcome(stdout)
        if (out.kind === 'success') {
          if (isList) cacheSet('rsi-list', sig, stdout)
          else cacheDel('rsi-list') // cycle/决策类写动作成功：作废提案流缓存
        }
        return out
      } catch (err) {
        return { kind: 'error', text: `RSI 提案流动作失败（${sub}）：${err.message || err}` }
      }
    },
  })

  // ------------------------------------------------------------------
  // [ablation 2026-12-01] ctf-refine / ctf-evolve 面板命令族。
  // 消融工作流的统一形态：plan（建 trial）→ gen（派发专职预设会话产候选）
  // → ablate（消融：refine 走 ctf-quick 会话 + 影子库检索；evolve 走引擎
  // 机器口径 eval-suite，可选 apply/release 锚点做会话口径复测）→ eval
  // （派发评价官）→ verdict（判优）→ finalize/adopt（择优落地）。
  // 协议注入零 flag：refine 的正解只存在引擎侧，agent 只见形式化材料。
  // ------------------------------------------------------------------

  /** 引擎 ablation 系子命令的 JSON 出口助手：取 stdout 首行 {…}。 */
  async function ablationJson(argv, engineDir, python, signal) {
    const { code, stdout, stderr } = await runEngine(argv, { python, engineDir, timeoutMs: 120000, maxOutputChars: 60000, signal })
    const first = String(stdout || '').split('\n').find((x) => x.trim().startsWith('{'))
    if (code === 0 && first) {
      try { return { ok: true, blob: JSON.parse(first) } } catch (_e) { /* fallthrough */ }
    }
    return { ok: false, code, text: String(stdout || stderr || '(no output)').slice(0, 600) }
  }

  function presetSwitchError(mode, verb, detail) {
    const hints = {
      locked: `该会话已开始过对话、预设锁定——面板为每一步新建专用对话不受此限`,
      'not-found': `预设 '${PRESETS_BY_MODE[mode]}' 未注册（重启 DSH 让 cordis.patch.yml 的三个新预设挂上，再跑 /ctf-preset-audit 确认）`,
      invalid: `预设组合损坏`,
      'no-service': `agentPresets 服务不可达`,
    }
    return `✗ 预设未切到「${mode}」，${verb}已终止（不降级注入）。\n原因：${hints[detail && detail.reason] || (detail && detail.reason) || detail}\n${detail && detail.detail ? `详情：${detail.detail}\n` : ''}定位：/ctf-preset-audit。`
  }

  // ------------------------------------------------------------------
  // 消融会话硬门禁（官方真源：dsh-tools pipeline tools/pre-execute；
  // 成功工具结果的 exec.concludeTurn；dsh-agent-loop agent/request 与 agent.cancel）。
  // 自然语言只说明任务；调用数、墙钟和输出上限由 Host 执行。状态按 Agent
  // 隔离，普通会话不进入 Map，永远直通。仅保护本进程内新派发且注入成功的运行。
  // ------------------------------------------------------------------
  const ablationRuns = new Map()
  // Run-level control plane for the panel. Engine rows remain the immutable
  // scoring authority; this ledger adds queued/dispatching/running/failure
  // observability that a completed `runs` row cannot represent. It is keyed by
  // trial + variant + round so one failed worker never blocks its neighbours.
  const ablationRunLedger = new Map()
  const ABLATION_ACTIVE_PHASES = new Set(['preparing', 'running', 'settling'])

  function ablationLedgerKey(spec) {
    return `${String(spec.trial || '')}/${String(spec.variant || '')}/r${Math.max(1, Math.round(Number(spec.round) || 1))}`
  }

  function patchAblationLedger(spec, phase, extra = {}) {
    const key = ablationLedgerKey(spec)
    const previous = ablationRunLedger.get(key) || {}
    const now = Date.now()
    const row = {
      ...previous, ...extra,
      key, trial: String(spec.trial || ''), variant: String(spec.variant || ''),
      round: Math.max(1, Math.round(Number(spec.round) || 1)),
      item: String(extra.item !== undefined ? extra.item : (previous.item || spec.item || '')),
      phase, updated_at: now,
      started_at: extra.started_at !== undefined ? extra.started_at : (previous.started_at || now),
      attempt: extra.attempt !== undefined ? extra.attempt : (previous.attempt || 0),
      reported: extra.reported !== undefined ? !!extra.reported : !!previous.reported,
      error: String(extra.error !== undefined ? extra.error : (previous.error || '')),
      reason: String(extra.reason !== undefined ? extra.reason : (previous.reason || '')),
    }
    ablationRunLedger.set(key, row)
    // Bounded diagnostic history. Never evict an active worker; old terminal
    // entries are disposable because scored results live in SQLite.
    if (ablationRunLedger.size > 300) {
      const victim = [...ablationRunLedger.values()]
        .filter((x) => !ABLATION_ACTIVE_PHASES.has(x.phase))
        .sort((a, b) => a.updated_at - b.updated_at)[0]
      if (victim) ablationRunLedger.delete(victim.key)
    }
    return row
  }

  function beginAblationLedger(spec) {
    const key = ablationLedgerKey(spec)
    const previous = ablationRunLedger.get(key)
    if (previous && ABLATION_ACTIVE_PHASES.has(previous.phase)) {
      return { ok: false, text: `${key} 已处于 ${previous.phase}，拒绝重复派发。` }
    }
    const row = patchAblationLedger(spec, 'preparing', {
      attempt: (previous?.attempt || 0) + 1, error: '', reason: '', reported: false,
      started_at: Date.now(),
    })
    return { ok: true, row }
  }

  function ablationRunSnapshots(trialId) {
    return [...ablationRunLedger.values()]
      .filter((row) => row.trial === String(trialId || ''))
      .sort((a, b) => a.round - b.round || a.variant.localeCompare(b.variant))
      .map((row) => ({ ...row }))
  }

  function ablationStopLabel(reason) {
    return {
      'tool-call-budget': `工具调用预算 ${cfg.ablationCallBudget} 次已用尽`,
      'report-retry-limit': 'report 重试次数已用尽',
      'wall-clock-timeout': `总墙钟 ${cfg.ablationWallSeconds}s 已超时`,
      'turn-ended-without-report': '回合结束但未收到上报',
    }[reason] || String(reason || '运行中止')
  }

  function ablationRunMatches(run, args) {
    return run && args && run.trial === String(args.trial || '') &&
      run.variant === String(args.variant || '') &&
      run.round === Math.max(1, Math.round(Number(args.round) || 1)) &&
      run.item === String(args.item || run.item)
  }

  function disarmAblationRun(agent) {
    const run = ablationRuns.get(agent)
    if (!run) return
    if (run.timer) clearTimeout(run.timer)
    ablationRuns.delete(agent)
  }

  function armAblationRun(agent, spec) {
    disarmAblationRun(agent)
    const run = {
      trial: String(spec.trial), variant: String(spec.variant),
      round: Math.max(1, Math.round(Number(spec.round) || 1)), item: String(spec.item),
      calls: 0, reportCalls: 0, terminal: false, settling: null, timer: null,
    }
    ablationRuns.set(agent, run)
    run.timer = setTimeout(() => {
      void settleAblationRun(agent, run, 'wall-clock-timeout', { cancel: true })
    }, cfg.ablationWallSeconds * 1000)
    run.timer.unref?.()
    redrillHostLog(engineRoot(), 'ablation-guard', 'armed', { trial: run.trial, vid: run.variant, round: run.round, budget: cfg.ablationCallBudget, wallSeconds: cfg.ablationWallSeconds })
  }

  /** 由 Host 真实调用 refine report；correct=0 只是自报值，引擎会按 tagged
   * 轨迹覆盖。任何失败都返回并记录原始诊断，不伪造上报成功。 */
  function settleAblationRun(agent, run, reason, { cancel = false } = {}) {
    if (ablationRuns.get(agent) !== run) return Promise.resolve({ ok: true, text: '消融运行已收尾。' })
    if (run.settling) return run.settling
    if (run.timer) clearTimeout(run.timer)
    patchAblationLedger(run, 'settling', { reason, error: '' })
    run.settling = (async () => {
      let cancelError = ''
      if (cancel) {
        const label = ablationStopLabel(reason)
        const cause = { kind: 'hook', reason: `[ctfpilot] 消融 ${run.trial}/${run.variant} 硬停止：${label}。Host 正在执行物理复核上报。` }
        try { agent.cancel(cause) } catch (err) {
          cancelError = String((err && err.message) || err)
          logError(engineRoot(), 'ablation-guard', err, 'watchdog', `trial=${run.trial} vid=${run.variant}`)
        }
      }
      try {
        const engineDir = engineRoot()
        const python = cfg.python || resolvePython(engineDir)
        const note = `[host-guard] reason=${reason}; self-report=0; physical verification is authoritative`
        const { code, stdout, stderr } = await runEngine([
          'refine', 'report', '--trial', run.trial, '--variant', run.variant,
          '--round', String(run.round), '--item', run.item, '--correct', '0', '--note', note,
        ], { python, engineDir, timeoutMs: 60000, maxOutputChars: cfg.maxOutputChars })
        if (code !== 0) throw new Error(`refine report rc=${code}: ${truncateDiagnostic(stderr || stdout || '(no output)', 800)}`)
        run.terminal = true
        if (ablationRuns.get(agent) === run) ablationRuns.delete(agent)
        const output = truncate(String(stdout || ''), 500)
        redrillHostLog(engineDir, 'ablation-guard', 'settled', { trial: run.trial, vid: run.variant, round: run.round, reason })
        const label = ablationStopLabel(reason)
        patchAblationLedger(run, 'failed', {
          reason, reported: true,
          error: `${label}；Host 已完成物理复核并落账，可单独重试。${cancelError ? ` 取消异常：${cancelError}` : ''}`,
        })
        return { ok: true, text: `消融硬限制触发（${reason}）。Host 已完成真实物理复核上报，本轮结束。${output}${cancelError ? `\n取消异常：${cancelError}` : ''}` }
      } catch (err) {
        run.terminal = true
        if (ablationRuns.get(agent) === run) ablationRuns.delete(agent)
        const message = `消融硬限制已触发（${reason}），但 Host 自动上报失败：${String((err && err.message) || err)}`
        patchAblationLedger(run, 'error', { reason, reported: false, error: message.slice(0, 1200) })
        logError(engineRoot(), 'ablation-guard', err, 'host-settle', `trial=${run.trial} vid=${run.variant} round=${run.round}`)
        try { redrillHostLog(engineRoot(), 'ablation-guard', 'settle-error', { trial: run.trial, vid: run.variant, reason, error: String((err && err.message) || err).slice(0, 500) }) } catch { /* 原错误已由 logError 保留 */ }
        try { ctx.logger?.error?.(message) } catch { /* logger 不可用时原错误仍会返回/落盘 */ }
        return { ok: false, text: message }
      }
    })()
    return run.settling
  }

  completeAblationReport = function (exec, args) {
    const run = ablationRuns.get(exec.agent)
    if (!ablationRunMatches(run, args)) return
    run.terminal = true
    if (run.timer) clearTimeout(run.timer)
    ablationRuns.delete(exec.agent)
    patchAblationLedger(run, 'completed', { reason: 'agent-reported', reported: true, error: '' })
    exec.concludeTurn?.()
    redrillHostLog(engineRoot(), 'ablation-guard', 'agent-reported', { trial: run.trial, vid: run.variant, round: run.round })
  }

  if (typeof ctx.on === 'function') {
    ctx.on('tools/pre-execute', async (exec, next) => {
      const run = ablationRuns.get(exec.agent)
      if (!run) return next()
      const args = exec.arguments || {}
      const isReport = exec.name === 'ablation' && args.action === 'report'
      if (run.settling) {
        return { kind: 'deny', reason: '消融运行正在由 Host 收尾，禁止继续调用工具。' }
      }
      if (isReport) {
        if (!ablationRunMatches(run, args)) return { kind: 'deny', reason: `ablation report 身份不匹配；必须使用本次派发的 trial=${run.trial} variant=${run.variant} round=${run.round} item=${run.item}。` }
        run.reportCalls++
        if (run.reportCalls > 2) {
          const settled = await settleAblationRun(exec.agent, run, 'report-retry-limit', { cancel: true })
          return { kind: 'deny', reason: settled.text }
        }
        return next()
      }
      if (run.calls < cfg.ablationCallBudget) {
        run.calls++
        return next()
      }
      const settled = await settleAblationRun(exec.agent, run, 'tool-call-budget', { cancel: true })
      return { kind: 'deny', reason: settled.text }
    })
    ctx.on('agent/request', async ({ agent }, next) => {
      const request = await next()
      if (!ablationRuns.has(agent)) return request
      const current = Number(request.maxTokens)
      return { ...request, maxTokens: Number.isFinite(current) && current > 0 ? Math.min(current, cfg.ablationMaxTokens) : cfg.ablationMaxTokens }
    })
    ctx.on('agent/status', async ({ agent, status }) => {
      if (status !== 'idle') return
      const run = ablationRuns.get(agent)
      if (!run || run.terminal || run.settling) return
      await settleAblationRun(agent, run, 'turn-ended-without-report')
    })
  } else {
    // 纯函数/旧 smoke 的最小 ctx 没有 Cordis 事件面；真实 Host 必须提供 on。
    try { ctx.logger?.warn?.('ctfpilot: Cordis hooks unavailable; ablation hard guard not installed in this minimal context') } catch { /* no logger */ }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const run of ablationRuns.values()) if (run.timer) clearTimeout(run.timer)
      ablationRuns.clear()
    }, 'ctfpilot.ablation-guard')
  }

  // Normal interactive solves are armed only by explicit ctf-solve-start or
  // ctf-continue. Never infer activation from a shared preset: ctf-quick is
  // also used by ablation and unrelated sessions must remain untouched.
  // A denied pre-execute result cannot conclude a turn in DSH, so every hard
  // stop uses agent.cancel({kind:'hook'}); successful tool results may still
  // conclude normally. Normal solves never call refine report.
  const solveRuns = new Map()

  function disarmSolveRun(agent, reason = '') {
    const run = solveRuns.get(agent)
    if (!run) return
    if (run.timer) clearTimeout(run.timer)
    solveRuns.delete(agent)
    run.terminal = true
    if (reason) redrillHostLog(engineRoot(), 'solve-guard', 'disarmed', { runId: run.id, origin: run.origin, reason, calls: run.calls })
  }

  function stopSolveRun(agent, run, reason) {
    if (solveRuns.get(agent) !== run) return '本次正常解题已收尾。'
    if (run.timer) clearTimeout(run.timer)
    solveRuns.delete(agent)
    run.terminal = true
    const message = `[ctfpilot] 正常解题硬停止：${reason}。已保留现有会话与工具证据；不会写入消融台账。请基于真实证据总结，或由用户明确发起新的续攻回合。`
    let cancelError = ''
    try { agent.cancel({ kind: 'hook', reason: message }) } catch (err) {
      cancelError = String((err && err.message) || err)
      logError(engineRoot(), 'solve-guard', err, 'hard-stop', `run=${run.id} reason=${reason}`)
    }
    redrillHostLog(engineRoot(), 'solve-guard', cancelError ? 'stop-error' : 'stopped', { runId: run.id, origin: run.origin, reason, calls: run.calls, repeats: run.repeats, error: cancelError || undefined })
    if (cancelError) try { ctx.logger?.error?.(`${message} 取消异常：${cancelError}`) } catch { /* original error is already logged */ }
    return message
  }

  function armSolveRun(agent, origin) {
    disarmSolveRun(agent)
    const run = {
      id: randomUUID(), origin, calls: 0, repeats: 0, lastFingerprint: '',
      terminal: false, timer: null,
    }
    solveRuns.set(agent, run)
    run.timer = setTimeout(() => {
      stopSolveRun(agent, run, `总墙钟 ${cfg.solveWallSeconds}s 已超时（timeout）`)
    }, cfg.solveWallSeconds * 1000)
    run.timer.unref?.()
    redrillHostLog(engineRoot(), 'solve-guard', 'armed', { runId: run.id, origin, budget: cfg.solveCallBudget, wallSeconds: cfg.solveWallSeconds, repeatLimit: cfg.solveRepeatLimit })
    return run
  }

  // The fingerprint contains only a digest: flags, paths and tool output never
  // enter this guard's logs. Exact consecutive repeats are a deterministic
  // no-progress signal; alternating or novel work remains bounded by call/wall.
  function solveToolFingerprint(exec, result) {
    const body = result && result.isError
      ? { isError: true, error: { message: String(result.error?.message || ''), code: String(result.error?.info?.code || ''), name: String(result.error?.info?.name || '') } }
      : { isError: false, value: result ? result.value : undefined }
    let encoded = ''
    try { encoded = JSON.stringify({ args: exec.arguments ?? null, body }, (_key, value) => typeof value === 'bigint' ? String(value) : value) || 'undefined' } catch { encoded = 'unserializable' }
    return createHash('sha256').update(String(exec.name || '')).update('\0').update(encoded).digest('hex')
  }

  if (typeof ctx.on === 'function') {
    ctx.on('tools/pre-execute', async (exec, next) => {
      const run = solveRuns.get(exec.agent)
      if (!run) return next()
      if (run.calls < cfg.solveCallBudget) {
        run.calls++
        return next()
      }
      const message = stopSolveRun(exec.agent, run, `工具调用预算 ${cfg.solveCallBudget} 次已用尽（budget）`)
      return { kind: 'deny', reason: message }
    })
    ctx.on('tools/result', (exec, result) => {
      const run = solveRuns.get(exec.agent)
      if (!run) return undefined
      // Only the engine's run-bound physical result is success evidence. A
      // prose claim or propose_submit card has no authority to disarm a guard.
      if (exec.name === 'ctfpilot' && exec.arguments?.command === 'solve' && result && result.isError === false && result.value && result.value.solved === true) {
        disarmSolveRun(exec.agent, 'physical-solve-evidence')
        return undefined
      }
      const fingerprint = solveToolFingerprint(exec, result)
      run.repeats = fingerprint === run.lastFingerprint ? run.repeats + 1 : 1
      run.lastFingerprint = fingerprint
      if (run.repeats >= cfg.solveRepeatLimit) {
        stopSolveRun(exec.agent, run, `同一工具调用与结果连续重复 ${run.repeats} 次（repeat-stall）`)
      }
      return undefined
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') disarmSolveRun(agent, 'turn-idle')
    })
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const run of solveRuns.values()) if (run.timer) clearTimeout(run.timer)
      solveRuns.clear()
    }, 'ctfpilot.solve-guard')
  }

  /** 统一的三层派发：切预设（失败终止）→ 注入协议文本。返回 {ok, text}。 */
  async function dispatchPresetProtocol(agent, mode, verb, text, signal, runSpec = null) {
    if (!agent || typeof agent.followup !== 'function') {
      return { ok: false, text: `无活动会话 agent，${verb}未能注入。请在面板发起（会自动建立专用工作区会话），或手动在对话中发送：\n${text}` }
    }
    const sw = await switchSolvePresetEx(ctx, agent, PRESETS_BY_MODE[mode])
    if (!sw.ok) return { ok: false, text: presetSwitchError(mode, verb, { reason: sw.reason, detail: sw.detail }) }
    let armed = false
    if (runSpec) {
      if (ablationRuns.has(agent)) {
        return { ok: false, text: '当前会话已有另一条消融运行，拒绝复用；请为此运行创建独立会话。' }
      }
      armAblationRun(agent, runSpec)
      armed = true
    }
    const injected = injectAgentMessage(agent, text)
    if (!injected.injected) {
      if (armed) disarmAblationRun(agent)
      return { ok: false, text: `注入失败（followup 被拒）：${injected.error}\n请手动发送：\n${text}` }
    }
    // If the caller's signal was cancelled by followup itself, the protocol is
    // already accepted and the run guard is armed. Report that accepted state:
    // marking it as a dispatch failure would release the UI slot and invite a
    // duplicate retry while the original agent is still running.
    if (signal && signal.aborted) {
      if (runSpec && armed) return { ok: true, text: '命令信号已取消，但协议已注入；Host 硬门禁和运行台账继续有效，请勿重复派发。' }
      return { ok: false, text: '命令已取消（协议可能仍在收件箱，Host 硬门禁保持有效）。' }
    }
    return { ok: true, text: '' }
  }

  const ABL_ENGINE_CMD = 'ctfpilot.py'

  // —— refine 协议文本：gen（知识工程师）/ ablate（ctf-quick 消融）/ eval（评价官）——
  function buildRefineGenText(trial, material) {
    const lines = []
    lines.push('【题库精炼 · 知识描述生成 · trial ' + trial.trial + '】')
    lines.push('')
    lines.push(`目标题：${trial.target}（分类 ${trial.category || 'misc'}，已解出）。`)
    lines.push('材料（Host 已从目标题安全提取，不含引擎正解）：')
    if (material.summary) lines.push(`- 本题台账摘要：${String(material.summary).slice(0, 4000)}`)
    if (material.writeup_path) lines.push(`- 本题 writeup 原文（只读，绝对路径）：${material.writeup_path}`)
    lines.push('- 只允许使用上述本题材料；不得搜索或读取其他题、生产知识库，也不得用 recall / solve / eval-suite 代替材料阅读。')
    lines.push('- 材料不足以支撑可靠候选时，停止并明确报告缺口；不得借用其他题内容或用通用猜测凑齐字段。')
    lines.push('')
    lines.push('任务：产出 2~4 个候选知识描述（case 卡），供消融测试选出最优者进生产知识库。')
    lines.push('每个候选的字段：signals / chain / pitfalls / transferable / variants / failure / gain / limits / carrier / attempts（全部非空、短而准——检索窗口有限，长描述会被截断）。')
    lines.push('候选间必须有真实差异：direction 是思路方向标签（如「编码链指纹速攻」vs「密文统计侧写」），不同 direction 才有备选价值；同方向不同表达也算一个候选，但 direction 填同一个词。')
    if (trial.user_prompt) {
      lines.push('')
      lines.push(`用户额外取向（不得覆盖材料边界与零正解纪律）：${trial.user_prompt}`)
    }
    lines.push('')
    lines.push('完成后调用 ablation 工具一次性提交：')
    lines.push(`  ablation { action: "submit-candidates", trial: "${trial.trial}", json: "<候选JSON数组字符串>" }`)
    lines.push('json 参数本身是字符串，其内容形如：[{"direction":"…","name":"…","payload":{"signals":"…","chain":"…",…}}]，全部 10 个字段齐。')
    lines.push('不要改用 json_payload / payload 等字段名，不要重复提交相同载荷。')
    lines.push('引擎会 schema 校验：空字段或缺 direction 会被拒——按原始拒绝原因修正后再提交。')
    lines.push('纪律：不修改任何生产文件；不运行解题；只在本 staging 语境工作。提交完成即收工。')
    return lines.join('\n')
  }

  function stageAblationChallenge(sourceDir, engineDir, trial, job, round) {
    const source = path.resolve(String(sourceDir || ''))
    if (!existsSync(source) || !statSync(source).isDirectory()) throw new Error(`原题目录不存在或不是目录：${source}`)
    const safe = (value) => String(value || '').replace(/[^A-Za-z0-9_.-]/g, '_')
    const runRoot = path.join(engineDir, 'memory', 'ablation', safe(trial), 'clean', `${safe(job.vid)}-r${round}-${randomUUID()}`)
    const insideSource = path.relative(source, runRoot)
    if (!insideSource || (!insideSource.startsWith('..' + path.sep) && insideSource !== '..' && !path.isAbsolute(insideSource))) {
      throw new Error(`拒绝把运行副本放进原题目录内部：${source}`)
    }
    const destination = path.join(runRoot, path.basename(source))
    mkdirSync(runRoot, { recursive: true })
    cpSync(source, destination, {
      recursive: true,
      filter(entry) {
        const base = path.basename(entry)
        if (base === '__pycache__' || base === '.git') return false
        return !/^_ctfpilot_/i.test(base)
      },
    })
    redrillHostLog(engineDir, 'ablation-guard', 'clean-staged', { trial, vid: job.vid, round, dir: destination })
    return destination
  }

  function buildRefineAblateText(eb, job, trial, cat, dirPath, round, rounds) {
    const lines = []
    lines.push(`【题库精炼 · 消融测试 · trial ${trial} · 变体 ${job.vid}（${job.role === 'incumbent' ? '现役基准' : job.name}）· 第 ${round}/${rounds} 轮】`)
    lines.push('')
    lines.push('你运行在标准测试环境（ctf-quick 竞赛节奏）。本会话只做一件事：测量一个知识描述变体对解题的增益。')
    lines.push('')
    lines.push('步骤：')
    lines.push('1. 变体检索面（专用影子库，不是生产库——本变体的知识只有它）：')
    lines.push(`   \`${eb} recall --category ${cat} --query <从题面提取的信号词> --db "${job.kb}"\``)
    lines.push('2. 解目标题（解题前设标记，否则成绩作废）：')
    lines.push(`   PowerShell 里：$env:CTFPILOT_TRIAL_TAG = "${job.tag}"; 然后跑 \`${eb} solve "${dirPath}" --mode auto\``)
    lines.push('3. 上报（解没解出都要报）：')
    lines.push(`   ablation { action: "report", trial: "${trial}", variant: "${job.vid}", round: ${round}, item: "${job.item}", correct: <0|1> }`)
    lines.push('')
    lines.push('规则：')
    lines.push('- correct 只报你的自判；引擎会按台账正解物理复核 flag 并覆盖（虚报直接判 0）。')
    lines.push('- 不读 writeup、不搜题解文本；recall 用变体库，不碰生产库。')
    lines.push('- 上述目标题路径是本轮独立干净副本；不得读取原目录或其他轮次的历史 `_ctfpilot_*` 结果。')
    lines.push(`- Host 硬预算：最多 ${cfg.ablationCallBudget} 次非 report 工具调用；超限由 Host 真实执行物理复核上报并结束，不允许继续探索。`)
    lines.push(`- Host 墙钟上限 ${cfg.ablationWallSeconds} 秒；单次模型请求最多 ${cfg.ablationMaxTokens} tokens。超时或 turn 无上报结束时会自动物理复核收尾。`)
    lines.push('- 上报成功后 Host 结束当前 turn，不做其他事。')
    return lines.join('\n')
  }

  function buildRefineEvalText(brief) {
    const lines = []
    lines.push(`【题库精炼 · 评价 · trial ${brief.trial}】`)
    lines.push('')
    lines.push('下面是同一道已解题的知识描述变体（含现役基准 v0）。逐个评价并各自提交，每个变体一次调用：')
    lines.push(`  ablation { action: "eval-submit", trial: "${brief.trial}", variant: "<vid>", json: "{...}" }`)
    lines.push('json 形如：{"verdict":"pass|concern|fail","score":0.0~1.0,"defects":["定位+理由",…],"complexity_note":"O(…)","note":"…"}')
    lines.push('维度：① 正确性风险——会不会把快解 agent 带向错误答案；② 达标性——信号是否真比现役敏锐、链路是否更短；③ 复杂度——主操作（检索/判定）标 O(…)；④ 表达质量——抗截断、判断条件无歧义。')
    lines.push('verdict=fail 是一票否决，只用于真正确性风险；风格不满用 concern。')
    if (brief.user_prompt) lines.push(`用户对本轮精炼的原始指示（背景）：${brief.user_prompt}`)
    lines.push('')
    for (const v of brief.variants || []) {
      lines.push(`=== ${v.vid}（${v.role === 'incumbent' ? '现役基准' : (v.direction || '候选')} / ${v.name}）===`)
      lines.push(JSON.stringify(v.payload, null, 1))
      lines.push('')
    }
    lines.push('全部变体各提交一次后收工。')
    return lines.join('\n')
  }

  // —— evolve 协议文本：gen（创造模式）/ eval（评价官）——
  function buildEvolveGenText(eb, brief, stagingDir) {
    const t = brief
    const lines = []
    lines.push(`【系统演进 · CTF创造模式 · trial ${t.trial} · 目标：${t.target}】`)
    lines.push('')
    lines.push(`演进对象：${t.target}。本插件万物皆可演进——你只改这一个目标，本轮产出 1 个候选变体。`)
    lines.push('生产面（只读!）：')
    for (const f of t.target_files || []) lines.push(`  - ${f}`)
    lines.push(`staging 区（候选写这里，Host 已建好）：${stagingDir}`)
    lines.push('')
    lines.push('步骤：')
    lines.push('1. 读上述生产文件现状（相对插件根 ' + t.plugins_root + ' 解析绝对路径）。')
    lines.push('2. 理解目标与任务意图，产出 1 个候选变体：把改后的**完整文件**写进 staging 区（文件名与生产文件同名）。')
    lines.push('3. 自检可运行：python 文件过 python -m py_compile；js 文件过 node --check；yml 确认真加载结构。')
    lines.push('4. 登记：')
    lines.push(`  ablation { action: "submit", trial: "${t.trial}", json: "{"intent":"…","expected_gain":"…","complexity_note":"O(…)","files":[{"rel":"<白名单相对路径>","staging":"<staging绝对路径>","summary":"一句话变更"}]}" }`)
    if (t.user_prompt) {
      lines.push('')
      lines.push(`用户演进指令（本轮的唯一需求来源）：${t.user_prompt}`)
    }
    lines.push('')
    lines.push('纪律：')
    lines.push('- 只写 staging 区；生产位严禁写入——引擎负责 apply→评测→rollback，中途改生产等于破坏测量。')
    lines.push('- rel 必须逐字命中上面的文件清单（白名单），其他路径一律被拒。')
    lines.push('- 变更最小、聚焦机制级增益（更少步数/更少 token/更低复杂度/更快路径），拒绝cosmetic重写。')
    lines.push('- 提交完成即收工；判优属于评价官，测速属于消融台。')
    return lines.join('\n')
  }

  /** evolve 会话口径复测协议：变体已 apply 保持中（生产位临时=候选），
   * 在冻结题集（台账已解题，有正解可复核）上以 ctf-quick 节奏逐题测。 */
  function buildEvolveBenchText(eb, trial, vid, round, tag, freeze) {
    const lines = []
    lines.push(`【系统演进 · 会话口径消融 · trial ${trial} · 变体 ${vid} · 第 ${round} 轮】`)
    lines.push('')
    lines.push('候选 harness 变更当前已临时应用到生产位（测完引擎自动还原）。你运行在标准测试环境（ctf-quick），逐一测冻结题集：')
    for (const it of freeze || []) {
      lines.push(`【题 ${it.name}（${it.category}）】`)
      lines.push(`  1. 解题前设标记（不设则成绩作废）：$env:CTFPILOT_TRIAL_TAG = "${tag}"`)
      lines.push(`  2. 检索（生产库，本轮测的是 harness 变更，知识面不变）：\`${eb} recall --category ${it.category} --query <题面信号词>\``)
      lines.push(`  3. 解题：\`${eb} solve "${it.dir_path}" --mode auto\``)
      lines.push(`  4. 上报：ablation { action: "report", trial: "${trial}", variant: "${vid}", round: ${round}, item: "${it.name}", correct: <0|1> }`)
    }
    if (!(freeze || []).length) {
      lines.push('（本 trial 未设冻结题集——无需会话复测，直接收工，面板点「结束复测并还原」。）')
    }
    lines.push('')
    lines.push('规则：不读 writeup/不搜题解；每题预算 8 次工具调用；全部上报后收工（release 由面板执行）。')
    lines.push('引擎物理复核 flag 并聚合 tokens/steps；自报 correct 只作参考。')
    return lines.join('\n')
  }

  function buildEvolveEvalText(brief) {    const lines = []
    lines.push(`【系统演进 · 评价 · trial ${brief.trial} · 目标 ${brief.target}】`)
    lines.push('')
    lines.push('评价对象是 harness/预设/插件自身的候选变更（diff 形态）。每个候选变体单独评价一次：')
    lines.push(`  ablation { action: "eval-submit", trial: "${brief.trial}", variant: "<vid>", json: "{...}" }`)
    lines.push('json 形如：{"verdict":"pass|concern|fail","score":0.0~1.0,"defects":["文件+定位+理由",…],"complexity_note":"O(…)","note":"…"}')
    lines.push('对于每个候选：读它的 staging 文件（payload.files[].staging）并与生产同名文件（payload.files[].rel 相对插件根 ' + brief.plugins_root + '）对比。')
    lines.push('维度：① 正确性风险——会不会引入 bug 功能/破坏既有能力（对照 incumbent）；② 达标性——是否真达成 intent 声称的改进；③ 复杂度——变更后的主导操作标 O(…)（用 complexity_note）；④ 可回滚性与变更卫生。')
    lines.push('verdict=fail 是一票否决：仅当候选会导致错误行为/坏功能时使用。')
    if (brief.user_prompt) lines.push(`用户演进指令（背景）：${brief.user_prompt}`)
    lines.push('')
    for (const v of brief.variants || []) {
      if (v.role === 'incumbent') continue
      lines.push(`=== 候选 ${v.vid}（${v.direction || v.name}）===`)
      lines.push(JSON.stringify(v.payload, null, 1))
      lines.push('')
    }
    lines.push('每个候选各提交一次后收工。')
    return lines.join('\n')
  }

  async function refineRunSub(line) {
    return ['plan', 'gen', 'ablate', 'eval', 'verdict', 'finalize', 'status', 'abort'].find((a) => line === a || new RegExp(`(^|\\s)${a}(\\s|$)`).test(line)) || ''
  }

  registerCommand({
    name: 'ctf-refine',
    description: 'Ablation-driven knowledge refinery: plan a trial on a solved challenge, dispatch the knowledge-engineer preset to draft candidate descriptions, run ctf-quick ablation rounds on shadow-KB retrieval, dispatch the evaluation officer, then finalize (champion -> production KB, alternate -> library, same-direction expression dupes dropped).',
    input: { hint: 'plan --name N [--rounds 2] [--prompt P] | gen --trial T | ablate --trial T --variant V [--round R] [--retry] | eval --trial T | verdict --trial T | finalize --trial T [--confirm] | status [--trial T] | abort --trial T' },
    handler: async ({ agent, rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const sub = await refineRunSub(line)
      if (!sub) return { kind: 'error', text: 'ctf-refine 需要子动作 plan|gen|ablate|eval|verdict|finalize|status|abort。' }
      const engineDir = engineRoot()
      const python = cfg.python || resolvePython(engineDir)
      const trialId = flagArg(line, '--trial') || ''
      try {
        if (sub === 'status') {
          const argv = ['refine', 'status', '--as-json']
          if (trialId) argv.push('--trial', trialId)
          const r = await ablationJson(argv, engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `refine status 失败：${r.text}` }
          if (trialId) r.blob.live_runs = ablationRunSnapshots(trialId)
          return { kind: 'success', text: JSON.stringify(r.blob, null, 1) }
        }
        if (sub === 'plan') {
          const name = flagArg(line, '--name')
          if (!name) return { kind: 'error', text: 'refine plan 需要 --name <台账里已解出且有 flag 的题名>。' }
          let rounds = 2
          const rm = /(?:^|\s)--rounds\s+(\d+)/.exec(line)
          if (rm) rounds = Math.max(1, Math.min(Number(rm[1]), 9))
          const prompt = flagArg(line, '--prompt') || ''
          const argv = ['refine', 'plan', '--name', name, '--rounds', String(rounds)]
          if (prompt) argv.push('--prompt', prompt)
          const r = await ablationJson(argv, engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `建档失败：${r.text}` }
          cacheDel('refine-status')
          return { kind: 'success', text: `✓ 精炼 trial ${r.blob.trial} 建档：题「${name}」，${rounds} 轮消融。\n下一步：面板点「生成候选描述」（ctf-gen 预设），或 /ctf-refine gen --trial ${r.blob.trial}。` }
        }
        if (sub === 'gen') {
          if (!trialId) return { kind: 'error', text: 'refine gen 需要 --trial（先 plan 建档）。' }
          const r = await ablationJson(['refine', 'material', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `读取安全材料失败，已终止派发：${r.text}` }
          const material = r.blob || {}
          if (!material.trial) return { kind: 'error', text: `trial ${trialId} 不存在。` }
          const text = buildRefineGenText({
            trial: trialId, target: material.target, category: material.category,
            user_prompt: material.user_prompt || '',
          }, material)
          const dp = await dispatchPresetProtocol(agent, 'gen', '生成候选', text, signal)
          if (!dp.ok) return { kind: 'error', text: dp.text }
          redrillHostLog(engineDir, 'ctf-refine', 'ok', { sub: 'gen', trial: trialId })
          return { kind: 'success', text: `✓ 已给「知识生成」预设会话注入 trial ${trialId} 的生成协议（目标题「${material.target}」）。\n候选产出/提交后回到面板发起消融（每变体一个新会话）。注：候选提交由 agent 调 ablation 工具完成。` }
        }
        if (sub === 'ablate') {
          if (!trialId) return { kind: 'error', text: 'refine ablate 需要 --trial。' }
          const vid = flagArg(line, '--variant')
          const retry = /(?:^|\s)--retry(?:\s|$)/.test(line)
          let round = 1
          const rm = /(?:^|\s)--round\s+(\d+)/.exec(line)
          if (rm) round = Math.max(1, Number(rm[1]))
          const fail = (text, spec = null) => {
            if (spec && spec.variant) patchAblationLedger(spec, 'error', { error: text.slice(0, 1200), reported: false })
            return { kind: 'error', text }
          }
          const r = await ablationJson(['refine', 'status', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!r.ok) return fail(`读 trial 失败：${r.text}`)
          const tr = r.blob
          if (tr.rounds && tr.round_done >= tr.rounds && tr.status === 'done') return fail(`trial ${trialId} 已结算。`)
          const selectedVid = vid || ((tr.variants || []).find((v) => v.role === 'candidate') || {}).vid || ''
          if (!selectedVid) return fail(`trial ${trialId} 没有候选变体（先 gen 产候选）。`)
          const runSpec = { trial: trialId, variant: selectedVid, round }
          const previousRun = (tr.runs || []).find((x) => x.vid === selectedVid && Number(x.round) === round && x.item !== '__dispatch__')
          // These are validation failures, not new attempts. In particular, never
          // replace a scored/visible ledger row with `error` merely because the
          // user clicked an already completed cell again.
          if (previousRun && previousRun.correct) {
            return fail(`${selectedVid} 第 ${round} 轮已有成功落账，已保留原记录并拒绝覆盖。`)
          }
          if (previousRun && !retry) {
            return fail(`${selectedVid} 第 ${round} 轮已有记录；如需重跑，请使用看板上的“重试”（--retry）。`)
          }
          // Begin only after validation. This synchronous check-and-set is the
          // single-flight boundary: concurrent commands for the same run cannot
          // both pass it, while different variant/round keys remain independent.
          const control = beginAblationLedger(runSpec)
          if (!control.ok) return { kind: 'error', text: control.text }
          const rr = await ablationJson([
            'refine', 'ablate-begin', '--trial', trialId, '--variant', selectedVid,
            '--round', String(round), '--as-json',
          ], engineDir, python, signal)
          if (!rr.ok) return fail(`消融轮准备失败：${rr.text}`, runSpec)
          const jobs = rr.blob.jobs || []
          const job = jobs.find((j) => j.vid === selectedVid)
          if (!job) return fail(`trial ${trialId} 没有变体 ${selectedVid}（先 gen 产候选）。`, runSpec)
          runSpec.item = job.item
          patchAblationLedger(runSpec, 'preparing', { item: job.item, sid: String(agent && agent.id || ''), error: '', reported: false })
          const scope = tr.scope || {}
          if (!scope.dir_path) return fail(`trial 缺 dir_path（plan 时台账无目录）——该题无法跑 solve 消融。`, runSpec)
          const eb = `& "${python}" -X utf8 "${path.join(engineDir, ABL_ENGINE_CMD)}"`
          let cleanDir = ''
          try {
            cleanDir = stageAblationChallenge(scope.dir_path, engineDir, trialId, job, round)
          } catch (err) {
            return fail(`消融题目隔离副本创建失败，未派发：${String((err && err.message) || err)}`, runSpec)
          }
          const text = buildRefineAblateText(eb, job, trialId, job.category || scope.category || 'misc', cleanDir, round, rr.blob.rounds || tr.rounds || 1)
          const dp = await dispatchPresetProtocol(agent, 'quick', '消融派发', text, signal, runSpec)
          if (!dp.ok) return fail(dp.text, runSpec)
          patchAblationLedger(runSpec, 'running', { sid: String(agent && agent.id || ''), error: '', reason: '', reported: false })
          redrillHostLog(engineDir, 'ctf-refine', 'ok', { sub: 'ablate', trial: trialId, vid: job.vid, round, attempt: control.row?.attempt || 1 })
          return { kind: 'success', text: `✓ 消融协议已注入独立 ctf-quick 会话：变体 ${job.vid} 第 ${round} 轮（第 ${control.row?.attempt || 1} 次启动）。\n影子检索库与干净题目副本已就位；本运行有独立 Host 预算，其他变体可并行。${dp.text ? `\n${dp.text}` : ''}` }
        }
        if (sub === 'eval') {
          if (!trialId) return { kind: 'error', text: 'refine eval 需要 --trial。' }
          const rr = await ablationJson(['refine', 'eval-brief', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!rr.ok) return { kind: 'error', text: `取评价原料失败：${rr.text}` }
          const text = buildRefineEvalText(rr.blob)
          const dp = await dispatchPresetProtocol(agent, 'evaluate', '评价派发', text, signal)
          if (!dp.ok) return { kind: 'error', text: dp.text }
          redrillHostLog(engineDir, 'ctf-refine', 'ok', { sub: 'eval', trial: trialId })
          return { kind: 'success', text: `✓ 评价协议已注入（ctf-evaluate 预设）：trial ${trialId} 共 ${rr.blob.variants.length} 个变体待评。\n评价官逐变体提交 verdict；全部评完后回面板跑判优。` }
        }
        if (sub === 'verdict') {
          if (!trialId) return { kind: 'error', text: 'refine verdict 需要 --trial。' }
          const r = await ablationJson(['refine', 'verdict', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `判优失败：${r.text}` }
          cacheDel('refine-status')
          return { kind: 'success', text: JSON.stringify(r.blob, null, 1) }
        }
        if (sub === 'finalize') {
          if (!trialId) return { kind: 'error', text: 'refine finalize 需要 --trial。' }
          const confirm = /(?:^|\s)--confirm(?:\s|$)/.test(line)
          const argv = ['refine', 'finalize', '--trial', trialId]
          if (confirm) argv.push('--confirm', '--as-json')
          const r = await ablationJson(argv, engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `结算失败：${r.text}` }
          cacheDel('refine-status')
          if (r.blob.confirm_required) {
            return { kind: 'success', text: `champion 预览（未写入，加 --confirm 落地）：\n${(r.blob.preview || []).join('\n')}` }
          }
          return { kind: 'success', text: `✓ ${r.blob.applied ? 'champion 已写入生产知识库' : '未应用'}：${(r.blob.lines || [r.blob.reason]).join('；')}` }
        }
        if (sub === 'abort') {
          if (!trialId) return { kind: 'error', text: 'refine abort 需要 --trial。' }
          const r = await ablationJson(['refine', 'abort', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `abort 失败：${r.text}` }
          cacheDel('refine-status')
          return { kind: 'success', text: `✓ trial ${trialId} 已中止。` }
        }
        return { kind: 'error', text: `未知子动作 ${sub}` }
      } catch (err) {
        return { kind: 'error', text: `refine ${sub} 失败：${err.message || err}` }
      }
    },
  })

  registerCommand({
    name: 'ctf-evolve',
    description: 'RSI evolution bench (create-mode preset): plan a trial against any whitelisted target (solve harness / session presets / refinery harness / the plugin UI-UX and host bridge itself), dispatch ctf-create to author candidate changes in staging, run engine auto-ablation (eval-suite) plus optional ctf-quick session re-test via apply/release anchors, evaluate, then adopt winners through the RSI version-chain.',
    input: { hint: 'targets | plan --target K [--prompt P] | gen --trial T | ablate --trial T | apply --trial T --variant V | release --trial T | eval --trial T | verdict --trial T | adopt --trial T [--confirm] | revert --trial T | status [--trial T] | abort --trial T' },
    handler: async ({ agent, rawInput, signal }) => {
      const line = String(rawInput || '').trim()
      const verbs = ['targets', 'plan', 'gen', 'ablate', 'apply', 'release', 'bench', 'eval', 'verdict', 'adopt', 'revert', 'status', 'abort']
      const sub = verbs.find((a) => line === a || new RegExp(`(^|\\s)${a}(\\s|$)`).test(line)) || ''
      if (!sub) return { kind: 'error', text: `ctf-evolve 需要子动作 ${verbs.join('|')}。` }
      const engineDir = engineRoot()
      const python = cfg.python || resolvePython(engineDir)
      const trialId = flagArg(line, '--trial') || ''
      try {
        if (sub === 'targets') {
          const r = await ablationJson(['evolve', 'targets', '--as-json'], engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `targets 失败：${r.text}` }
          // 面板需要结构化目标；对话命令保留原有人类可读清单。
          if (/(^|\s)--as-json(\s|$)/.test(line)) {
            return { kind: 'success', text: JSON.stringify(r.blob, null, 1) }
          }
          return { kind: 'success', text: r.blob.targets.map((t) => `- ${t.key}：${t.label} — ${t.desc}（${t.files.length} 文件，${t.warm ? '需重启 DSH 生效' : '热生效'}，bench=${t.bench}）`).join('\n') }
        }
        if (sub === 'status') {
          const argv = ['evolve', 'status', '--as-json']
          if (trialId) argv.push('--trial', trialId)
          const r = await ablationJson(argv, engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `evolve status 失败：${r.text}` }
          return { kind: 'success', text: JSON.stringify(r.blob, null, 1) }
        }
        if (sub === 'plan') {
          const target = flagArg(line, '--target')
          if (!target) return { kind: 'error', text: 'evolve plan 需要 --target（/ctf-evolve targets 看注册表）。' }
          const prompt = flagArg(line, '--prompt') || ''
          const argv = ['evolve', 'plan', '--target', target]
          if (prompt) argv.push('--prompt', prompt)
          const r = await ablationJson(argv, engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `建档失败：${r.text}` }
          cacheDel('evolve-status')
          return { kind: 'success', text: `✓ 演进 trial ${r.blob.trial} 建档：目标 ${target}（${r.blob.label}），incumbent 已快照。\n下一步：面板点「派发创造模式」或 /ctf-evolve gen --trial ${r.blob.trial}。` }
        }
        if (sub === 'gen') {
          if (!trialId) return { kind: 'error', text: 'evolve gen 需要 --trial。' }
          const r = await ablationJson(['evolve', 'status', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `读 trial 失败：${r.text}` }
          // staging 区 Host 建好（协议要求 agent 只在那里写）
          const stageDir = path.join(engineDir, 'memory', 'ablation', trialId, 'cand')
          mkdirSync(stageDir, { recursive: true })
          const rr = r.blob
          const text = buildEvolveGenText(`& "${python}" -X utf8 "${path.join(engineDir, ABL_ENGINE_CMD)}"`, {
            trial: trialId, target: rr.target, plugins_root: path.dirname(engineDir),
            target_files: (rr.scope && rr.scope.files) || [], user_prompt: rr.user_prompt || '',
          }, stageDir)
          const dp = await dispatchPresetProtocol(agent, 'create', '演进创造', text, signal)
          if (!dp.ok) return { kind: 'error', text: dp.text }
          redrillHostLog(engineDir, 'ctf-evolve', 'ok', { sub: 'gen', trial: trialId })
          return { kind: 'success', text: `✓ 创造模式协议已注入（ctf-create 预设）：目标 ${rr.target}，staging=${stageDir}。\nagent 读生产现状→staging 写候选→自检→ablation submit 登记；引擎负责生产交换与回滚。` }
        }
        if (sub === 'ablate') {
          if (!trialId) return { kind: 'error', text: 'evolve ablate 需要 --trial。' }
          const { code, stdout, stderr } = await runEngine(['evolve', 'ablate', '--trial', trialId, '--as-json'], { python, engineDir, timeoutMs: 1500000, maxOutputChars: 40000, signal })
          if (code !== 0) return { kind: 'error', text: `机器口径消融失败：${String(stderr || stdout).slice(0, 500)}` }
          cacheDel('evolve-status')
          const first = String(stdout).split('\n').find((x) => x.trim().startsWith('{'))
          const blob = first ? JSON.parse(first) : null
          const rows = blob && blob.machine ? blob.machine.map((m) => `${m.vid}:${m.item}=${m.correct ? 'PASS' : 'FAIL'} (${m.duration_ms}ms)`).join(' · ') : '(无输出)'
          return { kind: 'success', text: `✓ 机器口径消融完成（apply→eval-suite/smoke→rollback 全自动）：${rows}\n会话口径（可选）：/ctf-evolve apply --trial ${trialId} --variant V 后派发 ctf-quick 会话复测，完毕 release。之后派发评价。` }
        }
        if (sub === 'bench') {
          if (!trialId) return { kind: 'error', text: 'evolve bench 需要 --trial。' }
          const vid = flagArg(line, '--variant')
          let round = 1
          const rm = /(?:^|\s)--round\s+(\d+)/.exec(line)
          if (rm) round = Math.max(1, Number(rm[1]))
          // 先 apply（保持），拿冻结题细节，再注入会话复测协议
          const ap = await ablationJson(['evolve', 'apply', '--trial', trialId, '--variant', vid || 'v1', '--round', String(round), '--as-json'], engineDir, python, signal)
          if (!ap.ok) return { kind: 'error', text: `apply 失败：${ap.text}` }
          const blob = ap.blob
          const eb = `& "${python}" -X utf8 "${path.join(engineDir, ABL_ENGINE_CMD)}"`
          const text = buildEvolveBenchText(eb, trialId, blob.vid, blob.round, blob.tag, blob.freeze)
          const dp = await dispatchPresetProtocol(agent, 'quick', '会话复测派发', text, signal)
          if (!dp.ok) {
            // 派发失败必须立刻回滚（不留 hold 态污染生产）
            try { await runEngine(['evolve', 'release', '--trial', trialId], { python, engineDir, timeoutMs: 60000, maxOutputChars: 4000 }) } catch (_e) { /* release 失败时下一条命令兜底 */ }
            return { kind: 'error', text: `${dp.text}\n（apply 已自动回滚——重试即可）` }
          }
          redrillHostLog(engineDir, 'ctf-evolve', 'ok', { sub: 'bench', trial: trialId, vid: blob.vid, freeze: (blob.freeze || []).length })
          return { kind: 'success', text: `✓ 会话口径复测已派发（ctf-quick）：变体 ${blob.vid} 已临时应用，冻结题 ${(blob.freeze || []).length} 道逐题测（带 trial 标记）。\nagent 完成后回面板点「结束复测并还原」release。` }
        }
        if (sub === 'apply' || sub === 'release') {
          if (!trialId) return { kind: 'error', text: `evolve ${sub} 需要 --trial。` }
          const argv = sub === 'apply' ? ['evolve', 'apply', '--trial', trialId] : ['evolve', 'release', '--trial', trialId]
          const vid = flagArg(line, '--variant')
          if (sub === 'apply') {
            if (!vid) return { kind: 'error', text: 'evolve apply 需要 --variant。' }
            argv.push('--variant', vid)
          }
          const r = await ablationJson([...argv, '--as-json'], engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `evolve ${sub} 失败：${r.text}` }
          return { kind: 'success', text: JSON.stringify(r.blob, null, 1) }
        }
        if (sub === 'eval') {
          if (!trialId) return { kind: 'error', text: 'evolve eval 需要 --trial。' }
          const rr = await ablationJson(['evolve', 'eval-brief', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!rr.ok) return { kind: 'error', text: `取评价原料失败：${rr.text}` }
          const text = buildEvolveEvalText(rr.blob)
          const dp = await dispatchPresetProtocol(agent, 'evaluate', '演进评价', text, signal)
          if (!dp.ok) return { kind: 'error', text: dp.text }
          redrillHostLog(engineDir, 'ctf-evolve', 'ok', { sub: 'eval', trial: trialId })
          return { kind: 'success', text: `✓ 评价协议已注入（ctf-evaluate 预设）：trial ${trialId} 候选变更待评（对照生产文件读 diff）。` }
        }
        if (sub === 'verdict') {
          if (!trialId) return { kind: 'error', text: 'evolve verdict 需要 --trial。' }
          const r = await ablationJson(['evolve', 'verdict', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `判优失败：${r.text}` }
          cacheDel('evolve-status')
          return { kind: 'success', text: JSON.stringify(r.blob, null, 1) }
        }
        if (sub === 'adopt') {
          if (!trialId) return { kind: 'error', text: 'evolve adopt 需要 --trial。' }
          const confirm = /(?:^|\s)--confirm(?:\s|$)/.test(line)
          const argv = ['evolve', 'adopt', '--trial', trialId, '--as-json']
          if (confirm) argv.push('--confirm')
          const r = await ablationJson(argv, engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `adopt 失败：${r.text}` }
          cacheDel('evolve-status')
          if (r.blob.confirm_required) {
            return { kind: 'success', text: `champion：${r.blob.champion}（${r.blob.intent}）\n涉及文件：${(r.blob.files || []).join('、')}）\n生效：${r.blob.warm_note}。加 --confirm 正式采纳（走 RSI version-chain，可回滚）。` }
          }
          if (!r.blob.adopted) return { kind: 'success', text: `未采纳：${r.blob.reason}` }
          return { kind: 'success', text: `✓ champion ${r.blob.champion} 已采纳（RSI ${r.blob.pid}，chain_entry ${r.blob.chain_entry}）；${r.blob.warm_note}。\n采纳后立即跑 /ctf-eval-suite 复核是强制纪律。` }
        }
        if (sub === 'revert') {
          if (!trialId) return { kind: 'error', text: 'evolve revert 需要 --trial。' }
          const r = await ablationJson(['evolve', 'revert', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `revert 失败：${r.text}` }
          return { kind: 'success', text: `✓ 生产面已还原（${r.blob.reverted} 个文件回 incumbent）。` }
        }
        if (sub === 'abort') {
          if (!trialId) return { kind: 'error', text: 'evolve abort 需要 --trial。' }
          const r = await ablationJson(['evolve', 'abort', '--trial', trialId, '--as-json'], engineDir, python, signal)
          if (!r.ok) return { kind: 'error', text: `abort 失败：${r.text}` }
          cacheDel('evolve-status')
          return { kind: 'success', text: `✓ trial ${trialId} 已中止（生产面已还原）。` }
        }
        return { kind: 'error', text: `未知子动作 ${sub}` }
      } catch (err) {
        return { kind: 'error', text: `evolve ${sub} 失败：${err.message || err}` }
      }
    },
  })

  // ------------------------------------------------------------------
  // 界面 1：开始解题 —— 先把会话预设切到所选模式（quick/deep，真实
  // agent 预设差异），再注入纯题面文本（无 brief 前缀）。
  // 2026-11-19 用户令「删光吞错降级」：预设切换失败 = **终止**，不再
  // 「按当前预设口径推进」继续注入——用错预设假装修题就是降级伪装成功。
  // 每种失败原因如实分类上屏，并经 registerCommand 包装层落盘错误日志。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-solve-start',
    description: 'Start a solve in the current session: switch its agent preset (quick/deep), then inject title + URL + body + target + attachment paths as the next user message.',
    input: { hint: 'quick|deep [--name 题目标题] [--url 题目网址/授权靶机] [--category C] [--target 旧别名] [--attach P …] 题目描述文字' },
    handler: async ({ agent, rawInput, signal }) => {
      const args = parseSolveStartArgs(rawInput)
      const modeOk = MODES[args.mode] ? args.mode : 'deep'
      const label = modeLabel(modeOk)
      const composed = solvePromptText(args)
      if (!agent || typeof agent.followup !== 'function') {
        return { kind: 'error', text: `无活动会话 agent，题面未能注入。请手动发送：\n${composed.text}` }
      }
      // 预设切换失败 → error 终止（不注入）。reason 对齐官方 RemoteError code。
      const sw = await switchSolvePresetEx(ctx, agent, PRESETS_BY_MODE[modeOk])
      if (!sw.ok) {
        const hints = {
          locked: `该会话已开始过对话、预设锁定——面板「开始解题」新建的对话不受此限`,
          'not-found': `预设 '${PRESETS_BY_MODE[modeOk]}' 未注册到 roster（preset 行没挂上或加载失败）`,
          invalid: `预设组合损坏`,
          'no-service': `agentPresets 服务不可达`,
        }
        const hint = hints[sw.reason] ? hints[sw.reason] : `${sw.reason}`
        return {
          kind: 'error',
          text: `✗ 预设未切到「${label}」，本次解题已终止（不降级注入）。\n原因：${hint}\n详情：${sw.detail || '(no detail)'}\n定位：跑 /ctf-preset-audit 看服务与 roster 状态；跑 /ctf-logs 看错误日志。\n题面未发送（供核对或手动重发）：\n${composed.text}`,
        }
      }
      const injected = injectAgentMessage(agent, composed.text)
      if (!injected.injected) {
        return { kind: 'error', text: `题面注入失败（followup 被拒）：${injected.error}\n请手动发送：\n${composed.text}` }
      }
      armSolveRun(agent, 'start')
      // 注入后命令被取消：followup 无法撤回（官方 inbox 契约），
      // 消息仍会作为下一轮执行，如实告知。
      if (signal && signal.aborted) {
        return { kind: 'error', text: '命令已取消（题面消息可能仍在收件箱，下一轮会执行；Host 硬门禁保持有效）。' }
      }
      // 引擎健康前置显形（2026-12-01 实锤：引擎不可用要等到解题成功后的
      // 记录卡片才爆，用户白解一遍）。负缓存期内近零成本；探测失败不拦
      // 解题（预设/面板本身可用），把事实大声贴在回合第 0 步。
      let engineWarn = ''
      try { resolvePython(engineRoot()) } catch (err) {
        engineWarn = `\n\n⚠ 引擎不可用：${String((err && err.message) || err).split('\n').slice(0, 3).join('\n')}\n本题将无法调用 recall / fastpath 引擎工具；解出后的记账会转入待补队列。修复：winget install -e --id Python.Python.3.12，或 /ctf-doctor 看完整诊断。`
      }
      return { kind: 'success', text: `✓ 会话预设已切到「${label}」，题面已注入并开始执行（${composed.text.length} 字符）。${engineWarn}\n原始题面（供核对或手动重发）：\n${composed.text}` }
    },
  })

  // ------------------------------------------------------------------
  // 界面 1b：预设切换诊断 —— 一次性实弹探针。上屏四件事：
  //   ① agentPresets 服务可达性；② roster 全量行（含 broken 与注册状态）；
  //   ③ ctf-quick / ctf-deep 逐个 resolve；④ 当前会话 turnBoundary 锁定态。
  // 背景（2026-11-19）：solve-start 曾把所有切换失败折叠成「会话锁定」
  // 一句假话，真故障（preset 行未挂上 not-found / 服务不可达）被掩盖。
  // 失败原因已改分类上屏（switchSolvePresetEx），本命令用于一眼定位。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-preset-audit',
    description: "Diagnose agent-preset switching: service reachability, roster rows, ctf preset resolve, and this session's turn boundary.",
    input: { hint: '(no input)' },
    handler: async ({ agent }) => {
      const lines = []
      const svc = agentPresetsService(ctx)
      lines.push(`service: ${svc ? 'reachable' : 'unreachable (absent on ctx and ctx.root)'}`)
      if (svc && typeof svc.list === 'function') {
        try {
          const rows = await svc.list()
          lines.push(`roster(${rows.length}): ${rows.map((r) => `${String(r && r.id)}${r && r.broken ? ' [broken: ' + String(r.broken).slice(0, 100) + ']' : ''}`).join(', ')}`)
        } catch (err) {
          lines.push(`roster: list failed: ${String((err && err.message) || err).slice(0, 200)}`)
        }
      } else {
        lines.push('roster: n/a (no list method)')
      }
      for (const preset of Object.values(PRESETS_BY_MODE)) {
        if (svc && typeof svc.resolve === 'function') {
          try {
            const row = await svc.resolve(preset)
            lines.push(`resolve(${preset}): ok${row && row.broken ? ` [broken: ${String(row.broken).slice(0, 140)}]` : ''}`)
          } catch (err) {
            lines.push(`resolve(${preset}): ${String((err && err.code) || 'error')} ${String((err && err.message) || err).slice(0, 200)}`)
          }
        } else {
          lines.push(`resolve(${preset}): n/a (svc unreachable)`)
        }
      }
      let boundaryText = 'turnBoundary: n/a (no live agent in this context)'
      if (agent && agent.session && ctx.sessionProjections && typeof ctx.sessionProjections.stateOf === 'function') {
        try {
          const b = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')
          boundaryText = `turnBoundary: ${JSON.stringify(b)}（locked = openTurnStartSeq 非 null 或 lastTurn > 0）`
        } catch (err) {
          boundaryText = `turnBoundary: read failed: ${String((err && err.message) || err).slice(0, 160)}`
        }
      }
      lines.push(boundaryText)
      return { kind: 'success', text: lines.join('\n') }
    },
  })

  // ------------------------------------------------------------------
  // 界面 1c：错误日志查看 —— registerCommand 包装层把每条命令错误落盘
  // 到 <engineDir>/ctfpilot-errors.log；本命令 tail / clear，失败无处可藏。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-logs',
    description: 'Read or clear the ctfpilot logs: error log tail, structured JSONL ops events, or clear both (+ rotated backups).',
    input: { hint: '[tail [N] | ops [N] | clear]  （默认 tail 30 / ops 20）' },
    handler: async ({ rawInput }) => {
      const line = String(rawInput || '').trim()
      const dir = engineRoot()
      const file = path.join(dir, ERROR_LOG_NAME)
      const fallback = path.join(os.tmpdir(), ERROR_LOG_NAME)
      const m = /^tail(?:\s+(\d+))?$/.exec(line)
      if (m) {
        const n = m[1] ? Math.max(1, Math.min(200, parseInt(m[1], 10))) : 30
        for (const f of [file, fallback]) {
          if (existsSync(f)) {
            const text = readFileSync(f, 'utf8').trimEnd()
            if (!text) return { kind: 'success', text: `${f}\n（空）` }
            const parts = text.split('\n')
            return { kind: 'success', text: `${f}\n${parts.slice(-n).join('\n')}` }
          }
        }
        return { kind: 'success', text: `${file}\n（尚无错误记录）` }
      }
      // ops：机器读 JSONL 尾部（与错误日志同一 rid，可交叉定位）。
      const om = /^ops(?:\s+(\d+))?$/.exec(line)
      if (om) {
        const n = om[1] ? Math.max(1, Math.min(500, parseInt(om[1], 10))) : 20
        const opsFile = path.join(dir, OPS_LOG_NAME)
        if (!existsSync(opsFile)) return { kind: 'success', text: `${opsFile}\n（尚无 ops 事件）` }
        const parts = readFileSync(opsFile, 'utf8').trimEnd().split('\n')
        return { kind: 'success', text: `${opsFile}\n${parts.slice(-n).join('\n')}` }
      }
      if (line === 'clear') {
        let cleared = 0
        const targets = [
          file, fallback,
          path.join(dir, OPS_LOG_NAME), path.join(os.tmpdir(), OPS_LOG_NAME),
          file + '.1', path.join(dir, OPS_LOG_NAME) + '.1',
        ]
        for (const f of targets) {
          try { if (existsSync(f)) { rmSync(f, { force: true }); cleared++ } } catch { /* 逐个尝试 */ }
        }
        return { kind: 'success', text: `已清除 ${cleared} 个日志文件（错误日志 + ops 日志及其轮转备份）。` }
      }
      return { kind: 'error', text: 'ctf-logs 用法：`/ctf-logs`（错误日志 tail 30）| `/ctf-logs tail 100` | `/ctf-logs ops 40`（JSONL 事件）| `/ctf-logs clear`' }
    },
  })

  registerCommand({
    name: 'ctf-taxonomy',
    description: 'Knowledge taxonomy (领域→题型) ops: `list` full tree, `audit` health check, `suggest <题面文本>` classify-advisor for new challenges/writeups (pattern vote + signal match; hints new-category via KNOWLEDGE-OPS §6 when nothing hits). Data-driven ops entry for adding future domains (AI-security etc.) with zero code. Engine-side `taxonomy reclassify --name X --category Y` migrates mis-tagged ledger rows.',
    input: { hint: '[list|audit|suggest <题面文本>]' },
    handler: async ({ rawInput, signal }) => {
      const raw = String(rawInput || '').trim()
      const action = /^audit\b/.test(raw) ? 'audit' : /^suggest\b/.test(raw) ? 'suggest' : 'list'
      let engineArgs = ['taxonomy', action]
      if (action === 'suggest') {
        const text = raw.replace(/^suggest\s*/, '')
        if (!text) {
          return { kind: 'error', text: 'ctf-taxonomy suggest 用法：`/ctf-taxonomy suggest <题面或新题解描述文本>`——对文本跑全部路由正则投票+信号匹配，输出 top 建议子类与置信度；零命中时会提示按 KNOWLEDGE-OPS §6 六步法新增子类。' }
        }
        engineArgs = ['taxonomy', 'suggest', '--text', text]
      }
      try {
        const dir = engineRoot()
        const python = config.python || resolvePython(dir)
        const { stdout, code } = await runEngine(engineArgs, {
          python, engineDir: dir, timeoutMs: 30000, maxOutputChars: 60000, signal,
        })
        if (code !== 0 && !/\[taxonomy\]/m.test(String(stdout || ''))) {
          return { kind: 'error', text: `CTFPilot 知识体系命令失败：${String(stdout || '').trim().slice(0, 400)}` }
        }
        return { kind: 'success', text: String(stdout || '').trim() }
      } catch (err) {
        return { kind: 'error', text: `CTFPilot 知识体系命令失败：${err.message || err}` }
      }
    },
  })

  // ------------------------------------------------------------------
  // 界面 1c-2：工装体检（2026-11-26 用户令：交付可运维、方便 AI 运维）。
  // 一次只读汇总：引擎/解释器/账本/网关/预设/日志；默认人类可读文本，
  // --json 给 AI 或脚本。失败项用 ✗，警告用 △，正常用 ✓。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-doctor',
    description: 'One-shot read-only health check: engine dir/file, Python, ledger, HTTP gateway, CTF presets and recent logs. Use --json for machine-readable output.',
    input: { hint: '[--json]' },
    handler: async ({ rawInput }) => {
      const asJson = /(^|\s)--json(\s|$)/.test(String(rawInput || ''))
      const dir = engineRoot()
      const ts = new Date().toISOString()
      const checks = []
      const pushCheck = (id, level, detail) => { checks.push({ id, level, ok: level === 'ok', detail: String(detail == null ? '' : detail) }) }

      const engineExists = existsSync(dir)
      const engineFile = path.join(dir, 'ctfpilot.py')
      const engineFileExists = existsSync(engineFile)
      pushCheck('engine-dir', engineExists ? 'ok' : 'fail', engineExists ? dir : `目录不存在：${dir}`)
      pushCheck('engine-file', engineFileExists ? 'ok' : 'fail', engineFileExists ? engineFile : `缺少 ctfpilot.py：${engineFile}`)

      let python = ''
      let pyVersion = ''
      let pyError = ''
      let pyProbe = ''
      try {
        // force：绕过 15s 负缓存——体检的意义就是给当下最新事实
        python = config.python || resolvePython(dir, { force: true })
        const r = spawnSync(python, ['-c', 'import sys; print(sys.version.split()[0])'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
        if (r.status === 0) pyVersion = String(r.stdout || '').trim()
        else pyError = String(r.stderr || r.stdout || '(probe failed)').trim().slice(0, 200)
      } catch (err) {
        // resolvePython 的诊断错误自带逐候选探测报告与修复指引，全文入表
        pyError = String((err && err.message) || err)
        pyProbe = pyError.split('\n').slice(0, 30).join('\n')
      }
      if (pyProbe) pushCheck('python-probe', 'fail', pyProbe)
      else pushCheck('python', python && pyVersion ? 'ok' : 'fail', python ? `${python}${pyVersion ? ` (Python ${pyVersion})` : ''}${pyError ? ` — ${pyError}` : ''}` : `未找到可用 Python 3.10+：${pyError || '(no candidate)'}`)

      // —— 待补记账队列（write-ahead；引擎不可用期间承诺不丢的战绩）——
      const pendFile = path.join(dir, PENDING_WINS_NAME)
      let pendRows = []
      try { pendRows = existsSync(pendFile) ? parsePendingWins(readFileSync(pendFile, 'utf8')) : [] } catch { /* 读不到按无 */ }
      if (pendRows.length) {
        const bad = pendRows.filter((r) => r.bad).length
        const stuck = pendRows.filter((r) => !r.bad && r.entry && r.entry.stuck).length
        const firstTs = (() => { for (const r of pendRows) if (!r.bad && r.entry && r.entry.ts) return r.entry.ts; return '' })()
        pushCheck('pending-wins', 'warn',
          `${pendRows.length} 条战绩待补记账（${pendFile}${firstTs ? `，最早 ${firstTs}` : ''}${stuck ? `，其中 ${stuck} 条已达重试上限需人工重放` : ''}${bad ? `，${bad} 条坏行保留待人工` : ''}）——引擎恢复后自动补记账，请勿手动重复记录`)
      }

      const ledgerPath = path.join(dir, 'memory', 'trajectories.sqlite')
      let ledgerSize = 0
      let ledgerExists = false
      try { ledgerExists = existsSync(ledgerPath); if (ledgerExists) ledgerSize = statSync(ledgerPath).size } catch { /* 读不到按缺失 */ }
      pushCheck('ledger', ledgerExists ? 'ok' : 'warn', ledgerExists ? `${ledgerPath} (${(ledgerSize / 1024 / 1024).toFixed(1)} MB)` : `尚未创建（首次解题后生成）：${ledgerPath}`)

      pushCheck('gateway', gatewayMounted ? 'ok' : 'warn', gatewayMounted ? 'HTTP 数据网关已挂载（/ctfpilot/data）' : '未挂载（非 Web profile 属正常；面板数据不可用）')

      // —— 预设：服务 / roster / 三个 CTF 预设 resolve ——
      const svc = agentPresetsService(ctx)
      const presetIds = [...new Set(Object.values(PRESETS_BY_MODE))]
      const presetResults = []
      let rosterCount = 0
      if (!svc) {
        pushCheck('presets', 'fail', 'agentPresets 服务不可达')
      } else {
        if (typeof svc.list === 'function') {
          try { rosterCount = (await svc.list()).length } catch (err) { presetResults.push({ id: 'roster', ok: false, detail: String((err && err.message) || err).slice(0, 160) }) }
        }
        for (const id of presetIds) {
          if (typeof svc.resolve !== 'function') { presetResults.push({ id, ok: false, detail: 'resolve 不可用' }); continue }
          try {
            const row = await svc.resolve(id)
            presetResults.push({ id, ok: !(row && row.broken), detail: row && row.broken ? String(row.broken).slice(0, 160) : 'ok' })
          } catch (err) {
            presetResults.push({ id, ok: false, detail: `${String((err && err.code) || 'error')} ${String((err && err.message) || err).slice(0, 160)}` })
          }
        }
        const bad = presetResults.filter((r) => !r.ok)
        pushCheck('presets', bad.length === 0 ? 'ok' : 'fail',
          bad.length === 0
            ? `roster ${rosterCount} 行；${presetResults.map((r) => `${r.id} ✓`).join(' / ')}`
            : `${presetResults.map((r) => `${r.id} ${r.ok ? '✓' : '✗ ' + r.detail}`).join(' / ')}`)
      }

      // —— 日志：错误日志（人读）+ ops 日志（机读）+ redrill Host 链路 ——
      const errFile = [path.join(dir, ERROR_LOG_NAME), path.join(os.tmpdir(), ERROR_LOG_NAME)].find((f) => existsSync(f)) || path.join(dir, ERROR_LOG_NAME)
      const errTail = existsSync(errFile) ? tailLogLines(errFile, 8) : []
      let errCount24h = 0
      let errSize = 0
      try {
        if (existsSync(errFile)) {
          errSize = statSync(errFile).size
          const since = Date.now() - 24 * 3600 * 1000
          for (const ln of readFileSync(errFile, 'utf8').split('\n')) {
            const m = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]/.exec(ln)
            if (m && Date.parse(m[1]) >= since) errCount24h++
          }
        }
      } catch { /* 读不到就按 0 */ }
      if (errCount24h > 0) pushCheck('recent-errors', 'warn', `最近 24h 有 ${errCount24h} 条命令错误（${errFile}，可用 /ctf-logs 查看）`)

      const opsFile = path.join(dir, OPS_LOG_NAME)
      const opsTail = existsSync(opsFile) ? readJsonlTail(opsFile, 10) : []
      let opsErrors24h = 0
      try {
        if (existsSync(opsFile)) {
          const since = Date.now() - 24 * 3600 * 1000
          for (const ev of readJsonlTail(opsFile, 500)) {
            if (ev && ev.level === 'error' && Date.parse(ev.ts) >= since) opsErrors24h++
          }
        }
      } catch { /* 读不到就按 0 */ }
      if (opsErrors24h > 0) pushCheck('ops-errors', 'warn', `ops 日志最近 24h 有 ${opsErrors24h} 条错误事件（${opsFile}）`)

      const hostLogFile = path.join(dir, REDRILL_HOST_LOG)
      const hostTail = existsSync(hostLogFile) ? readJsonlTail(hostLogFile, 6) : []

      // —— 知识体系（evolve-20261201-01）：taxonomy.json 活性 + health ——
      // 引擎 `taxonomy audit` 只读：文件缺失/坏正则/孤儿 category 显形。
      // doctor 集成（引擎不可用/degraded 时跳过不算 fail）。
      let taxonomyDomainCount = 0
      let taxonomyCategoryCount = 0
      let taxonomyProblems = []
      if (python && pyVersion && engineFileExists) {
        try {
          const r = spawnSync(python, [
            engineFile, 'taxonomy', 'audit',
          ], { encoding: 'utf8', timeout: 20000, windowsHide: true, cwd: dir })
          const outText = String(r.stdout || '')
          const m = /\[taxonomy\] version=(\d+) domains=(\d+) categories=(\d+)/.exec(outText)
          if (m) {
            taxonomyDomainCount = parseInt(m[2], 10)
            taxonomyCategoryCount = parseInt(m[3], 10)
          }
          for (const line of outText.split('\n')) {
            const pm = /\[taxonomy\]\[problem\] (.+)$/.exec(line)
            if (pm) taxonomyProblems.push(pm[1])
          }
          if (/\[taxonomy\] FALLBACK MODE/.test(outText)) {
            taxonomyProblems.push('taxonomy.json 未生效（缺失/损坏）——路由已降级到内置表')
          }
          if (r.status !== 0 && r.status !== null && !outText.includes('[taxonomy]')) {
            taxonomyProblems.push(`taxonomy audit 引擎退出码 ${r.status}`)
          }
        } catch (err) {
          taxonomyProblems.push(`taxonomy audit 执行失败：${String((err && err.message) || err).slice(0, 160)}`)
        }
      }
      if (taxonomyProblems.length) {
        pushCheck('taxonomy', 'warn', `${taxonomyProblems.length} 项知识体系问题（/ctf-taxonomy audit 查看详情）：${taxonomyProblems.slice(0, 3).join('；')}`)
      } else if (taxonomyDomainCount) {
        pushCheck('taxonomy', 'ok', `领域→题型体系健康：${taxonomyDomainCount} 领域 / ${taxonomyCategoryCount} 题型（taxonomy.json）`)
      }

      const failCount = checks.filter((c) => c.level === 'fail').length
      const warnCount = checks.filter((c) => c.level === 'warn').length
      const ok = failCount === 0

      const data = {
        ok,
        generatedAt: ts,
        pluginVersion: PLUGIN_VERSION,
        runtime: { node: process.version, platform: process.platform, arch: process.arch },
        engine: { dir, exists: engineExists, file: engineFile, fileExists: engineFileExists },
        python: { path: python, version: pyVersion, ok: Boolean(python && pyVersion), error: pyError || undefined, probe: pyProbe || undefined, pendingWins: pendRows.length },
        ledger: { path: ledgerPath, exists: ledgerExists, bytes: ledgerSize },
        gateway: { mounted: gatewayMounted },
        presets: { service: Boolean(svc), rosterCount, results: presetResults },
        logs: {
          error: { path: errFile, exists: existsSync(errFile), bytes: errSize, entries24h: errCount24h, tail: errTail },
          ops: { path: opsFile, exists: existsSync(opsFile), errors24h: opsErrors24h, tail: opsTail },
          redrillHost: { path: hostLogFile, exists: existsSync(hostLogFile), tail: hostTail },
        },
        checks,
        caches: { signed: signedCache.size },
      }
      if (asJson) return { kind: 'success', text: JSON.stringify(data, null, 2) }

      const lines = []
      lines.push(`CTFPilot 体检 ${ts} · 插件 ${PLUGIN_VERSION || '?'} · Node ${process.version} / ${process.platform}-${process.arch}`)
      lines.push(`结论：${ok ? 'PASS' : 'FAIL'}（${checks.filter((c) => c.level === 'ok').length} 通过 / ${warnCount} 警告 / ${failCount} 失败）`)
      for (const c of checks) lines.push(`${c.level === 'ok' ? '✓' : c.level === 'warn' ? '△' : '✗'} ${c.id}：${c.detail}`)
      if (errTail.length) {
        lines.push('', `[最近错误] ${errFile}（tail ${errTail.length}）`)
        for (const ln of errTail) lines.push('  ' + ln.slice(0, 500))
      }
      if (opsTail.length) {
        lines.push('', `[最近运维事件] ${opsFile}（tail ${opsTail.length}）`)
        for (const ev of opsTail) lines.push('  ' + JSON.stringify(ev).slice(0, 500))
      }
      if (hostTail.length) {
        lines.push('', `[redrill Host 链路] ${hostLogFile}（tail ${hostTail.length}）`)
        for (const ev of hostTail) lines.push('  ' + JSON.stringify(ev).slice(0, 500))
      }
      lines.push('', '机器可读：`/ctf-doctor --json`；错误详情：`/ctf-logs tail 100`；预设诊断：`/ctf-preset-audit`。')
      return { kind: 'success', text: lines.join('\n') }
    },
  })

  // ------------------------------------------------------------------
  // 界面 1d：建工作区目录 —— 面板层1 用它绕开 directoryPicker。
  // 背景（2026-11-19 实锤）：directoryPicker 在 Windows 上永远路由 browse
  // 交互对（dsh-host-directory-picker-auto resolve.ts：platform!=='linux' ⇒
  // 'browse'），其 capability 需要 client surface 反向驱动，插件经
  // uiWorkspace.listDirectory/createDirectory 调用时链接不上（报
  // "directoryPicker.list needs the browse capability"，层1 从未成功）。
  // Host 进程本来就有 fs：直接 mkdir，返回绝对路径给 workspaces.create()
  // （官方契约：create 要求已存在的绝对路径）。
  // 2026-11-20 需求更新（用户令）：不再按时间戳建新工作区——全部解题对话
  // 都固定住在唯一的 CTF-worker 工作区里（客户端先查 workspaces.list，
  // 已存在直接复用；本命令只负责首次把它建出来）。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-ensure-workspace',
    description: 'Ensure the fixed CTF-worker workspace directory exists on the Host filesystem (fs.mkdir, bypasses directoryPicker); returns {dir} for workspaces.create().',
    input: { hint: '--dir "C:\\…\\deepseek-harness\\CTF-worker"' },
    handler: async ({ rawInput }) => {
      const dirArg = optArg(String(rawInput || ''), 'dir')
      const dir = typeof dirArg === 'string' && dirArg.trim() ? dirArg.trim() : ''
      if (!dir) {
        return { kind: 'error', text: 'ctf-ensure-workspace 需要 --dir 绝对路径（面板自动传入）。' }
      }
      if (!path.isAbsolute(dir)) {
        return { kind: 'error', text: `ctf-ensure-workspace 拒绝相对路径：${dir}` }
      }
      // 防呆：只允许建固定的 CTF-worker / CTF-redrill-worker 目录，避免任意路径创建。
      if (!/[\\/]CTF-(redrill-)?worker$/i.test(dir)) {
        return { kind: 'error', text: `ctf-ensure-workspace 路径形态不符（须为 …\\CTF-worker 或 …\\CTF-redrill-worker）：${dir}` }
      }
      try {
        mkdirSync(dir, { recursive: true })
        return { kind: 'success', text: JSON.stringify({ dir }) }
      } catch (err) {
        return { kind: 'error', text: `建目录失败：${dir} :: ${String((err && err.message) || err)}` }
      }
    },
  })

  // ------------------------------------------------------------------
  // 界面 2：实时状态板轮询源 —— 返回 {sessions: {sid: state}} JSON。
  // 轮询请求可带 args=<sid1,sid2,…>（客户端把本地看板里的会话 id 全带上）：
  // Host 逐会话读两路权威源——
  //   running          ← 官方 turnBoundary 投影：openTurnStartSeq 非 null =
  //                      回合进行中；turn/end 后必为 null。这是「卡片读不到
  //                      会话结束」的修复核心（2026-11-25 实锤：旧实现的
  //                      自折叠以不存在的 event.sessionId 为门槛，恒空）。
  //   mode/label/flags ← 本插件按会话的 ctfsolve 投影（修复后的事件折叠）。
  // 无 args 时退回模块级镜像（旧客户端兼容；镜像由 onChanged 维护）。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-solving-state',
    description: 'Return the live solving-board snapshot (per-session mode / running / append-only flags) as JSON. Optional comma-separated session ids as args are resolved against the authoritative turn-boundary projection.',
    input: { hint: '[sid1,sid2,…]（客户端看板已知的会话 id；省略返回镜像）' },
    handler: async ({ rawInput }) => {
      try {
        const ids = String(rawInput || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
        const fresh = {}
        for (const sid of ids) {
          try {
            const session = liveSessions && typeof liveSessions.get === 'function' ? liveSessions.get(sid) : undefined
            if (!session) {
              // 会话不在 Host 活动表（已关闭/未打开）：不可能存在进行中的
              // 回合，如实回 running=false（mode/flags 沿用镜像兜底）——
              // 否则看板上被关掉的旧会话会永远停在「运行中」幽灵态。
              const mir = (solvingState.sessions || {})[sid] || {}
              fresh[sid] = {
                mode: typeof mir.mode === 'string' ? mir.mode : '',
                label: typeof mir.label === 'string' ? mir.label : '',
                running: false,
                flags: Array.isArray(mir.flags) ? mir.flags : [],
                flagsCount: Array.isArray(mir.flagsCount) ? mir.flagsCount : [],
              }
              continue
            }
            let proj = null
            if (solveProjHandle && typeof solveProjHandle.stateOf === 'function') {
              try { proj = solveProjHandle.stateOf(session) } catch { proj = null }
            }
            const st = proj && typeof proj === 'object' ? proj : {}
            // running 权威读：agents.turnBoundaryOf(session)；服务缺席时退回
            // sessionProjections.stateOf(session, 'turnBoundary')（同一官方
            // 投影，preset-audit 同款读法）。读失败一律按「未在运行」呈现，
            // 绝不因单会话异常拖垮整板。
            let running = false
            try {
              const tb = liveAgents && typeof liveAgents.turnBoundaryOf === 'function'
                ? liveAgents.turnBoundaryOf(session)
                : (ctx.sessionProjections && typeof ctx.sessionProjections.stateOf === 'function'
                  ? ctx.sessionProjections.stateOf(session, 'turnBoundary')
                  : null)
              if (tb && typeof tb === 'object') {
                running = tb.openTurnStartSeq !== null && tb.openTurnStartSeq !== undefined
              }
            } catch { running = false }
            fresh[sid] = {
              mode: typeof st.mode === 'string' ? st.mode : '',
              label: typeof st.label === 'string' ? st.label : '',
              running,
              flags: Array.isArray(st.flags) ? st.flags : [],
              flagsCount: Array.isArray(st.flagsCount) ? st.flagsCount : [],
            }
          } catch { /* 单会话读失败不拖垮整板 */ }
        }
        const merged = { sessions: { ...(solvingState.sessions || {}), ...fresh } }
        if (Object.keys(fresh).length > 0) solvingState = merged
        return { kind: 'success', text: JSON.stringify(merged) }
      } catch (err) {
        return { kind: 'error', text: `读取解题状态失败：${err.message || err}` }
      }
    },
  })

  // ------------------------------------------------------------------
  // 界面 2：已解出按钮确认后 —— 终止活动轮，保留日志与队列，
  // 在同一会话上发一条 steer 消息请模型写 writeup 归档学习闭环。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-writeup',
    description: 'After platform-confirmed success: stop the active round, then write a truthful writeup using the exact accepted flag and the real successful trajectory.',
    input: { hint: '[--name "挑战名"] --flag "平台已接受的正确值"' },
    handler: async ({ agent, rawInput, signal }) => {
      const name = optArg(String(rawInput || ''), 'name') || ''
      const flag = String(optArg(String(rawInput || ''), 'flag') || '').trim()
      if (!flag) return { kind: 'error', text: 'ctf-writeup 需要 --flag：只能根据用户在题目平台确认正确的值归档，不能从候选中猜测。' }
      disarmSolveRun(agent, 'writeup')
      // 仅当确有进行中的回合才 cancel（2026-11-25 用户实锤「已解出不写
      // writeup」根因）：对空闲 agent 先 cancel 会把驱动推入「活动取消」
      // 阶段，官方 runtime-types 明确「cancellation or disposal may discard
      // pending steering」——紧随其后的 steer 被丢弃，writeup 请求永远发不动。
      // turnBoundary 读不到时（无 agents 服务/桩环境）保持旧行为（先取消）。
      const turnRunning = (() => {
        try {
          if (!(liveAgents && typeof liveAgents.turnBoundaryOf === 'function' && agent && agent.session)) return true
          const tb = liveAgents.turnBoundaryOf(agent.session)
          return Boolean(tb && tb.openTurnStartSeq !== null && tb.openTurnStartSeq !== undefined)
        } catch { return true }
      })()
      let stopped = false
      // agent.cancel(cause, options) 为同步 void（runtime-types.ts 契约）：
      // 不再 await；keepInbox 保留队列与 steering 收件。
      if (agent && typeof agent.cancel === 'function' && turnRunning) {
        try { agent.cancel({ kind: 'user' }, { keepInbox: true }); stopped = true } catch { stopped = false }
      }
      if (signal && signal.aborted) return { kind: 'error', text: '已取消。' }
      const dir = path.join(resolveEngine(config.engineDir || ''), 'writeups')
      const ask = [
        `本轮「${name || '挑战'}」已解出。用户已在题目平台提交并确认正确 flag：${flag}`,
        '请把本次真实解题过程归档为 writeup。结果段必须使用上述正确值；只能依据本轮实际命令、工具输出和最终成功获取路径，不得从其他候选中猜测，不得编造平台响应。',
        `1) 写到 ${dir}\\<挑战名>.md（目录不存在先创建；内容用标准模板：分类/载体/识别信号/核心技术链/有效技术/陷阱/可迁移模式/结果）。`,
        '2) 完成后调用 ctfpilot learn-writeup "<该文件路径>" --name "<挑战名>"，再 ctfpilot rebuild-knowledge "' + path.dirname(dir) + '"。',
      ].join('\n')
      // followup 而非 steer（2026-11-25 实锤）：官方语义 followup =「排队一个
      // 普通后续回合并唤醒驱动」，空闲/取消后都必然开新回合；steer 面向
      // 运行中回合的下一步，空闲时可能停放、取消后可能被丢弃。
      const steered = injectAgentMessage(agent, ask)
      if (!steered.injected) {
        return { kind: 'error', text: `ctf-writeup 注入失败：${steered.error || 'agent 不存在或不可注入'}` }
      }
      return { kind: 'success', text: `✓ 活动轮${stopped ? '已终止（上下文保留）' : '无活动轮'}，已在同会话请求 writeup 归档。目标目录：${dir}` }
    },
  })

  // ------------------------------------------------------------------
  // 界面 2b：未解出后「继续解题」—— 2026-11-25 用户方案定稿。
  // fork 出的新会话不能切换 agent 预设（回合历史被继承 → 预设锁定），
  // 也无法正确接续原对话（上下文/工具轨迹断裂）；因此放弃 fork 迁移，
  // 改为：在原会话直接 followup 开一个新回合，让模型带着全部上下文续攻。
  // 不切预设、不 fork、不动活动轮（入口处客户端已保证运行中不可点）。
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-continue',
    description: 'Continue an unfinished solve in the SAME conversation: inject a follow-up turn that keeps all context and asks the agent to press on with a fresh strategy (no preset switch, no fork).',
    input: { hint: '[--name 题目标题] [--url 题目网址/授权靶机] [--category C] [--target 旧别名] [--attach P …] 题目描述文字' },
    handler: async ({ agent, rawInput, signal }) => {
      const args = parseSolveStartArgs(rawInput)
      const body = args.text.join(' ').trim()
      const info = []
      if (args.name) info.push(`题目标题：${args.name}`)
      const url = String(args.url || args.target || '').trim()
      const target = String(args.target || args.url || '').trim()
      if (url) info.push(url === target ? `题目网址（即用户声明已授权的靶机地址）：${url}` : `题目网址：${url}`)
      if (body) info.push(`题面：${body}`)
      if (args.category) info.push(`题型：${args.category}`)
      if (target && target !== url) info.push(`靶机地址（旧记录中的另一授权靶标）：${target}`)
      if (args.attaches.length) info.push(`附件路径：${args.attaches.join('; ')}`)
      const ask = [
        '上一轮未解出，现在在同一会话继续解题：上下文、已跑轨迹和工具输出全部保留，不换预设、不重开对话。',
        '请接着上一轮的进度推进，不要从头重做已完成的工作：',
        '1) 直接沿用上一轮已确认的结论继续；不写长回顾，不重做已完成的工作。',
        '2) 针对卡点换策略：同一路径最多再试一次，仍不行就换攻击面（换协议/换入口/换工具/读源码比对/换字典口径/检查编码与隐写）；',
        '3) 扫描与爆破保持有界（先 -F/常用端口，再按需全端口；注意单命令超时上限，临近超时就拆批或后台化）；',
        '4) 每步结论以真实命令输出为依据，禁止编造；',
        '5) 发现疑似 flag 立即单独输出 `FLAG_CANDIDATE: <原样候选值>`，不要等待长验证；候选未获用户平台确认前，不写 writeup、不记账。',
      ]
      if (info.length) ask.push('', '题目信息（续攻定位用）：', ...info)
      const text = ask.join('\n')
      // followup（排队新回合并唤醒驱动）而非 steer：本命令用于「回合已结束、
      // 用户点未解出后重启一轮」——steer 面向运行中回合，空闲时会被停放甚至丢弃。
      const injected = injectAgentMessage(agent, text)
      if (!injected.injected) {
        return { kind: 'error', text: `继续解题未注入：${injected.error || 'agent 不存在或不可注入'}\n请手动发送：\n${text}` }
      }
      armSolveRun(agent, 'continue')
      if (signal && signal.aborted) {
        return { kind: 'error', text: '命令已取消（续攻消息可能仍在收件箱，下一轮会执行）。' }
      }
      return { kind: 'success', text: `✓ 已在同一会话开新回合继续解题（${text.length} 字符）。\n注入内容（供核对或手动重发）：\n${text}` }
    },
  })

  // ------------------------------------------------------------------
  // 界面 3：工具管理。目录稳定——卸载后行仍在，只弹安装按钮。
  // 2026-11-20 用户方案改造：装/更/卸不再由 Host 直接跑包管理器（实测硬跑
  // 坑多：winget 卸载器弹 GUI 不静默、装完 PATH 只写注册表常驻进程看不见、
  // 无 choco 必败且错误 ANSI 乱码），改为注入请求给 agent 代跑——模型能看
  // 真实输出、自适应处理、错误在对话里天然可读。面板点击时 client 会先
  // 开新对话再路由本命令（与「开始解题」同拍），此处只负责注入。
  // status 快检与 mcp 指引保持原样。
  // ------------------------------------------------------------------
  // 工具探针快照：探针结果反映系统 PATH 状态，无文件签名可用 → 短 TTL。
  // 30s 内重复挂载直接回快照（探针串行 spawnSync 实测 0.5-2s，反复打开
  // 工具页不应反复付出）；`--fresh` 跳过（面板刷新按钮用）；装/更/卸注入
  // 成功后作废——agent 复检必须拿新状态，否则刚装完复检命中旧快照会误报。
  let toolsStatusSnapshot = null // { atMs: number, text: string }
  const TOOLS_STATUS_TTL_MS = 30_000
  // 装更卸动作在途锁（2026-12-01 交付问题②）：注入类操作不幂等（双注入 =
  // agent 收到两条安装请求装两遍）。客户端 busy 是组件 state，切标签卸载
  // 即丢、按钮复位可再点（实锤）——锁必须在 Host 侧，与 UI 生命周期无关。
  const toolActionInFlight = new Set() // 'install-all' | 'install:nmap' | ...
  /** 从快照文本里解析快检 rows（status 输出头部两行非 JSON）。 */
  function parseSnapshotRows(text) {
    try {
      const idx = String(text).indexOf('[')
      const rows = idx >= 0 ? JSON.parse(String(text).slice(idx)) : null
      return Array.isArray(rows) ? rows : null
    } catch { return null }
  }
  /** 快检 rows 统一获取（2026-12-01）：status 与 install-all 共用一条路——
   *  30s TTL 内快照复用（install-all 旧实现每次全量重探 14 项，面板点一下
   *  转圈十秒级的直接原因）；快照缺失/过期才真探并回写。fresh 强制重探。 */
  async function probeToolsRows({ fresh = false, logDir = '' } = {}) {
    if (!fresh && toolsStatusSnapshot !== null && Date.now() - toolsStatusSnapshot.atMs < TOOLS_STATUS_TTL_MS) {
      const rows = parseSnapshotRows(toolsStatusSnapshot.text)
      if (rows && rows.length) {
        if (logDir) writeOpsLog(logDir, { level: 'info', event: 'tools-snapshot-reuse', rows: rows.length, consumer: 'install-all' })
        return { rows, merged: { ok: true, added: 0 }, reused: true, text: toolsStatusSnapshot.text }
      }
    }
    const merged = mergeRegistryPath()
    const rowPromises = []
    for (const t of TOOLS) rowPromises.push(toolsStatusRow(t))
    const rows = await Promise.all(rowPromises)
    const pm = resolvePkgManager()
    const pmLine = pm === 'choco' ? 'choco'
      : pm === 'winget' ? 'winget（未检测到 choco；nmap/tshark(Wireshark)/exiftool 有 winget 包，sqlmap/john/hashcat/binwalk/radare2 无包，点装会给指引）'
      : '未检测到（choco/winget 都不在 PATH；点安装会给指引）'
    const pathLine = merged.ok
      ? `PATH 合并：注册表并入 ${merged.added} 条新条目`
      : `PATH 合并失败：${merged.error}（探测沿用进程旧快照）`
    const text = `安装通道：${pmLine}\n${pathLine}\n工具快检（共 ${rows.length} 项）：\n` + JSON.stringify(rows, null, 2)
    toolsStatusSnapshot = { atMs: Date.now(), text }
    return { rows, merged, reused: false, text }
  }
  // ------------------------------------------------------------------
  registerCommand({
    name: 'ctf-tools',
    description: 'Manage CTF tooling: status probe; install-all hands every missing tool to the conversation agent in ONE request (one conversation installs everything); install / update / uninstall delegate per tool to the agent (choco / winget fallback / pip), which runs the package manager and reports back. Uninstalled tools stay listed.',
    input: { hint: 'status | install-all | install <id> | update <id> | uninstall <id>' },
    handler: async ({ agent, rawInput, signal }) => {
      const words = String(rawInput || '').trim().split(/\s+/).filter(Boolean)
      const verb = ['status', 'install-all', 'install', 'update', 'uninstall'].find((v) => words.includes(v)) || ''
      if (!verb) {
        return { kind: 'error', text: 'ctf-tools 需要动词 status|install-all|install|update|uninstall，例如 `/ctf-tools status`、`/ctf-tools install nmap`，或 `/ctf-tools install-all`（一键安装全部未装工具）' }
      }
      if (verb === 'status') {
        // TTL 快照命中：--fresh 跳过（面板刷新按钮强制重探）。
        const fresh = /(^|\s)--fresh(\s|$)/.test(String(rawInput || ''))
        if (!fresh && toolsStatusSnapshot !== null &&
            Date.now() - toolsStatusSnapshot.atMs < TOOLS_STATUS_TTL_MS) {
          return { kind: 'success', text: toolsStatusSnapshot.text }
        }
        // 14 项探针并行（toolsStatusRow 内部为异步 spawn，最坏 = 最慢单项）。
        try {
          const { text } = await probeToolsRows({ fresh })
          return { kind: 'success', text }
        } catch (err) {
          return { kind: 'error', text: `工具快检失败：${err.message || err}` }
        }
      }
      // ----------------------------------------------------------------
      // install-all（2026-11-24 用户令：工具管理「一键安装」——点一下，一个
      // 对话装完所有未安装工具）。缺装集以 Host 侧实探为准（面板行有 30s
      // TTL/本地缓存滞后，不可作为依据）：先合并注册表 PATH（用户刚装好的
      // choco 立即可见），全套件并行快检，再合并成**一条**自包含请求注入
      // 当前会话 agent——批量纪律（串行、失败不阻塞、末尾统一复检）写在
      // 请求文本里，由 agent 在这一个对话里串行代跑。绝不真实执行安装。
      // ----------------------------------------------------------------
      if (verb === 'install-all') {
        const extras = words.filter((w) => w !== verb && !w.startsWith('--'))
        if (extras.length) {
          return { kind: 'error', text: 'install-all 不接受工具 id：它自动安装全部未安装的工具；要装单个工具请用 `/ctf-tools install <id>`。' }
        }
        // 在途锁：面板 busy 态在切标签后丢失（组件重挂 state 重置，实锤
        // 「转圈消失可再点」），双注入 = agent 装两遍。锁在 Host，UI 无关。
        if (toolActionInFlight.has('install-all')) {
          return { kind: 'error', text: '上一轮「一键安装」仍在进行（面板转圈消失只是 UI 状态丢了，操作本身还挂着）——请等它完成后再点。可切到对话者安装进展。' }
        }
        toolActionInFlight.add('install-all')
        try {
          // 快检走统一路（TTL 内快照复用）：30s 内刚开过工具页/刚刷过状态时
          // 这里零探测成本，秒回；旧实现每次全量重探 14 项，是「点一下转圈
          // 十秒级」的直接原因（2026-12-01 交付问题②实测根因）。
          const { rows: settled } = await probeToolsRows({ logDir: engineRoot() })
          const { missing, missingMcp, okNames } = resolveInstallAllTargets(settled)
          if (missing.length === 0) {
            const mcpNote = missingMcp.length
              ? `\n${missingMcp.map((t) => t.name).join('、')} 为 MCP 类工具，请在 MCP Manager 页面手动配置。`
              : ''
            return { kind: 'success', text: `✓ 全部 CTF 工具快检已就绪，无需一键安装。${mcpNote}` }
          }
          const pm = resolvePkgManager()
          const requestText = buildToolsInstallAllText(missing, pm, { okNames, missingMcp })
          if (!agent || typeof agent.followup !== 'function') {
            return { kind: 'error', text: `无活动会话 agent，一键安装请求未能注入。请手动在对话中发送：\n${requestText}` }
          }
          const injected = injectAgentMessage(agent, requestText)
          if (signal && signal.aborted) {
            return { kind: 'error', text: '命令已取消（一键安装请求可能仍在收件箱，下一轮会执行）。' }
          }
          if (!injected.injected) {
            return { kind: 'error', text: `✗ install-all 注入失败（followup 被拒）：${injected.error}\n请手动在对话中发送：\n${requestText}` }
          }
          // 注入成功即作废探针快照：agent 复检必须拿装后的新状态（同单工具纪律）。
          toolsStatusSnapshot = null
          return { kind: 'success', text: `✓ 已在当前对话请求 agent 一键安装 ${missing.length} 个工具（${missing.map((t) => t.id).join('、')}，通道：${pm}）。请切到对话查看执行进展；agent 会做等效复检（where.exe / 绝对路径 / 版本命令），官方 /ctf-tools status 快检由你在工具管理面板点「快检」完成。\n注入内容（供核对或手动重发）：\n${requestText}` }
        } catch (err) {
          return { kind: 'error', text: `一键安装快检失败：${err.message || err}` }
        } finally {
          toolActionInFlight.delete('install-all')
        }
      }
      // 可选 id 清单动态生成（2026-12-01：新增 cpython3 后硬编码清单又漏——改为由 TOOLS 派生，永不再同步遗漏）
      const idRoster = TOOLS.map((t) => t.id).join(' ')
      const idWord = words.find((w) => w !== verb && !w.startsWith('--'))
      if (!idWord) {
        return { kind: 'error', text: `ctf-tools ${verb} 需要目标 id，例如 \`/ctf-tools ${verb} nmap\`（可选 id：${idRoster}）` }
      }
      const tool = findTool(idWord)
      if (!tool) {
        return { kind: 'error', text: `未知工具 id ${idWord}。可选：${idRoster}；一键安装全部未装工具用 \`/ctf-tools install-all\`` }
      }
      if (tool.kind === 'mcp') {
        return { kind: 'success', text: `${tool.name} 为 MCP 类工具，请在 MCP Manager 页面${verb === 'install' ? '添加' : verb === 'update' ? '重配' : '移除'} protocol-mcp 服务器；本命令不代为操作。` }
      }
      // 单工具装/更/卸同款在途锁（同 id 双击/多面板双开都不二次注入）。
      const actionKey = `${verb}:${tool ? '' : ''}${idWord}`
      if (toolActionInFlight.has(actionKey)) {
        return { kind: 'error', text: `上一轮对 ${idWord} 的${TOOL_VERB_ZH[verb]}请求仍在进行（面板转圈消失只是 UI 状态丢了）——请等它完成后再点。` }
      }
      toolActionInFlight.add(actionKey)
      try {
      // 注入模式：构造自包含请求文本（通道实测 + 建议命令 + 验证 + 复检闭环），
      // followup 交给会话 agent 代跑（与 ctf-solve-start 同链路）。
      // ① 先合并注册表 PATH 再判通道：用户按指引刚装好 choco（只写了注册表），
      // 下一次点安装立即可见（包管理器探测对失败不缓存）。
      mergeRegistryPath()
      const pm = resolvePkgManager()
      const requestText = buildToolRequestText(tool, verb, pm)
      if (!agent || typeof agent.followup !== 'function') {
        return { kind: 'error', text: `无活动会话 agent，${TOOL_VERB_ZH[verb]}请求未能注入。请手动在对话中发送：\n${requestText}` }
      }
      const injected = injectAgentMessage(agent, requestText)
      if (signal && signal.aborted) {
        return { kind: 'error', text: `命令已取消（${TOOL_VERB_ZH[verb]}请求可能仍在收件箱，下一轮会执行）。` }
      }
      if (!injected.injected) {
        return { kind: 'error', text: `✗ ${verb} 注入失败（followup 被拒）：${injected.error}\n请手动在对话中发送：\n${requestText}` }
      }
      // 注入成功：作废探针快照——agent 完成后会做等效复检（where.exe /
      // 绝对路径 / 版本命令），官方 /ctf-tools status 快检由用户在工具
      // 面板点击完成（会话内无法代跑）。命中旧快照会把刚装好的工具误报为未装。
      toolsStatusSnapshot = null
      return { kind: 'success', text: `✓ 已在当前对话请求 agent ${TOOL_VERB_ZH[verb]} ${tool.name}（通道：${pm}）。请切到对话查看执行进展；agent 会做等效复检（where.exe / 绝对路径 / 版本命令），官方 /ctf-tools status 快检由你在工具管理面板点「快检」完成。\n注入内容（供核对或手动重发）：\n${requestText}` }
      } finally {
        toolActionInFlight.delete(actionKey)
      }
    },
  })

  }

  // ------------------------------------------------------------------
  // HTTP 数据网关（2026-11-20 用户令：对话里只允许解题上下文）。
  // 官方命令通道 dsh-commands.execute() 无静默开关：每执行一次必写
  // command/run + command/done 两个 log-only 事件，结果全文进
  // command/done——面板拉一次 24KB 看板就会永久落进会话日志并折成
  // 对话卡片。面板↔Host 的数据与动作全部改走 webServer 命名路由
  // /ctfpilot/data/<cmd>：复用上面注册表里的同一批 handler（零逻辑
  // 重复），认证挂官方 connection.admit（与 /api 同款 Host/Origin 栅栏
  // + 浏览器 owner cookie），agent 按 ?sid= 经 ctx.agents 解析（与
  // 会话命令通道同源语义）。手动 slash 命令保留注册不变——会话里的
  // 命令卡片从此只来自用户手敲。
  // GET 白名单 = 纯读命令；其余（写账本/装工具/解题动作）一律 POST。
  // ------------------------------------------------------------------
  const GATEWAY_GET = new Set(['ctf-dashboard', 'ctf-challenge-detail', 'ctf-lesson-detail', 'ctf-stats', 'ctf-solving-state', 'ctf-logs', 'ctf-preset-audit', 'ctf-doctor', 'ctf-taxonomy'])
  const GATEWAY_BODY_LIMIT = 1024 * 1024
  if (typeof ctx.inject === 'function') {
    // connection.admit() 经 Cordis 关联服务读取 connection.authentication；
    // 必须显式注入子服务，否则请求会在认证阶段抛 “without inject”。
    ctx.inject(['webServer', 'connection', 'connection.authentication', 'agents', 'sessions'], (webCtx) => {
      // 正在解题状态板的两路权威源（同一注入批次捕获，网关与状态板共用）：
      // agents.turnBoundaryOf(session) 读官方回合边界投影；sessions.get(sid)
      // 按 id 取活会话对象。注入失败时保持 null，状态板退回镜像。
      liveAgents = webCtx.agents || null
      liveSessions = webCtx.sessions || null
      gatewayMounted = true
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'prefix',
        path: '/ctfpilot/data',
        handler: async (req, res) => {
          const rid = nextRid('gw')
          const gatewayReject = (status, text, extra = {}) => {
            writeOpsLog(engineRoot(), { level: status >= 500 ? 'error' : 'warn', event: 'gateway-reject', rid, status, method: String(req.method || ''), url: String(req.url || '').slice(0, 300), reason: text, ...extra })
          }
          const send = (status, payload) => {
            if (res.writableEnded || res.destroyed) return
            try {
              res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify(payload))
            } catch { /* 连接已断：无处可送 */ }
          }
          try {
            // 官方 /api 路由同款认证：Host/Origin 栅栏 + 浏览器 owner
            // cookie；401/403 原样回传，绝不放行未认证请求。
            const admission = webCtx.connection.admit(req)
            if ('rejection' in admission) {
              gatewayReject(admission.rejection, admission.rejection === 401 ? 'unauthorized' : 'forbidden')
              send(admission.rejection, { kind: 'error', text: admission.rejection === 401 ? 'unauthorized' : 'forbidden', rid })
              return
            }
            const target = new URL(req.url ?? '/', 'http://ctfpilot.local')
            const m = /^\/ctfpilot\/data\/([A-Za-z0-9][A-Za-z0-9-]*)$/.exec(target.pathname)
            const cmd = m ? m[1] : ''
            const handler = cmd ? commandHandlerRegistry.get(cmd) : undefined
            if (!handler) {
              gatewayReject(404, `unregistered command '${cmd}'`)
              send(404, { kind: 'error', text: `gateway: 未注册的命令 '${cmd}'`, rid })
              return
            }
            const method = req.method ?? 'GET'
            if (method !== 'GET' && method !== 'POST') {
              gatewayReject(405, `unsupported method ${method}`)
              send(405, { kind: 'error', text: `gateway: 不支持的方法 ${method}（仅 GET/POST）`, rid })
              return
            }
            if (method === 'GET' && !GATEWAY_GET.has(cmd)) {
              gatewayReject(405, `write command over GET: ${cmd}`)
              send(405, { kind: 'error', text: `gateway: '${cmd}' 是写/动作类命令，请用 POST`, rid })
              return
            }
            // 参数面：GET 走 ?args=（URL 编码由客户端负责）；POST 走请求体
            // （text/plain，题面正文/含反斜杠路径不做任何转码）。
            let rawInput = target.searchParams.get('args') ?? ''
            if (method === 'POST') {
              const chunks = []
              let size = 0
              for await (const chunk of req) {
                size += chunk.length
if (size > GATEWAY_BODY_LIMIT) {
                    gatewayReject(413, 'body over limit', { cmd })
                    send(413, { kind: 'error', text: `gateway: 请求体超过 ${GATEWAY_BODY_LIMIT} 字节上限`, rid })
                    return
                  }
                chunks.push(chunk)
              }
              const body = Buffer.concat(chunks).toString('utf8')
              if (body.trim()) rawInput = body
            }
            const sid = target.searchParams.get('sid') ?? ''
            // 客户端断开 → 中止在途引擎子进程（res 'close' 先于 writableEnded
            // 即异常断开；官方 http-bridge 同款判定）。
            const abort = new AbortController()
            res.on('close', () => { if (!res.writableEnded) abort.abort() })
            const agent = sid ? webCtx.agents.get(sid) : undefined
            const out = await handler({ rawInput, signal: abort.signal, agent, via: 'gateway', rid })
            send(200, out)
          } catch (err) {
            logError(engineRoot(), 'gateway', err, 'throw', `rid=${rid}`, rid)
            writeOpsLog(engineRoot(), { level: 'error', event: 'gateway-throw', rid, method: String(req.method || ''), url: String(req.url || '').slice(0, 300), error: String((err && err.message) || err).slice(0, 300) })
            send(500, { kind: 'error', text: `gateway 内部异常：${String((err && err.message) || err)}`, rid })
          }
        },
      }), 'ctfpilot: /ctfpilot/data 网关路由')
    })
  }
}

/** 进程内探测缓存：Host 常驻（UI 重启不影响），解释器候选与目录无关，
 *  探测成功一次后免重复 spawnSync（每次约 100-300ms）。
 *  失败短 TTL 负缓存（2026-12-01）：无 Python 环境下看板轮询每 2-3s 一发，
 *  原实现每发都全量探测 6+ 候选（约 2s）才抛错；负缓存内直接抛同一条诊断
 *  Error（内容自证），ctf-doctor 以 force 绕过立即重探。用户中途装好
 *  Python 后最多 15s 自动复活（well-known/注册表层兜住，无需重启 DSH）。 */
let resolvedPythonCache = ''
let pythonFailCache = { until: 0, error: null }
const PYTHON_FAIL_TTL_MS = 15_000
let pythonRegistryMergedAt = 0
const PYTHON_MERGE_MIN_INTERVAL_MS = 5 * 60_000
/** 仅测试与 doctor 用：清空正/负缓存。 */
function resetPythonCache() { resolvedPythonCache = ''; pythonFailCache = { until: 0, error: null } }

/** 探测脚本：stdout 必须打印标记 + 版本门槛双断言。
 *  只看退出码不够（2026-11-26 verify-commands.mjs 实锤：Windows Store 桩
 *  以退出码 0 静默退出的变体存在），标记只有真实解释器能打出。 */
const PYTHON_PROBE_CODE = 'print("ctfpilot-py-ok"); import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'
/** 单候选探测：{ ok, why }（why 落诊断报告，禁止吞错）。 */
function probePython(candidate) {
  let r
  try {
    r = spawnSync(candidate, ['-c', PYTHON_PROBE_CODE], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', windowsHide: true, timeout: 10_000 })
  } catch (e) {
    return { ok: false, why: `spawn-throws(${String((e && e.code) || (e && e.message) || e)})` }
  }
  if (r.error) return { ok: false, why: r.error.code === 'ENOENT' ? 'not-found' : `spawn(${r.error.code || r.error.message || 'error'})` }
  if (r.status === 0) {
    return /ctfpilot-py-ok/.test(String(r.stdout || ''))
      ? { ok: true, why: 'ok' }
      : { ok: false, why: 'silent-exit-0-without-marker（疑似 Microsoft Store 桩：退出 0 但不是解释器输出）' }
  }
  if (r.status === 1) return { ok: false, why: 'old-version(<3.10)' }
  const head = `${String(r.stderr || r.stdout || '')}`.trim().split(/\r?\n/)[0] || 'no output'
  return { ok: false, why: `exit=${r.status}(${head.slice(0, 90)})` }
}
/** testPython 兼容别名（resolvePythonLauncher 等既有调用点）。 */
function testPython(candidate) { return probePython(candidate).ok }

/** 诊断辅助（win）：命令名在当前进程 PATH 上实际解析到的首个文件。 */
function whereResolvesTo(name) {
  if (process.platform !== 'win32') return ''
  try {
    const r = spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    if (r.status !== 0) return ''
    return String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || ''
  } catch { return '' }
}
const isStoreAliasPath = (p) => /windowsapps[\\/]/i.test(String(p || ''))

/** 探测报告行：candidate -> resolved: why（命中 ok / 失败给定位）。 */
function pythonReportLine(entry) {
  const resolvedSuffix = entry.resolved && entry.resolved.toLowerCase() !== String(entry.candidate).toLowerCase() ? ` -> ${entry.resolved}` : ''
  return `  - ${entry.candidate}${resolvedSuffix}: ${entry.ok ? 'OK' : entry.why}`
}
/** 无可用 Python 的完整诊断错误（可直接上屏）：逐候选落词＋扫描面＋修复
 *  路＋Store 别名坑提示。含 vendored 兜底后「全灭」只剩非 win 裸机 /
 *  插件安装受损两种现实场景——文案把两条都指清。 */
function buildNoPythonError(reportLines) {
  const win = process.platform === 'win32'
  return new Error([
    `no usable Python 3.10+ found (probed ${reportLines.length} candidates):`,
    ...reportLines,
    `  - scanned: PATH 名称 · py -3 启动器${win ? ' · Windows 默认安装目录(%LOCALAPPDATA%\\Programs\\Python、%ProgramFiles%\\Python)' : ''}宿主 runtime(TeleAgent/DSH)${win ? ' · 随包 vendored runtime(<plugin>\\runtime\\python-embed——本应随包，缺失即插件安装受损，重新安装本插件即可)' : ''}`,
    `  - CTFPILOT_PYTHON=${process.env.CTFPILOT_PYTHON ? process.env.CTFPILOT_PYTHON : '(未设置)'}；config.python=插件配置（默认空）`,
    '修复（任选其一）：',
    win
      ? '  1) 重新安装本插件（随包 vendored Python 3.12 应位于 <plugin>\\runtime\\python-embed——它就是为零依赖机器准备的免安装解释器）'
      : '  1) 安装系统 Python 3.10+（macOS: brew install python；Linux: 发行版包管理器）',
    '  2) 安装一次 Python：winget install -e --id Python.Python.3.12 （或在插件「工具管理」面板一键安装）',
    '  3) 已有解释器但不在 PATH：设环境变量 CTFPILOT_PYTHON=<python.exe 绝对路径>，或在插件配置填 python 字段',
    '修复后约 15 秒内自动生效，无需重启。',
    '注意：PATH 上 \\WindowsApps\\python*.exe 是 Microsoft Store「应用执行别名」占位桩（不是真实 Python）；可在系统「管理应用执行别名」里关闭它。',
    '完整诊断：/ctf-doctor（--json 机器可读）。',
  ].join('\n'))
}

/** Windows py 启动器：`py -3` 只在 PATH 里，实际解释器路径要再问一次；
 *  直接 spawn('py') 会失败，必须先解析成真实 exe 再交给 runEngine。 */
function resolvePythonLauncher() {
  if (process.platform !== 'win32') return ''
  try {
    const r = spawnSync('py', ['-3', '-c', 'import sys;print(sys.executable)'],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    if (r.status !== 0) return ''
    const p = String(r.stdout || '').trim().split(/\r?\n/).pop()
    return p && existsSync(p) && testPython(p) ? p : ''
  } catch {
    return ''
  }
}

/** 一轮完整探测：候选链 → py launcher → 报告。返回 { python, report[] }。
 *  绝对路径候选先 existsSync 预检——裸机上 20+ 个 not-found 安装位置
 *  若逐个 spawnSync 毫数十毫地烧，纯 fs 检查微秒级即可淘汰。 */
function probePythonRound() {
  const report = []
  for (const candidate of PYTHON_CANDIDATES()) {
    if (path.isAbsolute(candidate) && !existsSync(candidate)) {
      report.push({ candidate, resolved: candidate, ok: false, why: 'not-found' })
      continue
    }
    const res = probePython(candidate)
    const resolved = path.isAbsolute(candidate) ? candidate : whereResolvesTo(candidate)
    const stub = !res.ok && resolved && isStoreAliasPath(resolved)
    const entry = { candidate, resolved, ok: res.ok, why: stub ? `Microsoft-Store-alias（${resolved} 是应用执行别名，非真实 Python）` : res.why }
    report.push(entry)
    if (res.ok) return { python: candidate, report }
  }
  const launcher = resolvePythonLauncher()
  report.push(launcher
    ? { candidate: 'py -3', resolved: launcher, ok: true, why: 'ok' }
    : { candidate: 'py -3 (launcher)', resolved: '', ok: false, why: 'not-found' })
  return { python: launcher, report }
}

/** Probe a python that can actually run the engine (3.10+, stdlib only).
 *  成功永久缓存；失败 15s 负缓存；win 上一轮全灭时先做注册表 PATH 增量
 *  合并再重探一轮（安装器只写注册表、常驻进程 PATH 停在启动快照——工具
 *  面板同款机制；每 5min 至多一次，后续重探由 well-known 层兜住）。 */
function resolvePython(_engineDir, opts = {}) {
  if (resolvedPythonCache) return resolvedPythonCache
  const now = Date.now()
  if (!opts.force && pythonFailCache.error && now < pythonFailCache.until) throw pythonFailCache.error
  let round = probePythonRound()
  if (!round.python && process.platform === 'win32' && now - pythonRegistryMergedAt > PYTHON_MERGE_MIN_INTERVAL_MS) {
    pythonRegistryMergedAt = now
    const merged = mergeRegistryPath()
    if (merged.ok && merged.added > 0) round = probePythonRound()
  }
  if (round.python) {
    resolvedPythonCache = round.python
    pythonFailCache = { until: 0, error: null }
    return resolvedPythonCache
  }
  const err = buildNoPythonError(round.report.map(pythonReportLine))
  pythonFailCache = { until: Date.now() + PYTHON_FAIL_TTL_MS, error: err }
  throw err
}

// ---------------------------------------------------------------
// record-win 防丢账（write-ahead 队列，2026-12-01）。
// 实锤事故：Host 无可用 Python 时（PATH 只有商店桩），用户解题成功、确认
// 记账卡片的瞬间 resolvePython 直接 throw——战绩随「内部异常」弹窗蒸发。
// 机制改为 write-ahead：引擎不可用（解释器探测失败 / 引擎进程起不来 / 引擎
// 非 0 退出）时，先把完整战绩落 <engineRoot>/.pending-wins.jsonl，返回可
// 操作指引；引擎恢复后 drain 自动补记账。入口按 name+flag 去重防连点；
// 每条 attempts 上限防毒丸堵队列；引擎 rc=2（参数拒绝）在 drain 侧摘除
// 并落错误日志（入口已校验，此类属调用方 bug，重试无意义）。下面是纯
// 函数部分（供测试与闭包实现共用）。
// ---------------------------------------------------------------
const PENDING_WINS_NAME = '.pending-wins.jsonl'
const PENDING_WINS_MAX_ATTEMPTS = 10
/** drain 互斥（模块级）：闭包实例各自持有时，同进程多 apply 实例（测试/
 *  嵌套装载）可并发 drain 同一队列文件，交错 rename 会复活已处理条目、
 *  极端时序下双账——进程级互斥一次闭环。 */
let pendingDrainInFlight = false
/** 队列条目 → JSONL 行（字段齐整后追加 ts/attempts，字段序稳定便于 diff；
 *  stuck/lastError 仅在存在时携带——重试上限与末次失败原因要跨轮存活）。 */
function encodePendingWin(entry) {
  const e = {
    ts: entry.ts || new Date().toISOString(),
    name: String(entry.name || ''),
    category: String(entry.category || ''),
    flag: String(entry.flag || ''),
    mode: String(entry.mode || ''),
    summary: String(entry.summary || ''),
    attempts: Number(entry.attempts) || 0,
  }
  if (entry.stuck) e.stuck = true
  if (entry.lastError) e.lastError = String(entry.lastError).slice(0, 200)
  return JSON.stringify(e)
}
/** .pending-wins.jsonl 全文 → 条目数组（坏行以 { bad, raw } 保留证据，不丢）。 */
function parsePendingWins(rawText) {
  const out = []
  for (const raw of String(rawText || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    try {
      const e = JSON.parse(line)
      out.push({ entry: { ts: e.ts || '', name: e.name || '', category: e.category || '', flag: e.flag || '', mode: e.mode || '', summary: e.summary || '', attempts: Number(e.attempts) || 0, stuck: !!e.stuck, lastError: String(e.lastError || '').slice(0, 200) }, raw: line })
    } catch {
      out.push({ bad: true, raw: line })
    }
  }
  return out
}
/** 入口去重与追加位置计算：已有未处理同 (name, flag) 条目则 deduped，不重复
 *  入队（用户连点确认只会产生一条待补记录）。返回 { lines, deduped, total }。 */
function mergePendingWin(existingRaw, entry) {
  const items = parsePendingWins(existingRaw)
  const exists = items.some((it) => !it.bad && it.entry && it.entry.name === entry.name && it.entry.flag === entry.flag)
  if (exists) return { lines: items.map((it) => (it.bad ? it.raw : encodePendingWin(it.entry))), deduped: true, total: items.length }
  const lines = [...items.map((it) => (it.bad ? it.raw : encodePendingWin(it.entry))), encodePendingWin(entry)]
  return { lines, deduped: false, total: lines.length }
}
/** drain 逐条判定：'ok'＝引擎记账成功（摘除）；'bad'＝引擎明确拒绝参数
 *  （摘除且落错误日志——入口校验兜底，防毒丸）；'keep' ＝需重试（保留）。 */
function pendingWinOutcome(code, stdout, stderr) {
  const out = `${String(stdout || '')}\n${String(stderr || '')}`
  if (code === 0) return 'ok'
  if (/record-win requires/.test(out)) return 'bad'
  return 'keep'
}

function apply(ctx, config = {}) {
  return registerCtfpilot(ctx, config)
}
// 工具管理内部函数导出：供 verify-commands.mjs 做纯函数级断言（不执行真实安装）。
const TOOL_INTERNALS = { TOOLS, resolveToolAction, wingetVerb, resolvePkgManager, resetPkgManagerCache, buildToolRequestText, sanitizeText, mergeRegistryPath, pullRegistryPath, toolsStatusRow, resolveInstallAllTargets, buildToolsInstallAllText }
// Python 探测 / record-win 队列内部导出（纯函数级断言，不依赖真实引擎）。
const PYTHON_INTERNALS = { PYTHON_CANDIDATES, wellKnownPythonCandidates, hostRuntimePythonCandidates, vendoredPythonCandidates, probePython, probePythonRound, whereResolvesTo, isStoreAliasPath, buildNoPythonError, pythonReportLine, resetPythonCache, testPython, resolvePythonLauncher, PYTHON_FAIL_TTL_MS, PENDING_WINS_NAME, encodePendingWin, parsePendingWins, mergePendingWin, pendingWinOutcome, PENDING_WINS_MAX_ATTEMPTS }

export { Config, apply, name, inject, COMMANDS, TOOL_INTERNALS, PYTHON_INTERNALS }



