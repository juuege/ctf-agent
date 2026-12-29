/**
 * test_steering.js — 属性测试：steering 机制（同一工具 8 次注入引导，不 deny）。
 * 运行：node test_steering.js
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

// ═══ 属性 1：post-execute 有 steering 逻辑 ═══
console.log('\n=== 属性 1：steering 逻辑存在 ===')
ok('post-execute 有 toolCallCounts', /toolCallCounts/.test(libJs))
ok('同一工具计数递增', /toolCallCounts\[toolName\]\s*=\s*\(run\.toolCallCounts\[toolName\]\s*\|\|\s*0\)\s*\+\s*1/.test(libJs))
ok('count === 8 触发 steering', /count\s*===\s*8/.test(libJs))
ok('steering 调 injectAgentMessage', /injectAgentMessage\(exec\.agent.*steer:\s*true/.test(libJs))

// ═══ 属性 2：steering 不 deny（不阻断 agent） ═══
console.log('\n=== 属性 2：steering 不 deny ===')
{
  // steering 块在 post-execute 里，不返回 deny
  ok('post-execute 有 toolCallCounts', libJs.includes('run.toolCallCounts'))
  // steering 不返回 deny——它调 injectAgentMessage 后继续
  const steerBlock = libJs.match(/count === 8[\s\S]{0,500}/)
  ok('steering 不 return deny', steerBlock && !/kind:\s*'deny'/.test(steerBlock[0]))
  // pre-execute 没有 tool-stall deny
  ok('pre-execute 无 tool-stall', !/tool-stall/.test(libJs))
}

// ═══ 属性 3：propose_submit 不触发 steering ═══
console.log('\n=== 属性 3：propose_submit 不触发 steering ===')
{
  ok('propose_submit 跳过 steering', /toolName\s*&&\s*toolName\s*!==\s*'propose_submit'/.test(libJs))
}

// ═══ 属性 4：steering 消息有具体引导 ═══
console.log('\n=== 属性 4：steering 消息有引导 ===')
{
  ok('steering 消息有 "STOP repeating"', /STOP repeating/.test(libJs))
  ok('steering 消息有 "Change your approach"', /Change your approach/.test(libJs))
  ok('steering 消息有 "Python"', /Python/.test(libJs))
  ok('steering 消息有 "web"', /web/.test(libJs))
}

// ═══ 属性 5：prompt 有 Solving Strategy ═══
console.log('\n=== 属性 5：prompt 有策略指引 ===')
ok('prompt 有 Solving Strategy', libJs.includes('## Solving Strategy'))
ok('prompt 有 "Do NOT glob"', libJs.includes('Do NOT glob'))

console.log(`\n${'='.repeat(50)}`)
console.log(`steering 属性测试结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
