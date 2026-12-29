/**
 * test_card_delete.js — 属性测试：卡片删除按钮可点（role='button' 已删）。
 */
'use strict'
const fs = require('fs')
let passed = 0, failed = 0
function ok(name, cond) { if (cond) { passed++; console.log(`  PASS ${name}`) } else { failed++; console.log(`  FAIL ${name}`) } }

const clientJs = fs.readFileSync(
  String.raw`C:\Users\Dell\.local\share\TeleAgent\TeleAgent的工作空间\ctf-agent\ctfpilot\dsh-plugin\client.js`, 'utf8')

// 属性 1：卡片 div 无 role='button'（内含 button 元素，嵌套非法）
console.log('\n=== 属性 1：卡片无 role=button ===')
ok('卡片 div 无 role: button', !/role:\s*'button'[\s\S]{0,200}ctfp-scard/.test(clientJs) && !/ctfp-scard[\s\S]{0,200}role:\s*'button'/.test(clientJs))

// 属性 2：× 按钮有 stopPropagation
console.log('\n=== 属性 2：× 按钮 stopPropagation ===')
ok('× 按钮有 stopPropagation', /e\.stopPropagation\(\).*onDelete\(\)/.test(clientJs))

// 属性 3：卡片有 onClick + tabIndex（可点可聚焦）
console.log('\n=== 属性 3：卡片可点可聚焦 ===')
ok('卡片有 onClick', /onClick.*onJump\(sid\)/.test(clientJs))
ok('卡片有 tabIndex', /tabIndex:\s*0/.test(clientJs))

console.log(`\n${'='.repeat(50)}`)
console.log(`属性测试 card_delete 结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
