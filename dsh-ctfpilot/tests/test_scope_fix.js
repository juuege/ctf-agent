/**
 * test_scope_fix.js — 属性测试：ctf2PracticeSubmit 在 propose_submit 之前定义（作用域修复）。
 * 运行：node test_scope_fix.js
 */
'use strict'
const fs = require('fs')

let passed = 0, failed = 0
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS ${name}`) }
  else { failed++; console.log(`  FAIL ${name}  ${detail || ''}`) }
}

const libJs = fs.readFileSync(
  String.raw`C:\Users\Dell\.local\share\TeleAgent\TeleAgent的工作空间\ctf-agent\ctfpilot\dsh-plugin\lib\index.js`, 'utf8')

// ═══ 属性 1：ctf2EngineCall 在 propose_submit 之前 ═══
console.log('\n=== 属性 1：ctf2EngineCall 在 propose_submit 之前 ===')
{
  const engineCallIdx = libJs.indexOf('async function ctf2EngineCall')
  const submitIdx = libJs.indexOf("name: 'propose_submit'")
  ok('ctf2EngineCall 在 propose_submit 之前', engineCallIdx > 0 && engineCallIdx < submitIdx, `engineCall at ${engineCallIdx}, submit at ${submitIdx}`)
}

// ═══ 属性 2：ctf2PracticeSubmit 在 propose_submit 之前 ═══
console.log('\n=== 属性 2：ctf2PracticeSubmit 在 propose_submit 之前 ===')
{
  const practiceIdx = libJs.indexOf('async function ctf2PracticeSubmit')
  const submitIdx = libJs.indexOf("name: 'propose_submit'")
  ok('ctf2PracticeSubmit 在 propose_submit 之前', practiceIdx > 0 && practiceIdx < submitIdx, `practice at ${practiceIdx}, submit at ${submitIdx}`)
}

// ═══ 属性 3：ctf2CompetitionSubmit 在 propose_submit 之前 ═══
console.log('\n=== 属性 3：ctf2CompetitionSubmit 在 propose_submit 之前 ===')
{
  const compIdx = libJs.indexOf('async function ctf2CompetitionSubmit')
  const submitIdx = libJs.indexOf("name: 'propose_submit'")
  ok('ctf2CompetitionSubmit 在 propose_submit 之前', compIdx > 0 && compIdx < submitIdx, `comp at ${compIdx}, submit at ${submitIdx}`)
}

// ═══ 属性 4：无重复定义 ═══
console.log('\n=== 属性 4：无重复定义 ===')
{
  const engineCalls = (libJs.match(/async function ctf2EngineCall/g) || []).length
  const practiceCalls = (libJs.match(/async function ctf2PracticeSubmit/g) || []).length
  const compCalls = (libJs.match(/async function ctf2CompetitionSubmit/g) || []).length
  ok('ctf2EngineCall 只定义 1 次', engineCalls === 1, `actual=${engineCalls}`)
  ok('ctf2PracticeSubmit 只定义 1 次', practiceCalls === 1, `actual=${practiceCalls}`)
  ok('ctf2CompetitionSubmit 只定义 1 次', compCalls === 1, `actual=${compCalls}`)
}

// ═══ 属性 5：propose_submit 调 ctf2PracticeSubmit ═══
console.log('\n=== 属性 5：propose_submit 调 ctf2PracticeSubmit ===')
{
  const submitIdx = libJs.indexOf("name: 'propose_submit'")
  const nextRegister = libJs.indexOf('ctx.tools.register', submitIdx + 10)
  const submitBlock = libJs.slice(submitIdx, nextRegister > 0 ? nextRegister : submitIdx + 5000)
  ok('propose_submit 调 ctf2PracticeSubmit', /ctf2PracticeSubmit/.test(submitBlock))
  ok('propose_submit 调 ctf2CompetitionSubmit', /ctf2CompetitionSubmit/.test(submitBlock))
}

console.log(`\n${'='.repeat(50)}`)
console.log(`作用域修复属性测试结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
