/**
 * test_openTarget.js — 属性测试：openTargetSession 跳转成功后不删卡片。
 */
'use strict'
const fs = require('fs')

let passed = 0, failed = 0
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS ${name}`) }
  else { failed++; console.log(`  FAIL ${name}  ${detail || ''}`) }
}

const clientJs = fs.readFileSync(
  String.raw`C:\Users\Dell\.local\share\TeleAgent\TeleAgent的工作空间\ctf-agent\ctfpilot\dsh-plugin\client.js`,
  'utf8')

// ═══ 属性 1：ws.openSession 成功后有 return ═══
console.log('\n=== 属性 1：openSession 成功后 return ===')
{
  // 找 "await ws.openSession(sid)" 之后的 return
  const openIdx = clientJs.indexOf('await ws.openSession(sid)')
  ok('ws.openSession 调用存在', openIdx > 0)
  if (openIdx > 0) {
    // 找 openSession 后的 return（在 catch 之前）
    const afterOpen = clientJs.slice(openIdx, openIdx + 500)
    const catchIdx = afterOpen.indexOf('} catch (e2)')
    const returnIdx = afterOpen.indexOf('return // 成功即返回')
    ok('openSession 后有 return（在 catch 前）', returnIdx > 0 && returnIdx < catchIdx, `return at ${returnIdx}, catch at ${catchIdx}`)
  }
}

// ═══ 属性 2：removeSolveEntry 在 return 之后（兜底） ═══
console.log('\n=== 属性 2：removeSolveEntry 在兜底位置 ===')
{
  const returnIdx = clientJs.indexOf('return // 成功即返回')
  const removeIdx = clientJs.indexOf('removeSolveEntry(sid)', returnIdx)
  ok('removeSolveEntry 在 return 之后', removeIdx > returnIdx, `remove at ${removeIdx}, return at ${returnIdx}`)
}

// ═══ 属性 3：sessions.open 成功后也有 return ═══
console.log('\n=== 属性 3：sessions.open 成功后 return ===')
{
  const ssOpenIdx = clientJs.indexOf('ss.open(sid)')
  ok('ss.open 调用存在', ssOpenIdx > 0)
  if (ssOpenIdx > 0) {
    const afterSs = clientJs.slice(ssOpenIdx, ssOpenIdx + 300)
    ok('ss.open 后有 return', /return/.test(afterSs))
  }
}

// ═══ 属性 4：代码中 return 在 removeSolveEntry 前 ═══
console.log('\n=== 属性 4：return 保护 removeSolveEntry ===')
{
  // 整个 openTargetSession 函数里，return 应在 removeSolveEntry 前
  const funcStart = clientJs.indexOf('async function openTargetSession')
  const funcEnd = clientJs.indexOf('\n    }', funcStart)
  const func = clientJs.slice(funcStart, funcEnd)
  const retIdx = func.lastIndexOf('return')
  const rmIdx = func.indexOf('removeSolveEntry(sid)')
  ok('函数内 return 在 removeSolveEntry 前', retIdx > 0 && retIdx < rmIdx, `ret at ${retIdx}, rm at ${rmIdx}`)
}

console.log(`\n${'='.repeat(50)}`)
console.log(`属性测试 openTarget 结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
