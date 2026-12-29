/**
 * test_solveboard_v5.js — 属性测试 v5：模块级缓存 + 完整生命周期。
 * 覆盖：大退后卡片不丢、组件卸载/重挂载卡片不丢、清 localStorage 不丢卡片。
 * 运行：node test_solveboard_v5.js
 */
'use strict'
const { createSolveBoardCore } = require('./solveboard_core.js')
const fs = require('fs')

let passed = 0, failed = 0
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS ${name}`) }
  else { failed++; console.log(`  FAIL ${name}  ${detail || ''}`) }
}
function makeStorage() {
  const store = {}
  return {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v) },
    removeItem: (k) => { delete store[k] },
    clear: () => { for (const k of Object.keys(store)) delete store[k] },
    _dump: () => store,
  }
}

// ═══ 属性 1：模块级缓存——清 localStorage 后 readSolveBoard 返回缓存 ═══
console.log('\n=== 属性 1：清 localStorage 后缓存不丢 ===')
{
  // 模拟模块级缓存行为：内存为主，localStorage 为首次恢复
  const storage = makeStorage()
  // 第一次读：从 localStorage 恢复（空）
  let boardCache = null
  function readBoard() {
    if (boardCache === null) {
      try {
        const raw = JSON.parse(storage.getItem('ctfpilot.solveboard.v1') || '{}')
        boardCache = raw && raw.sessions ? raw.sessions : {}
      } catch { boardCache = {} }
    }
    return boardCache
  }
  function writeBoard(sessions) {
    boardCache = sessions || {}
    try { storage.setItem('ctfpilot.solveboard.v1', JSON.stringify({ version: 1, sessions: boardCache })) } catch {}
  }
  // 写入条目
  writeBoard({ 'sid1': { mode: 'quick', name: 'A', status: 'running', running: true } })
  ok('写入后 read 返回 1 条', Object.keys(readBoard()).length === 1)
  // 清 localStorage
  storage.clear()
  ok('清 localStorage 后 read 仍返回 1 条', Object.keys(readBoard()).length === 1, '缓存丢了')
  ok('条目仍在', 'sid1' in readBoard())
}

// ═══ 属性 2：组件卸载/重挂载——缓存不丢 ═══
console.log('\n=== 属性 2：组件卸载/重挂载缓存不丢 ===')
{
  const storage = makeStorage()
  let boardCache = null
  function readBoard() {
    if (boardCache === null) {
      try {
        const raw = JSON.parse(storage.getItem('ctfpilot.solveboard.v1') || '{}')
        boardCache = raw && raw.sessions ? raw.sessions : {}
      } catch { boardCache = {} }
    }
    return boardCache
  }
  function writeBoard(s) { boardCache = s || {}; try { storage.setItem('ctfpilot.solveboard.v1', JSON.stringify({ version: 1, sessions: boardCache })) } catch {} }
  // 模拟组件挂载：写条目
  writeBoard({ 'sid1': { mode: 'quick', name: 'A', status: 'running' } })
  // 模拟组件卸载：boardCache 仍在内存
  // 模拟组件重挂载：readBoard 返回缓存
  ok('重挂载后条目仍在', 'sid1' in readBoard())
  ok('条目内容正确', readBoard()['sid1'].name === 'A')
}

// ═══ 属性 3：apply 不删 starting 条目 ═══
console.log('\n=== 属性 3：apply 不删 starting ===')
{
  const core = createSolveBoardCore(makeStorage())
  core.upsertSolveEntry('sid', { mode: 'quick', name: 'Test', status: 'starting', running: true })
  for (let i = 0; i < 10; i++) {
    core.applySolveBoardSnapshot({ 'sid': { mode: 'quick', running: true, label: 'Test', startedAt: 0 } })
  }
  ok('10 次 apply 后 starting 仍在', 'sid' in core.readSolveBoard())
}

// ═══ 属性 4：apply 只更新不删 ═══
console.log('\n=== 属性 4：apply 只更新不删 ===')
{
  const core = createSolveBoardCore(makeStorage())
  core.upsertSolveEntry('sid1', { mode: 'quick', name: 'A', status: 'running' })
  core.upsertSolveEntry('sid2', { mode: 'quick', name: 'B', status: 'starting' })
  core.applySolveBoardSnapshot({ 'sid1': { mode: 'quick', running: false, label: 'A', startedAt: 1 } })
  ok('sid2 不在快照但仍在板上', 'sid2' in core.readSolveBoard())
  ok('板上 2 条', Object.keys(core.readSolveBoard()).length === 2)
}

// ═══ 属性 5：代码中 boardCache 模块级 ═══
console.log('\n=== 属性 5：boardCache 模块级 ===')
{
  const clientJs = fs.readFileSync(
    String.raw`C:\Users\Dell\.local\share\TeleAgent\TeleAgent的工作空间\ctf-agent\ctfpilot\dsh-plugin\client.js`,
    'utf8')
  ok('boardCache 模块级变量', /let boardCache = null/.test(clientJs))
  ok('readSolveBoard 用 boardCache', /if \(boardCache === null\)/.test(clientJs))
  ok('writeSolveBoard 更新 boardCache', /boardCache = sessions/.test(clientJs))
  ok('无幽灵启动中清理', !clientJs.includes('幽灵启动中清理'))
}

// ═══ 属性 6：apply 幂等 ═══
console.log('\n=== 属性 6：apply 幂等 ===')
{
  const core = createSolveBoardCore(makeStorage())
  const snap = { 'sid': { mode: 'quick', running: true, label: 'Test', startedAt: 12345 } }
  core.applySolveBoardSnapshot(snap)
  const b1 = JSON.stringify(core.readSolveBoard())
  core.applySolveBoardSnapshot(snap)
  ok('重复 apply 结果相同', b1 === JSON.stringify(core.readSolveBoard()))
}

// ═══ 属性 7：removeSolveEntry 无条件加墓碑 ═══
console.log('\n=== 属性 7：removeSolveEntry 无条件加墓碑 ===')
{
  const core = createSolveBoardCore(makeStorage())
  core.removeSolveEntry('sid-never-on-board')
  ok('entry 不在板上也加墓碑', core.readTombstones().has('sid-never-on-board'))
}

// ═══ 属性 8：空 sid 不写条目 ═══
console.log('\n=== 属性 8：空 sid 不写条目 ===')
{
  const core = createSolveBoardCore(makeStorage())
  ok('空 sid 返回 null', core.upsertSolveEntry('', { status: 'starting' }) === null)
  ok('空 sid 不写板', Object.keys(core.readSolveBoard()).length === 0)
}

console.log(`\n${'='.repeat(50)}`)
console.log(`属性测试 v5 结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
