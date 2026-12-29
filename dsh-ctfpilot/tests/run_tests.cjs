/**
 * run_tests.js — 插件测试统一入口。
 * agent 改完代码后跑：node tests/run_tests.js
 * 输出每个测试文件的通过/失败汇总，exit 1 表示有失败。
 */
'use strict'
const { execSync } = require('child_process')
const path = require('path')

const tests = [
  'test_solveboard_core.js',
  'test_solveboard_v5.js',
  'test_openTarget.js',
  'test_card_delete.js',
  'test_steering.js',
  'test_scope_fix.js',
  'test_tool_stall.js',
  'test_replay_convergence.js',
  'test_boardcache_lifecycle.js',
]

let pass = 0, fail = 0
for (const t of tests) {
  const fp = path.join(__dirname, t)
  try {
    execSync(`node "${fp}"`, { stdio: 'pipe', encoding: 'utf8' })
    console.log(`  PASS ${t}`)
    pass++
  } catch (e) {
    const out = (e.stdout || '') + (e.stderr || '')
    console.log(`  FAIL ${t}`)
    console.log(out.split('\n').filter(l => l.includes('FAIL')).join('\n'))
    fail++
  }
}
console.log(`\n${'='.repeat(50)}`)
console.log(`汇总：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
