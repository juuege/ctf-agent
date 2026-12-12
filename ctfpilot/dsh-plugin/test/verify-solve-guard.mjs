/**
 * Normal-solve Host lifecycle guard regression (fully synthetic; no real engine,
 * challenge corpus, model request, or ablation trial is touched).
 *
 * Contract: explicit solve-start/continue arms only that Agent; ordinary sessions
 * pass through; call budget, wall clock and repeated identical tool outcomes stop
 * runaway work; idle, physical solve evidence and injection failure disarm safely.
 * Run: node test/verify-solve-guard.mjs
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as MOD from '../lib/index.js'

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok   ${name}`) }
  else { failed++; console.error(`  FAIL ${name}${detail ? ` :: ${String(detail).slice(0, 700)}` : ''}`) }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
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
function makeExec(agent, name = 'terminal', args = { command: 'same synthetic call' }) {
  return {
    agent,
    name,
    arguments: args,
    signal: new AbortController().signal,
    concluded: 0,
    concludeTurn() { this.concluded++ },
  }
}
function makeResult(value = { output: 'same synthetic outcome' }, isError = false) {
  return isError
    ? { isError: true, error: { message: String(value), info: { name: 'SyntheticError', code: 'SYNTHETIC' } }, content: [] }
    : { isError: false, value, content: [] }
}

const dst = mkdtempSync(path.join(os.tmpdir(), 'ctfpilot-solve-guard-'))
writeFileSync(path.join(dst, 'ctfpilot.py'), '# synthetic engine placeholder; execution would fail this test\n', 'utf8')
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
function hook(event) {
  const rows = hooks.get(event) || []
  return rows.length ? rows[rows.length - 1] : null
}
async function allow(exec) {
  const pre = hook('tools/pre-execute')
  if (!pre) return { kind: 'missing-hook' }
  return pre(exec, async () => ({ kind: 'allow' }))
}
async function start(agent, command = 'ctf-solve-start', rawInput = 'quick synthetic challenge') {
  const cmd = commands.find((row) => row.name === command)
  return cmd.handler({ agent, rawInput, signal: new AbortController().signal })
}

let mainError = ''
try {
  await MOD.apply(ctx, {
    python: process.execPath,
    engineDir: dst,
    solveCallBudget: 2,
    solveWallSeconds: 1,
    solveRepeatLimit: 2,
  })
  const ordinary = makeAgent('ordinary', sent, cancels)
  const ordinaryFirst = makeExec(ordinary)
  const ordinaryGate = await allow(ordinaryFirst)
  check('ordinary unarmed session remains outside the solve guard', ordinaryGate.kind === 'allow' && ordinaryFirst.concluded === 0, JSON.stringify(ordinaryGate))
  const ordinaryResult = hook('tools/result')
  if (ordinaryResult) ordinaryResult(makeExec(ordinary), makeResult())
  check('ordinary tool result never cancels an unarmed Agent', !cancels.some((row) => row.agent === 'ordinary'), JSON.stringify(cancels))

  const budgetAgent = makeAgent('budget', sent, cancels)
  const started = await start(budgetAgent)
  check('successful solve-start injects and arms one normal solve', started.kind === 'success' && sent.some((row) => row.agent === 'budget'), started.text)
  const firstGate = await allow(makeExec(budgetAgent))
  const secondGate = await allow(makeExec(budgetAgent))
  const third = makeExec(budgetAgent)
  const thirdGate = await allow(third)
  check('normal solve permits calls within its configured budget', firstGate.kind === 'allow' && secondGate.kind === 'allow', `${firstGate.kind}/${secondGate.kind}`)
  check('normal solve denies the first over-budget call', thirdGate.kind === 'deny' && /预算|budget/i.test(String(thirdGate.reason || '')), JSON.stringify(thirdGate))
  check('normal solve budget stop hard-cancels because denied results cannot conclude a turn', cancels.some((row) => row.agent === 'budget' && row.cause.kind === 'hook'), JSON.stringify(cancels))
  const fourth = makeExec(budgetAgent)
  const fourthGate = await allow(fourth)
  check('a budget-settled solve disarms without repeated denial or accounting', fourthGate.kind === 'allow' && fourth.concluded === 0, JSON.stringify(fourthGate))

  const continueAgent = makeAgent('continue', sent, cancels)
  const continued = await start(continueAgent, 'ctf-continue', 'continue the synthetic challenge')
  const continueThird = makeExec(continueAgent)
  await allow(makeExec(continueAgent))
  await allow(makeExec(continueAgent))
  const continueThirdGate = await allow(continueThird)
  check('explicit continue receives the same bounded lifecycle guard', continued.kind === 'success' && continueThirdGate.kind === 'deny' && cancels.some((row) => row.agent === 'continue' && row.cause.kind === 'hook'), JSON.stringify(continueThirdGate))

  const repeatAgent = makeAgent('repeat', sent, cancels)
  await start(repeatAgent)
  const resultHook = hook('tools/result')
  if (resultHook) {
    resultHook(makeExec(repeatAgent, 'terminal', { command: 'repeat-me' }), makeResult({ output: 'unchanged' }))
    resultHook(makeExec(repeatAgent, 'terminal', { command: 'repeat-me' }), makeResult({ output: 'unchanged' }))
  }
  const repeatCancel = cancels.find((row) => row.agent === 'repeat')
  check('consecutive identical tool call/outcome fingerprints trigger deterministic stall stop', Boolean(resultHook) && Boolean(repeatCancel) && repeatCancel.cause.kind === 'hook' && /重复|停滞|stall|repeat/i.test(String(repeatCancel.cause.reason || '')), JSON.stringify(repeatCancel))

  const distinctAgent = makeAgent('distinct', sent, cancels)
  await start(distinctAgent)
  if (resultHook) {
    resultHook(makeExec(distinctAgent, 'terminal', { command: 'a' }), makeResult({ output: 'one' }))
    resultHook(makeExec(distinctAgent, 'terminal', { command: 'b' }), makeResult({ output: 'two' }))
  }
  check('different tool outcomes do not trigger the repeat-stall detector', !cancels.some((row) => row.agent === 'distinct'), JSON.stringify(cancels))
  await sleep(1150)
  const distinctCancel = cancels.find((row) => row.agent === 'distinct')
  check('wall-clock watchdog stops only its armed normal-solve Agent', Boolean(distinctCancel) && distinctCancel.cause.kind === 'hook' && /超时|timeout|wall/i.test(String(distinctCancel.cause.reason || '')) && !cancels.some((row) => row.agent === 'ordinary'), JSON.stringify(distinctCancel))

  const idleAgent = makeAgent('idle', sent, cancels)
  await start(idleAgent)
  const statusHook = hook('agent/status')
  if (statusHook) await statusHook({ agent: idleAgent, status: 'idle' })
  const idleGate = await allow(makeExec(idleAgent))
  await sleep(1050)
  check('natural idle disarms the per-turn guard without cancellation', idleGate.kind === 'allow' && !cancels.some((row) => row.agent === 'idle'), JSON.stringify(cancels))

  const evidenceAgent = makeAgent('evidence', sent, cancels)
  await start(evidenceAgent)
  await allow(makeExec(evidenceAgent))
  if (resultHook) {
    resultHook(makeExec(evidenceAgent, 'ctfpilot', { command: 'solve', challenge: 'synthetic' }), makeResult({ solved: true, run_id: 'synthetic-run', flag: 'flag{synthetic}' }))
  }
  const afterEvidence = []
  for (let i = 0; i < 3; i++) afterEvidence.push(await allow(makeExec(evidenceAgent)))
  await sleep(1050)
  check('physically verified solve evidence disarms budgets and watchdog', afterEvidence.every((row) => row.kind === 'allow') && !cancels.some((row) => row.agent === 'evidence'), JSON.stringify(afterEvidence))

  const failedAgent = makeAgent('inject-failure', sent, cancels, 'synthetic-solve-inject-failure')
  const failedStart = await start(failedAgent)
  const failedGate = await allow(makeExec(failedAgent))
  await sleep(1050)
  check('failed injection is explicit and leaves no armed watchdog', failedStart.kind === 'error' && /synthetic-solve-inject-failure/.test(failedStart.text) && failedGate.kind === 'allow' && !cancels.some((row) => row.agent === 'inject-failure'), failedStart.text)

  const hostLog = path.join(dst, 'redrill-host.log')
  const hostText = existsSync(hostLog) ? readFileSync(hostLog, 'utf8') : ''
  check('normal solve stopping never performs ablation finalization', !hostText.includes('"source":"ablation-guard"'), hostText.slice(-1000))
} catch (error) {
  mainError = String((error && error.stack) || error)
  check('solve guard regression executed without a missing hard-control seam', false, mainError)
} finally {
  // Match verify-ablation-guard: allow the plugin startup drain to finish while
  // the synthetic engine directory still exists, then dispose only this instance.
  await sleep(3200)
  for (const dispose of disposers.reverse()) {
    try { await dispose() } catch { /* synthetic teardown only */ }
  }
  rmSync(dst, { recursive: true, force: true })
}
console.log(`RESULT solve-guard passed=${passed} failed=${failed}`)
if (mainError) console.error(mainError)
process.exitCode = failed ? 1 : 0
