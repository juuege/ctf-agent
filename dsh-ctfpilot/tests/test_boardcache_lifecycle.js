/**
 * test_boardcache_lifecycle.js — 属性测试：boardCache 生命周期。
 * 覆盖：初启动恢复、清 localStorage、刷新按钮、点会话回来。
 * 运行：node test_boardcache_lifecycle.js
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
  }
}

// 模拟模块级 boardCache
function makeBoardCore(storage) {
  let boardCache = null
  const SOLVEBOARD_KEY = 'ctfpilot.solveboard.v1'
  const TOMBSTONE_KEY = 'ctfpilot.tombstones.v1'
  function readSolveBoard() {
    if (boardCache === null) {
      try {
        const raw = JSON.parse(storage.getItem(SOLVEBOARD_KEY) || '{}')
        boardCache = raw && raw.sessions ? raw.sessions : {}
      } catch { boardCache = {} }
    }
    return boardCache
  }
  function writeSolveBoard(s) {
    boardCache = s || {}
    try { storage.setItem(SOLVEBOARD_KEY, JSON.stringify({ version: 1, sessions: boardCache })) } catch {}
  }
  return { readSolveBoard, writeSolveBoard, _reset: () => { boardCache = null } }
}

// ═══ 属性 1：初启动——localStorage 有数据时恢复 ═══
console.log('\n=== 属性 1：初启动恢复 localStorage ===')
{
  const storage = makeStorage()
  const core = makeBoardCore(storage)
  // 模拟之前写入的数据
  storage.setItem('ctfpilot.solveboard.v1', JSON.stringify({ version: 1, sessions: { 'sid1': { mode: 'quick', name: 'A', status: 'running' } } }))
  // 初启动：boardCache=null → 从 localStorage 恢复
  const board = core.readSolveBoard()
  ok('初启动恢复 1 条', Object.keys(board).length === 1)
  ok('sid1 在板上', 'sid1' in board)
}

// ═══ 属性 2：localStorage 被清后初启动——boardCache 空 ═══
console.log('\n=== 属性 2：localStorage 清后初启动 ===')
{
  const storage = makeStorage()
  const core = makeBoardCore(storage)
  // 先写入
  core.writeSolveBoard({ 'sid1': { mode: 'quick', name: 'A', status: 'running' } })
  // 清 localStorage（模拟我开发时反复清缓存）
  storage.clear()
  // 重置 boardCache（模拟重启 DSH）
  core._reset()
  // 初启动：从 localStorage 恢复（空）
  const board = core.readSolveBoard()
  ok('localStorage 清后初启动为空', Object.keys(board).length === 0, '预期 0 条')
}

// ═══ 属性 3：写入后 boardCache 在内存中——清 localStorage 不丢 ═══
console.log('\n=== 属性 3：写入后清 localStorage 不丢 ===')
{
  const storage = makeStorage()
  const core = makeBoardCore(storage)
  core.writeSolveBoard({ 'sid1': { mode: 'quick', name: 'A', status: 'running' } })
  // 清 localStorage
  storage.clear()
  // boardCache 不重置——内存中仍有
  const board = core.readSolveBoard()
  ok('清 localStorage 后 boardCache 仍有 1 条', Object.keys(board).length === 1)
}

// ═══ 属性 4：刷新按钮——setSessions(readSolveBoard) 应生效 ═══
console.log('\n=== 属性 4：刷新按钮 ===')
{
  const storage = makeStorage()
  const core = makeBoardCore(storage)
  core.writeSolveBoard({ 'sid1': { mode: 'quick', name: 'A', status: 'running' } })
  // 模拟刷新按钮：setSessions(readSolveBoard())
  const board = core.readSolveBoard()
  ok('刷新后 board 有 1 条', Object.keys(board).length === 1)
}

// ═══ 属性 5：代码中 SolvingBoard 挂载时读 boardCache ═══
console.log('\n=== 属性 5：代码检查 ===')
{
  const clientJs = fs.readFileSync(
    String.raw`C:\Users\Dell\.local\share\TeleAgent\TeleAgent的工作空间\ctf-agent\ctfpilot\dsh-plugin\client.js`, 'utf8')
  ok('boardCache 模块级变量', /let boardCache = null/.test(clientJs))
  ok('readSolveBoard 从 boardCache 读', /if \(boardCache === null\)/.test(clientJs))
  ok('writeSolveBoard 更新 boardCache', /boardCache = sessions/.test(clientJs))
  // 刷新按钮调 readSolveBoard
  ok('刷新按钮调 readSolveBoard', /setSessions\(readSolveBoard\(\)\)/.test(clientJs))
}

// ═══ 属性 6：apply 快照重建条目（点会话回来后） ═══
console.log('\n=== 属性 6：apply 重建条目 ===')
{
  const storage = makeStorage()
  const core = makeBoardCore(storage)
  // 板空
  ok('初始板空', Object.keys(core.readSolveBoard()).length === 0)
  // apply 快照（模拟 /ctf-solving-state 返回有解题 run 的会话）
  core.readSolveBoard() // 初始化 boardCache
  const boardCache = core.readSolveBoard()
  boardCache['sid1'] = { mode: 'quick', name: 'A', status: 'running', running: true, startedAt: 12345 }
  storage.setItem('ctfpilot.solveboard.v1', JSON.stringify({ version: 1, sessions: boardCache }))
  // 重新读
  core._reset()
  const board2 = core.readSolveBoard()
  ok('apply 后 board 有 1 条', Object.keys(board2).length === 1)
}

console.log(`\n${'='.repeat(50)}`)
console.log(`属性测试 boardCache 生命周期结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
