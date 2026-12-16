/**
 * 消融会话 Host 硬门禁回归（完全合成、独立临时目录）。
 * 覆盖：普通会话直通、非 report 工具预算、成功 report 终态、请求输出上限、
 * 无上报空转收尾、墙钟超时取消、注入失败撤防、自动上报失败显形。
 * 运行：node test/verify-ablation-guard.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import * as MOD from '../lib/index.js'

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok   ${name}`) }
  else { failed++; console.error(`  FAIL ${name}${detail ? ` :: ${String(detail).slice(0, 500)}` : ''}`) }
}
function spawnProbe(command) {
  return new Promise((resolve) => {
    let child
    try { child = spawn(command, ['-c', 'print("py-ok")'], { windowsHide: true }) } catch { resolve(null); return }
    let stdout = ''
    let done = false
    const timer = setTimeout(() => finish(null), 10_000)
    const finish = (value) => { if (!done) { done = true; clearTimeout(timer); resolve(value) } }
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code === 0 && /py-ok/.test(stdout) ? { code } : null))
  })
}
async function findPython() {
  const candidates = [process.env.CTFPILOT_PYTHON, 'python3', 'python', 'C:/Users/Administrator/.local/share/TeleAgent/runtimes/python/python.exe'].filter(Boolean)
  for (const candidate of candidates) if (await spawnProbe(candidate)) return candidate
  return ''
}
function makeAgent(id, sent, cancels, followupError = '') {
  return {
    id,
    followup(message) {
      if (followupError) throw new Error(followupError)
      sent.push({ agent: id, message })
    },
    cancel(cause) { cancels.push({ agent: id, cause }) },
  }
}
function makeExec(agent, name = 'terminal', args = {}) {
  return {
    agent,
    name,
    arguments: args,
    signal: new AbortController().signal,
    concluded: 0,
    concludeTurn() { this.concluded++ },
  }
}
async function waitFor(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('timed out waiting for synthetic guard condition')
}

const python = await findPython()
if (!python) {
  console.error('SKIP: no usable Python found')
  process.exit(2)
}
const dst = mkdtempSync(path.join(os.tmpdir(), 'ctfpilot-ablation-guard-'))
const reportFile = path.join(dst, 'reports.jsonl')
const stub = String.raw`
import json, os, sys
root = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
if len(args) >= 2 and args[0] == "refine" and args[1] == "status":
    trial = args[args.index("--trial") + 1] if "--trial" in args else ""
    runs = []
    if trial == "ab-locked":
        runs = [{"vid": "v1", "round": 1, "item": "synthetic-item", "correct": True}]
    elif os.path.exists(os.path.join(root, "reports.jsonl")):
        with open(os.path.join(root, "reports.jsonl"), encoding="utf-8") as f:
            for line in f:
                row = json.loads(line)
                if "--trial" not in row or row[row.index("--trial") + 1] != trial:
                    continue
                runs.append({"vid": row[row.index("--variant") + 1], "round": int(row[row.index("--round") + 1]), "item": row[row.index("--item") + 1], "correct": row[row.index("--correct") + 1] == "1"})
    print(json.dumps({"trial": trial, "rounds": 1, "round_done": 0, "status": "generated", "scope": {"dir_path": os.path.join(root, "challenge"), "category": "misc"}, "variants": [{"vid": "v0", "role": "incumbent"}, {"vid": "v1", "role": "candidate"}, {"vid": "v2", "role": "candidate"}], "runs": runs}))
    raise SystemExit(0)
if len(args) >= 2 and args[0] == "refine" and args[1] == "ablate-begin":
    trial = args[args.index("--trial") + 1]
    jobs = []
    for vid in ("v1", "v2"):
        jobs.append({"vid": vid, "role": "candidate", "name": "synthetic", "kb": os.path.join(root, "shadow-" + vid + ".sqlite"), "tag": trial + "-" + vid + "-tag", "item": "synthetic-item", "category": "misc"})
    if "--variant" in args:
        jobs = [job for job in jobs if job["vid"] == args[args.index("--variant") + 1]]
    print(json.dumps({"trial": trial, "round": 1, "rounds": 1, "jobs": jobs}))
    raise SystemExit(0)
if len(args) >= 2 and args[0] == "refine" and args[1] == "report":
    trial = args[args.index("--trial") + 1]
    with open(os.path.join(root, "reports.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps(args) + "\n")
    if trial == "ab-fail-report":
        print("[error] synthetic-report-root-cause")
        raise SystemExit(2)
    print(json.dumps({"trial": trial, "correct": 0, "physical_check": True}))
    raise SystemExit(0)
print("[error] unexpected synthetic argv: " + repr(args))
raise SystemExit(2)
`
writeFileSync(path.join(dst, 'ctfpilot.py'), stub, 'utf8')
const originalChallenge = path.join(dst, 'challenge')
mkdirSync(path.join(originalChallenge, '__pycache__'), { recursive: true })
writeFileSync(path.join(originalChallenge, 'puzzle.txt'), 'synthetic challenge payload\n', 'utf8')
writeFileSync(path.join(originalChallenge, '_ctfpilot_model_result.json'), '{"solved":true,"source":"stale"}\n', 'utf8')
writeFileSync(path.join(originalChallenge, '__pycache__', 'old.pyc'), 'stale\n', 'utf8')
function injectedText(agentId) {
  const row = sent.filter((entry) => entry.agent === agentId).at(-1)
  return String(row && row.message && row.message.content && row.message.content[0] && row.message.content[0].text || '')
}
function solveDirFrom(text) {
  const match = /solve "([^"]+)"/.exec(text)
  return match ? match[1] : ''
}
function reports() {
  if (!existsSync(reportFile)) return []
  return readFileSync(reportFile, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
}

const hooks = new Map()
const disposers = []
const tools = []
const commands = []
const sent = []
const cancels = []
const ctx = {
  tools: { register: (tool) => tools.push(tool) },
  commands: { register: (command) => commands.push(command) },
  agentPresets: { select: async () => {} },
  on(event, handler) {
    if (!hooks.has(event)) hooks.set(event, [])
    hooks.get(event).push(handler)
  },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  },
}
let mainError = ''
let appliedAt = 0
try {
  await MOD.apply(ctx, {
    python,
    engineDir: dst,
    ablationCallBudget: 2,
    ablationWallSeconds: 2,
    ablationMaxTokens: 1234,
  })
  appliedAt = Date.now()
  const refine = commands.find((command) => command.name === 'ctf-refine')
  const ablation = tools.find((tool) => tool.name === 'ablation')
  const dispatch = async (trial, agent, vid = 'v1', retry = false) => refine.handler({
    agent, rawInput: `ablate --trial ${trial} --variant ${vid} --round 1${retry ? ' --retry' : ''}`,
  })
  const report = async (trial, agent, vid = 'v1') => {
    const exec = makeExec(agent, 'ablation', { action: 'report' })
    return ablation.execute(
      { action: 'report', trial, variant: vid, round: 1, item: 'synthetic-item', correct: 0 }, exec,
    )
  }
  const statusOf = async (trial) => {
    const result = await refine.handler({ agent: ordinary, rawInput: `status --trial ${trial} --as-json` })
    if (result.kind !== 'success') throw new Error(`synthetic status failed: ${result.text}`)
    return JSON.parse(result.text)
  }
  const hook = (event) => {
    const rows = hooks.get(event) || []
    if (!rows.length) throw new Error(`missing hook: ${event}`)
    if (event === 'tools/pre-execute' || event === 'agent/request') {
      return (payload, next) => {
        const dispatch = (index) => index === rows.length
          ? next()
          : rows[index](payload, () => dispatch(index + 1))
        return dispatch(0)
      }
    }
    if (event === 'agent/status') {
      return async (payload) => { for (const row of rows) await row(payload) }
    }
    return rows[rows.length - 1]
  }
  const ordinary = makeAgent('ordinary', sent, cancels)
  const guarded = makeAgent('guarded', sent, cancels)
  const dispatched = await dispatch('ab-guard', guarded)
  check('synthetic refine ablation dispatch succeeds', dispatched.kind === 'success' && sent.some((row) => row.agent === 'guarded'), dispatched.text)
  const guardedSolveDir = solveDirFrom(injectedText('guarded'))
  check('ablation uses a run-scoped clean copy with the original basename', guardedSolveDir && guardedSolveDir !== originalChallenge && path.basename(guardedSolveDir) === path.basename(originalChallenge) && guardedSolveDir.includes(path.join('memory', 'ablation', 'ab-guard', 'clean')), guardedSolveDir)
  check('clean copy excludes historical sidecars but preserves the original', existsSync(path.join(guardedSolveDir, 'puzzle.txt')) && !existsSync(path.join(guardedSolveDir, '_ctfpilot_model_result.json')) && !existsSync(path.join(guardedSolveDir, '__pycache__')) && existsSync(path.join(originalChallenge, '_ctfpilot_model_result.json')), guardedSolveDir)

  const preExecute = hook('tools/pre-execute')
  const onRequest = hook('agent/request')
  const onStatus = hook('agent/status')

  const ordinaryExec = makeExec(ordinary)
  const ordinaryGate = await preExecute(ordinaryExec, async () => ({ kind: 'allow' }))
  check('ordinary session tool calls pass through unchanged', ordinaryGate.kind === 'allow' && ordinaryExec.concluded === 0, JSON.stringify(ordinaryGate))
  const ordinaryRequest = { provider: 'p', model: 'm', reasoningEffort: 'high', maxTokens: 777 }
  const ordinaryResult = await onRequest({ agent: ordinary, signal: new AbortController().signal }, async () => ordinaryRequest)
  check('ordinary session request config is untouched', JSON.stringify(ordinaryResult) === JSON.stringify(ordinaryRequest), JSON.stringify(ordinaryResult))

  const guardedRequest = await onRequest({ agent: guarded, signal: new AbortController().signal }, async () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }))
  check('armed ablation request gets output cap without model changes', guardedRequest.maxTokens === 1234 && guardedRequest.provider === 'p' && guardedRequest.model === 'm' && guardedRequest.reasoningEffort === 'high', JSON.stringify(guardedRequest))

  const first = makeExec(guarded)
  const second = makeExec(guarded)
  const firstGate = await preExecute(first, async () => ({ kind: 'allow' }))
  const secondGate = await preExecute(second, async () => ({ kind: 'allow' }))
  check('tool calls inside the configured budget are allowed', firstGate.kind === 'allow' && secondGate.kind === 'allow', `${firstGate.kind}/${secondGate.kind}`)
  const third = makeExec(guarded)
  const thirdGate = await preExecute(third, async () => ({ kind: 'allow' }))
  const budgetReports = reports().filter((argv) => argv.includes('ab-guard'))
  check('first over-budget ordinary tool call is denied without a false successful-turn conclusion', thirdGate.kind === 'deny' && third.concluded === 0, JSON.stringify(thirdGate))
  check('budget exhaustion performs one real physical-check report', budgetReports.length === 1 && budgetReports[0].includes('--correct') && budgetReports[0].includes('0'), JSON.stringify(budgetReports))
  check('budget path hard-cancels because a denied tool result cannot conclude the turn', cancels.some((row) => row.agent === 'guarded' && row.cause.kind === 'hook' && /budget|预算/i.test(String(row.cause.reason || ''))), JSON.stringify(cancels))

  const successAgent = makeAgent('success', sent, cancels)
  await dispatch('ab-success', successAgent)
  const successSolveDir = solveDirFrom(injectedText('success'))
  check('each dispatch receives a distinct clean run directory', successSolveDir && successSolveDir !== guardedSolveDir && path.basename(successSolveDir) === path.basename(originalChallenge), successSolveDir)
  const successExec = makeExec(successAgent, 'ablation', { action: 'report' })
  const successResult = await ablation.execute(
    { action: 'report', trial: 'ab-success', variant: 'v1', round: 1, item: 'synthetic-item', correct: 0 },
    successExec,
  )
  check('successful agent report concludes the current turn', successResult.ok === true && successExec.concluded === 1, JSON.stringify(successResult))
  await onStatus({ agent: successAgent, status: 'idle' })
  check('successful report disarms idle finalization without duplicate accounting', reports().filter((argv) => argv.includes('ab-success')).length === 1, JSON.stringify(reports()))

  // —— Run-level swarm control plane: parallel keys, single-flight and failure isolation ——
  const parallelA = makeAgent('parallel-a', sent, cancels)
  const parallelB = makeAgent('parallel-b', sent, cancels)
  const parallelResults = await Promise.all([
    dispatch('ab-parallel', parallelA, 'v1'),
    dispatch('ab-parallel', parallelB, 'v2'),
  ])
  check('different variant keys dispatch concurrently into independent armed sessions',
    parallelResults.every((row) => row.kind === 'success') &&
      ['parallel-a', 'parallel-b'].every((id) => sent.some((row) => row.agent === id)),
    JSON.stringify(parallelResults))
  const parallelStatus = await statusOf('ab-parallel')
  const parallelLive = (parallelStatus.live_runs || []).filter((row) => row.phase === 'running')
  check('status exposes both simultaneously running variants through live_runs',
    parallelLive.length === 2 && ['v1', 'v2'].every((vid) => parallelLive.some((row) => row.variant === vid && row.round === 1)) &&
      parallelLive.some((row) => row.variant === 'v1' && row.sid === 'parallel-a') &&
      parallelLive.some((row) => row.variant === 'v2' && row.sid === 'parallel-b'),
    JSON.stringify(parallelStatus.live_runs))
  await report('ab-parallel', parallelA, 'v1')
  await report('ab-parallel', parallelB, 'v2')

  const duplicateAgent = makeAgent('duplicate', sent, cancels)
  await dispatch('ab-duplicate', duplicateAgent)
  const duplicateSentCount = sent.filter((row) => row.agent === 'duplicate').length
  const duplicateResult = await dispatch('ab-duplicate', duplicateAgent)
  check('an active run rejects duplicate dispatch without injecting a second protocol',
    duplicateResult.kind === 'error' && /拒绝重复派发/.test(duplicateResult.text) &&
      sent.filter((row) => row.agent === 'duplicate').length === duplicateSentCount,
    duplicateResult.text)
  await report('ab-duplicate', duplicateAgent)

  const sharedAgent = makeAgent('shared', sent, cancels)
  await dispatch('ab-shared', sharedAgent, 'v1')
  const sharedSentCount = sent.filter((row) => row.agent === 'shared').length
  const sharedResult = await dispatch('ab-shared', sharedAgent, 'v2')
  const sharedRequest = await onRequest({ agent: sharedAgent, signal: new AbortController().signal }, async () => ({ provider: 'p', model: 'm' }))
  check('same-agent reuse is rejected while the original run hard guard remains armed',
    sharedResult.kind === 'error' && /独立会话/.test(sharedResult.text) &&
      sent.filter((row) => row.agent === 'shared').length === sharedSentCount && sharedRequest.maxTokens === 1234,
    `${sharedResult.text} :: ${JSON.stringify(sharedRequest)}`)
  await report('ab-shared', sharedAgent, 'v1')

  const isolationGood = makeAgent('isolation-good', sent, cancels)
  const isolationBad = makeAgent('isolation-bad', sent, cancels, 'synthetic-neighbour-failure')
  const isolationResults = await Promise.all([
    dispatch('ab-isolation', isolationGood, 'v1'),
    dispatch('ab-isolation', isolationBad, 'v2'),
  ])
  const isolationRequest = await onRequest({ agent: isolationGood, signal: new AbortController().signal }, async () => ({ provider: 'p', model: 'm' }))
  check('one injection failure neither blocks nor disarms its neighbouring run',
    isolationResults[0].kind === 'success' && isolationResults[1].kind === 'error' &&
      /synthetic-neighbour-failure/.test(isolationResults[1].text) && isolationRequest.maxTokens === 1234,
    JSON.stringify(isolationResults))
  await report('ab-isolation', isolationGood, 'v1')

  const retryAgent = makeAgent('retry-first', sent, cancels)
  await dispatch('ab-retry', retryAgent)
  await onStatus({ agent: retryAgent, status: 'idle' })
  const retrySentCount = sent.filter((row) => row.agent === 'retry-first').length
  const retryRequired = await dispatch('ab-retry', retryAgent)
  check('an existing unsuccessful score requires explicit --retry and is not re-injected',
    retryRequired.kind === 'error' && /--retry/.test(retryRequired.text) &&
      sent.filter((row) => row.agent === 'retry-first').length === retrySentCount,
    retryRequired.text)
  const retryAgent2 = makeAgent('retry-second', sent, cancels)
  const retryAllowed = await dispatch('ab-retry', retryAgent2, 'v1', true)
  check('an unsuccessful run can be restarted independently with --retry',
    retryAllowed.kind === 'success' && sent.some((row) => row.agent === 'retry-second'), retryAllowed.text)
  await report('ab-retry', retryAgent2, 'v1')

  const lockedAgent = makeAgent('locked', sent, cancels)
  const lockedResult = await dispatch('ab-locked', lockedAgent, 'v1', true)
  const lockedStatus = await statusOf('ab-locked')
  check('a correct scored run is never overwritten even with --retry and gains no false error state',
    lockedResult.kind === 'error' && /拒绝覆盖/.test(lockedResult.text) &&
      !sent.some((row) => row.agent === 'locked') && (lockedStatus.live_runs || []).length === 0,
    `${lockedResult.text} :: ${JSON.stringify(lockedStatus.live_runs)}`)

  const acceptedController = new AbortController()
  const acceptedAgent = {
    id: 'accepted-after-abort',
    followup(message) { sent.push({ agent: this.id, message }); acceptedController.abort() },
    cancel(cause) { cancels.push({ agent: this.id, cause }) },
  }
  const acceptedResult = await refine.handler({
    agent: acceptedAgent, rawInput: 'ablate --trial ab-accepted --variant v1 --round 1', signal: acceptedController.signal,
  })
  const acceptedStatus = await statusOf('ab-accepted')
  const acceptedRequest = await onRequest({ agent: acceptedAgent, signal: new AbortController().signal }, async () => ({ provider: 'p', model: 'm' }))
  check('cancellation during followup preserves the accepted running state instead of enabling a duplicate retry',
    acceptedResult.kind === 'success' && /请勿重复派发/.test(acceptedResult.text) &&
      (acceptedStatus.live_runs || []).some((row) => row.variant === 'v1' && row.phase === 'running') &&
      acceptedRequest.maxTokens === 1234,
    `${acceptedResult.text} :: ${JSON.stringify(acceptedStatus.live_runs)}`)
  await report('ab-accepted', acceptedAgent, 'v1')

  const idleAgent = makeAgent('idle', sent, cancels)
  await dispatch('ab-idle', idleAgent)
  await onStatus({ agent: idleAgent, status: 'idle' })
  check('turn ending without a report is physically settled once', reports().filter((argv) => argv.includes('ab-idle')).length === 1, JSON.stringify(reports()))

  const timeoutAgent = makeAgent('timeout', sent, cancels)
  await dispatch('ab-timeout', timeoutAgent)
  await waitFor(() => reports().some((argv) => argv.includes('ab-timeout')) && cancels.some((row) => row.agent === 'timeout'))
  const timeoutCancel = cancels.find((row) => row.agent === 'timeout')
  check('wall-clock watchdog reports and cancels only its armed agent', timeoutCancel.cause.kind === 'hook' && /timeout|超时/i.test(String(timeoutCancel.cause.reason || '')) && !cancels.some((row) => row.agent === 'ordinary'), JSON.stringify(timeoutCancel))

  const failedAgent = makeAgent('inject-failure', sent, cancels, 'synthetic-inject-failure')
  const failedDispatch = await dispatch('ab-inject-fail', failedAgent)
  const failedRequest = await onRequest({ agent: failedAgent, signal: new AbortController().signal }, async () => ({ provider: 'p', model: 'm', maxTokens: 999 }))
  check('injection failure is explicit and disarms the run', failedDispatch.kind === 'error' && /synthetic-inject-failure/.test(failedDispatch.text) && failedRequest.maxTokens === 999 && !reports().some((argv) => argv.includes('ab-inject-fail')), failedDispatch.text)

  const reportFailureAgent = makeAgent('report-failure', sent, cancels)
  await dispatch('ab-fail-report', reportFailureAgent)
  let failureGate
  for (let i = 0; i < 3; i++) {
    const exec = makeExec(reportFailureAgent)
    failureGate = await preExecute(exec, async () => ({ kind: 'allow' }))
    if (i === 2) {
      check('automatic report failure preserves the root error and never claims success', failureGate.kind === 'deny' && /synthetic-report-root-cause/.test(String(failureGate.reason || '')) && exec.concluded === 0, JSON.stringify(failureGate))
    }
  }
} catch (error) {
  mainError = String((error && error.stack) || error)
  check('ablation guard regression executed without a missing hard-control seam', false, mainError)
} finally {
  // registerCtfpilot 有一次 3 秒启动补账。让它在合成引擎仍存在时完成，
  // 避免清理后 resolveEngine 回退到真实引擎；本测试永不触碰生产账本。
  const drainWait = 3200 - (Date.now() - appliedAt)
  if (appliedAt && drainWait > 0) await new Promise((resolve) => setTimeout(resolve, drainWait))
  for (const dispose of disposers.reverse()) {
    try { await dispose() } catch { /* synthetic teardown only */ }
  }
  rmSync(dst, { recursive: true, force: true })
}
console.log(`RESULT ablation-guard passed=${passed} failed=${failed}`)
if (mainError) console.error(mainError)
process.exitCode = failed ? 1 : 0
