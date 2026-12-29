/**
 * test_replay_convergence.js — replay 测试：验证 agent 在 N 次调用内收敛。
 * 运行：node test_replay_convergence.js
 * 检查 redrill-host.log 中 solve-tool-log 记录的工具调用序列。
 */
'use strict'
const fs = require('fs')
const path = require('path')

const REDRILL_LOG = String.raw`C:\Users\Dell\.local\share\TeleAgent\TeleAgent的工作空间\ctf-agent\ctfpilot\dsh-plugin\engine\redrill-host.log`

let passed = 0, failed = 0
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS ${name}`) }
  else { failed++; console.log(`  FAIL ${name}  ${detail || ''}`) }
}

// 读 redrill-host.log 中 solve-tool-log 记录
function readToolCalls() {
  if (!fs.existsSync(REDRILL_LOG)) return []
  const lines = fs.readFileSync(REDRILL_LOG, 'utf8').split('\n')
  const calls = []
  for (const line of lines) {
    if (!line.includes('solve-tool-log')) continue
    try {
      const obj = JSON.parse(line)
      if (obj.event === 'call' && obj.source === 'solve-tool-log') {
        calls.push({ call: obj.detail.call, tool: obj.detail.tool, args: obj.detail.args, result: obj.detail.result })
      }
    } catch (_e) { /* skip */ }
  }
  return calls
}

// ═══ 属性 1：工具调用日志存在 ═══
console.log('\n=== 属性 1：工具调用日志存在 ===')
{
  const calls = readToolCalls()
  ok('redrill-host.log 有 solve-tool-log 记录', calls.length > 0, '无记录——日志未写入')
  if (calls.length > 0) {
    ok('记录有 call 序号', typeof calls[0].call === 'number')
    ok('记录有 tool 名', typeof calls[0].tool === 'string')
    ok('记录有 args 摘要', typeof calls[0].args === 'string')
    ok('记录有 result 摘要', typeof calls[0].result === 'string')
  }
}

// ═══ 属性 2：glob 调用不超过 5 次（策略指引生效） ═══
console.log('\n=== 属性 2：glob 调用 ≤ 5 次 ===')
{
  const calls = readToolCalls()
  const globCalls = calls.filter(c => c.tool === 'glob')
  ok('glob 调用 ≤ 5 次', globCalls.length <= 5, `actual=${globCalls.length}`)
  if (globCalls.length > 5) {
    console.log(`  glob patterns used:`)
    globCalls.forEach(c => console.log(`    call ${c.call}: ${c.args}`))
  }
}

// ═══ 属性 3：收敛——30 次调用内有 propose_submit 或 disarm ═══
console.log('\n=== 属性 3：收敛 ===')
{
  const calls = readToolCalls()
  const hasSubmit = calls.some(c => c.tool === 'propose_submit')
  // disarm 在 redrill-host.log 中是 solve-guard disarmed 事件
  const logText = fs.existsSync(REDRILL_LOG) ? fs.readFileSync(REDRILL_LOG, 'utf8') : ''
  const hasDisarm = /solve-guard.*disarmed/.test(logText)
  ok('有 propose_submit 调用', hasSubmit, 'agent 没调 propose_submit')
  ok('有 disarm（run 终止）', hasDisarm, 'run 没终止')
  // 30 次内收敛
  const totalCalls = calls.length
  ok('总调用 ≤ 30', totalCalls <= 30, `actual=${totalCalls}`)
}

// ═══ 属性 4：prompt 有 Solving Strategy ═══
console.log('\n=== 属性 4：prompt 有策略指引 ===')
{
  const libJs = fs.readFileSync(
    String.raw`C:\Users\Dell\.local\share\TeleAgent\TeleAgent的工作空间\ctf-agent\ctfpilot\dsh-plugin\lib\index.js`, 'utf8')
  ok('prompt 有 Solving Strategy', libJs.includes('## Solving Strategy'))
  ok('prompt 有 "Do NOT glob"', libJs.includes('Do NOT glob'))
  ok('prompt 有 "change your approach"', libJs.includes('change your approach'))
  ok('prompt 有 "propose_submit"', libJs.includes('propose_submit'))
}

console.log(`\n${'='.repeat(50)}`)
console.log(`replay 收敛测试结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
