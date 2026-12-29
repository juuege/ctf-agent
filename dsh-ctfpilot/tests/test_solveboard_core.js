/**
 * test_solveboard_core.js — 属性测试：真正 require solveboard_core.js，
 * 用 mock localStorage 测试修过的每个 bug 的不变量。
 * 运行：node test_solveboard_core.js
 */
'use strict'
const { createSolveBoardCore } = require('./solveboard_core.js')

let passed = 0, failed = 0
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS ${name}`) }
  else { failed++; console.log(`  FAIL ${name}  ${detail || ''}`) }
}

// mock localStorage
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

// ═══════════════════════════════════════════════════════════════
// 属性 1：空 sid 不写条目（空 sid 幽灵卡根因）
// 不变量：sid 为空时 upsertSolveEntry 返回 null，不写板
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 1：空 sid 不写条目 ===')
{
  const core = createSolveBoardCore(makeStorage())
  const result = core.upsertSolveEntry('', { status: 'starting', name: 'test' })
  ok('空 sid 返回 null', result === null)
  ok('空 sid 不写板', Object.keys(core.readSolveBoard()).length === 0)
}

// ═══════════════════════════════════════════════════════════════
// 属性 2：无解题 run 的会话不进板（幽灵"未命名挑战"根因）
// 不变量：mode 为空的 sid 不建条目
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 2：无解题 run 的会话不进板 ===')
{
  const storage = makeStorage()
  const core = createSolveBoardCore(storage)
  // 先写一个有 mode 的条目
  core.upsertSolveEntry('real-sid', { mode: 'quick', name: 'Real', status: 'running' })
  // apply 快照里有一个 mode 空的 sid（普通聊天会话）
  core.applySolveBoardSnapshot({
    'real-sid': { mode: 'quick', running: true, label: 'Real', startedAt: 12345 },
    'ghost-sid': { mode: '', running: true, label: '', startedAt: 0 },
  })
  const board = core.readSolveBoard()
  ok('有 mode 的 sid 在板上', 'real-sid' in board)
  ok('无 mode 的 sid 不在板上', !('ghost-sid' in board), `board keys=${Object.keys(board)}`)
  ok('板上只有 1 条', Object.keys(board).length === 1)
}

// ═══════════════════════════════════════════════════════════════
// 属性 3：迁移不产生两张卡（removeSolveEntry 无条件加墓碑）
// 不变量：removeSolveEntry 后 apply 不重建条目
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 3：removeSolveEntry 无条件加墓碑 ===')
{
  const storage = makeStorage()
  const core = createSolveBoardCore(storage)
  // 写条目
  core.upsertSolveEntry('sid-old', { mode: 'quick', name: 'CTF2', status: 'starting' })
  // removeSolveEntry
  core.removeSolveEntry('sid-old')
  // apply 快照（模拟轮询）——墓碑应阻止重建
  core.applySolveBoardSnapshot({
    'sid-old': { mode: 'quick', running: true, label: 'CTF2', startedAt: 12345 },
  })
  const board = core.readSolveBoard()
  ok('removeSolveEntry 后条目不在板上', !('sid-old' in board))
  ok('板上 0 条', Object.keys(board).length === 0)
  // 墓碑检查
  const tomb = core.readTombstones()
  ok('墓碑包含 sid-old', tomb.has('sid-old'))
}

// ═══════════════════════════════════════════════════════════════
// 属性 4：removeSolveEntry 在条目已删时也加墓碑
// 不变量：entry 不在板上时 removeSolveEntry 仍加墓碑
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 4：entry 已删时 removeSolveEntry 仍加墓碑 ===')
{
  const storage = makeStorage()
  const core = createSolveBoardCore(storage)
  // 不写条目直接 remove（模拟 apply 已删）
  core.removeSolveEntry('sid-never-on-board')
  const tomb = core.readTombstones()
  ok('墓碑包含从未在板上的 sid', tomb.has('sid-never-on-board'))
}

// ═══════════════════════════════════════════════════════════════
// 属性 5：startedAt=0 不覆盖真实时间戳
// 不变量：引擎返回 startedAt=0 时保留客户端写入的真实时间
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 5：startedAt=0 不覆盖 ===')
{
  const storage = makeStorage()
  const core = createSolveBoardCore(storage)
  const realTs = 1790000000000
  core.upsertSolveEntry('sid', { mode: 'quick', name: 'Test', status: 'starting', startedAt: realTs })
  // apply 快照 startedAt=0
  core.applySolveBoardSnapshot({
    'sid': { mode: 'quick', running: true, label: 'Test', startedAt: 0 },
  })
  const board = core.readSolveBoard()
  ok('startedAt 不被 0 覆盖', board['sid'].startedAt === realTs, `actual=${board['sid'] && board['sid'].startedAt}`)
}

// ═══════════════════════════════════════════════════════════════
// 属性 6：apply 幂等（相同快照重复到达不重复写）
// 不变量：重复 apply 相同快照不产生副作用
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 6：apply 幂等 ===')
{
  const storage = makeStorage()
  const core = createSolveBoardCore(storage)
  const snap = { 'sid': { mode: 'quick', running: true, label: 'Test', startedAt: 12345 } }
  core.applySolveBoardSnapshot(snap)
  const board1 = JSON.stringify(core.readSolveBoard())
  core.applySolveBoardSnapshot(snap)
  const board2 = JSON.stringify(core.readSolveBoard())
  ok('重复 apply 结果相同', board1 === board2)
}

// ═══════════════════════════════════════════════════════════════
// 属性 7：墓碑阻止 apply 重建（防轮询复活）
// 不变量：removeSolveEntry 后 apply 不重建
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 7：墓碑阻止 apply 重建 ===')
{
  const storage = makeStorage()
  const core = createSolveBoardCore(storage)
  core.upsertSolveEntry('sid', { mode: 'quick', name: 'Test', status: 'running' })
  core.removeSolveEntry('sid')
  // apply 多次——墓碑阻止重建
  for (let i = 0; i < 5; i++) {
    core.applySolveBoardSnapshot({ 'sid': { mode: 'quick', running: true, label: 'Test', startedAt: 12345 } })
  }
  ok('5 次 apply 后条目仍不在板上', !('sid' in core.readSolveBoard()))
}

// ═══════════════════════════════════════════════════════════════
// 属性 8：upsertSolveEntry 合并写入不覆盖既有字段
// 不变量：patch 只更新指定字段，保留其他字段
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 8：upsert 合并保留字段 ===')
{
  const storage = makeStorage()
  const core = createSolveBoardCore(storage)
  core.upsertSolveEntry('sid', { mode: 'quick', name: 'Test', status: 'running', url: 'http://x' })
  core.upsertSolveEntry('sid', { status: 'failed' })
  const board = core.readSolveBoard()
  ok('name 保留', board['sid'].name === 'Test')
  ok('url 保留', board['sid'].url === 'http://x')
  ok('status 更新', board['sid'].status === 'failed')
}

// ═══════════════════════════════════════════════════════════════
// 属性 9：flag 去重（相同 flag 不重复添加）
// 不变量：apply 快照中重复 flag 只保留一条
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 9：flag 去重 ===')
{
  const storage = makeStorage()
  const core = createSolveBoardCore(storage)
  core.applySolveBoardSnapshot({
    'sid': { mode: 'quick', running: true, label: 'Test', startedAt: 1,
             flags: ['flag{a}', 'flag{a}', 'flag{b}'], flagsCount: [1, 1, 1] },
  })
  const board = core.readSolveBoard()
  const flagCount = board['sid'].flags.length
  ok('3 个 flag 去重后 2 条', flagCount === 2, `actual=${flagCount}`)
  ok('flag{a] 保留', board['sid'].flags.some(f => f.f === 'flag{a}'))
  ok('flag{b] 保留', board['sid'].flags.some(f => f.f === 'flag{b}'))
}

// ═══════════════════════════════════════════════════════════════
// 属性 10：apply 清死会话（live=false 不删——已删自动清理逻辑）
// 不变量：live=false 的条目保留（用户手动删才删）
// ═══════════════════════════════════════════════════════════════
console.log('\n=== 属性 10：live=false 不自动删 ===')
{
  const storage = makeStorage()
  const core = createSolveBoardCore(storage)
  core.upsertSolveEntry('sid', { mode: 'quick', name: 'Test', status: 'running' })
  // apply 快照 live=false（会话已关闭）——不应自动删
  core.applySolveBoardSnapshot({
    'sid': { mode: 'quick', running: false, label: 'Test', startedAt: 12345, live: false },
  })
  ok('live=false 的条目保留', 'sid' in core.readSolveBoard(), '条目被自动删了')
}

// ═══════════════════════════════════════════════════════════════
// 汇总
// ═══════════════════════════════════════════════════════════════
console.log(`\n${'='.repeat(50)}`)
console.log(`属性测试结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
