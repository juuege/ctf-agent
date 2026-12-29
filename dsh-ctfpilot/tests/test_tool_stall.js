/**
 * test_tool_stall.js — 属性测试：同一工具调用 >10 次拦截（死循环根因修复）。
 * 运行：node test_tool_stall.js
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

// ═══ 属性 1：armSolveRun 初始化 toolCallCounts ═══
console.log('\n=== 属性 1：toolCallCounts 初始化 ===')
ok('armSolveRun 有 toolCallCounts', /toolCallCounts:\s*\{\}/.test(libJs))

// ═══ 属性 2：pre-execute 计数 + 拦截 ═══
console.log('\n=== 属性 2：同一工具 >10 次拦截 ===')
{
  // 找 toolCallCounts 递增 + 拦截逻辑
  ok('toolCallCounts 递增', /toolCallCounts\[toolName\]\s*=\s*\(run\.toolCallCounts\[toolName\]\s*\|\|\s*0\)\s*\+\s*1/.test(libJs))
  ok('toolCallCount > 10 拦截', /toolCallCount\s*>\s*10/.test(libJs))
  ok('拦截 reason 含 tool-stall', /tool-stall/.test(libJs))
  ok('拦截调 stopSolveRun', /stopSolveRun\(exec\.agent,\s*run,\s*`同一工具/.test(libJs))
}

// ═══ 属性 3：不同工具不互相影响 ═══
console.log('\n=== 属性 3：不同工具独立计数 ===')
{
  // toolCallCounts 按 toolName 键控——不同工具各自计数
  ok('按 toolName 键控', /toolCallCounts\[toolName\]/.test(libJs))
  ok('toolName 从 exec.name 取', /const toolName = String\(exec\.name/.test(libJs))
}

// ═══ 属性 4：propose_submit 不受 tool-stall 影响 ═══
console.log('\n=== 属性 4：propose_submit 不被拦截 ===')
{
  // propose_submit 在 toolCallCounts 递增之前检查 flagWatch
  // 但 toolCallCounts 递增在 propose_submit 检查之后——propose_submit 不会被拦截
  // 确认 propose_submit 在 toolCallCounts 递增之前
  const propIdx = libJs.indexOf("exec.name === 'propose_submit'")
  const countIdx = libJs.indexOf('run.toolCallCounts[toolName]')
  ok('propose_submit 检查在计数之前', propIdx > 0 && propIdx < countIdx, `prop at ${propIdx}, count at ${countIdx}`)
}

// ═══ 属性 5：prompt 有 Solving Strategy ═══
console.log('\n=== 属性 5：prompt 有策略指引 ===')
ok('prompt 有 Solving Strategy', libJs.includes('## Solving Strategy'))
ok('prompt 有 "Do NOT glob"', libJs.includes('Do NOT glob'))

console.log(`\n${'='.repeat(50)}`)
console.log(`tool-stall 属性测试结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
