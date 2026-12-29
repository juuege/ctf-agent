/**
 * solveboard_core.js —「正在解题」板核心逻辑（纯函数，可测试）。
 * 从 client.js 提取，client.js 后续可 require 此模块（当前仍内联，模块供测试用）。
 * storage 注入：浏览器传 localStorage，Node 测试传 mock。
 */
'use strict'

function createSolveBoardCore(storage) {
  const SOLVEBOARD_KEY = 'ctfpilot.solveboard.v1'
  const TOMBSTONE_KEY = 'ctfpilot.tombstones.v1'
  const listeners = []

  function readTombstones() {
    try { return new Set(JSON.parse(storage.getItem(TOMBSTONE_KEY) || '[]')) }
    catch { return new Set() }
  }
  function writeTombstones(tomb) {
    try { storage.setItem(TOMBSTONE_KEY, JSON.stringify([...tomb])) } catch { /* */ }
  }
  function readSolveBoard() {
    try {
      const raw = JSON.parse(storage.getItem(SOLVEBOARD_KEY) || '{}')
      const sessions = raw && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
      return sessions
    } catch (_e) { return {} }
  }
  function writeSolveBoard(sessions) {
    try { storage.setItem(SOLVEBOARD_KEY, JSON.stringify({ version: 1, sessions })) }
    catch (_e) { /* */ }
  }
  function notifySolveBoardChanged() { for (const fn of [...listeners]) fn() }
  function subscribeSolveBoard(fn) {
    listeners.push(fn)
    return () => { listeners.splice(listeners.indexOf(fn), 1) }
  }

  function defaultSolveEntry(mode) {
    return {
      mode: mode === 'deep' ? 'deep' : 'quick',
      name: '', url: '', cat: '', target: '', attaches: [], body: '', confirmedFlag: '',
      runId: '', route: '', phase: '', callCount: null, lastProgressSeq: null,
      stopReason: '', checkpointStatus: '', candidateRule: null, candidateRuleError: '',
      startedAt: 0, running: true, flags: [], status: 'running',
      ledgerStatus: 'unrecorded', learningStage: 'not-started', learningActive: false, learningError: '', writeupInjected: false,
    }
  }

  function upsertSolveEntry(sid, patch) {
    if (!sid) return null
    const tomb = readTombstones()
    if (tomb.has(sid)) {
      if (!(patch && patch.status === 'starting')) return null
      tomb.delete(sid); writeTombstones(tomb)
    }
    const all = readSolveBoard()
    const base = Object.assign(
      {},
      defaultSolveEntry((patch && patch.mode) || (all[sid] && all[sid].mode) || 'quick'),
      all[sid] || {},
      patch || {},
    )
    if (!Array.isArray(base.flags)) base.flags = []
    all[sid] = base
    writeSolveBoard(all)
    notifySolveBoardChanged()
    return base
  }

  function applySolveBoardSnapshot(snapSessions) {
    if (!snapSessions || typeof snapSessions !== 'object') return
    const all = readSolveBoard()
    let touched = false
    for (const sid of Object.keys(snapSessions)) {
      const ss = snapSessions[sid]
      if (!ss || typeof ss !== 'object') continue
      if (readTombstones().has(sid)) continue
      let cur = all[sid]
      if (!cur) {
        if (!ss.mode) continue
        cur = defaultSolveEntry('quick'); cur.startedAt = Date.now(); touched = true
      }
      all[sid] = cur
      if (typeof ss.running === 'boolean' && !!cur.running !== ss.running) {
        cur.running = ss.running; touched = true
      }
      for (const key of ['runId', 'route', 'phase', 'stopReason', 'checkpointStatus', 'candidateRuleError']) {
        if (typeof ss[key] !== 'string') continue
        const value = ss[key].slice(0, 500)
        if (cur[key] !== value) { cur[key] = value; touched = true }
      }
      if (typeof ss.label === 'string' && ss.label && cur.name !== ss.label.slice(0, 120)) {
        cur.name = ss.label.slice(0, 120); touched = true
      }
      for (const key of ['callCount', 'lastProgressSeq', 'startedAt']) {
        if (!Number.isSafeInteger(ss[key]) || ss[key] < 0) continue
        if (key === 'startedAt' && ss[key] === 0) continue
        if (cur[key] !== ss[key]) { cur[key] = ss[key]; touched = true }
      }
      if (Object.prototype.hasOwnProperty.call(ss, 'candidateRule')) {
        const nextRule = ss.candidateRule && typeof ss.candidateRule === 'object' ? ss.candidateRule : null
        if (JSON.stringify(cur.candidateRule || null) !== JSON.stringify(nextRule)) {
          cur.candidateRule = nextRule; touched = true
        }
      }
      if (Array.isArray(ss.flags) && ss.flags.length > 0) {
        const flags = Array.isArray(cur.flags) ? cur.flags : (cur.flags = [])
        ss.flags.forEach((raw, index) => {
          const f = String(raw || '').trim()
          if (!f) return
          const remoteCount = Array.isArray(ss.flagsCount) ? Number(ss.flagsCount[index]) : 0
          const n = Number.isFinite(remoteCount) && remoteCount > 0 ? Math.min(99, remoteCount) : 1
          const i = flags.findIndex((x) => x && x.f === f)
          if (i < 0) { flags.push({ f, n }); touched = true }
          else if ((flags[i].n || 1) !== n) { flags[i].n = n; touched = true }
        })
      }
    }
    if (!touched) return
    writeSolveBoard(all)
    notifySolveBoardChanged()
  }

  function removeSolveEntry(sid) {
    if (!sid) return false
    const all = readSolveBoard()
    if (Object.prototype.hasOwnProperty.call(all, sid)) {
      delete all[sid]
      writeSolveBoard(all)
    }
    const tomb = readTombstones()
    tomb.add(sid)
    writeTombstones(tomb)
    notifySolveBoardChanged()
    return true
  }

  return {
    readSolveBoard, writeSolveBoard, upsertSolveEntry, applySolveBoardSnapshot,
    removeSolveEntry, defaultSolveEntry, readTombstones, writeTombstones,
    subscribeSolveBoard, SOLVEBOARD_KEY, TOMBSTONE_KEY,
  }
}

module.exports = { createSolveBoardCore }
