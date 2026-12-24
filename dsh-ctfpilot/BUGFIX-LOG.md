# CTFPilot Bug Fix Log — 2026-12-23

## 1. CTF2 Submit Verdict: ALREADY_SOLVED Misjudged as Wrong

**Root cause**: Platform returns HTTP 400 + `ALREADY_SOLVED` for already-solved challenges.
Plugin treated it as `ok: false, correct: false` — agent saw "未通过" and retried same flag with different format, looping forever.

**Fix**: Three-state verdict in `ctf2PracticeSubmit` / `ctf2CompetitionSubmit`:
- `correct: true` = flag correct (success or ALREADY_SOLVED)
- `correct: false` = platform explicitly says flag wrong (future)
- `correct: null` = platform/network error (5xx, 429, timeout) — retry, don't abandon

**Files**: `lib/index.js` (ctf2PracticeSubmit, ctf2CompetitionSubmit, render, execute)

---

## 2. Agent Looping "We Have Flag!" After Wrong Submission

**Root cause**: After "未通过" message, agent kept resubmitting same flag with different formats
(flag{...} → KEY{...} → flag{KEY{...}}). The retry message said "don't abandon this flag",
agent interpreted as "keep trying same flag".

**Fix**: Submit history counter — same flag submitted 2 times blocks 3rd, forces agent
to change approach. Message changed to "STOP resubmitting same flag with different format".

**Files**: `lib/index.js` (armSolveRun + submitHistory, propose_submit execute)

---

## 3. Auto-Mode Session Startup Failure (DSH 4.0)

**Root cause**: DSH 4.0 removed `@deepseek-ai/dsh-workflow-ptc` and `@deepseek-ai/dsh-tool-workflow`.
cordis.patch.yml `ctf-deep` preset still referenced them → `switchSolvePresetEx` returned
`invalid` → auto-mode startup failed.

**Fix**: Removed `workflow-ptc` and `tool-workflow` from `preset-ctf-deep` plugins list.

**Files**: `cordis.patch.yml`

---

## 4. Auto-Mode Missing Preset Selector

**Root cause**: Auto-mode dialog only had source selector (practice/competition),
no preset selector (quick/deep). Always defaulted to `deep`.

**Fix**: Added preset selector buttons (快解/深度解析) in auto-mode modal.
Threaded `mode` through: `startAutoMode(source, mode)` → `startCtf2({mode})` →
command `--mode` → `switchSolvePresetEx(PRESETS_BY_MODE[mode])`.

**Files**: `client.js` (ctf2AutoModeSel state, modal UI, startAutoMode, startCtf2, autoNext)

---

## 5. "已解出" Button Permanently Disabled After Failure

**Root cause**: `actSolved()` marked `status: 'solved'` BEFORE calling `recordConfirmedWin`.
If ledger write failed, card showed "已解出" but button was permanently disabled
(`disabled: busy || entry.status === 'solved'`), user couldn't retry.

**Fix**: Moved `status: 'solved'` to AFTER `recordConfirmedWin` succeeds.
On failure, card stays `unsolved`, button stays enabled for retry.

**Files**: `client.js` (actSolved)

---

## 6. solveRun Not Disarmed After record-win → Preset Locked

**Root cause**: `ctf-record-win` didn't call `disarmSolveRun`. After "已解出",
solve run stayed active → preset locked → next auto-mode `switchSolvePresetEx` failed.

**Fix**: Added `disarmSolveRun(agent)` in `ctf-record-win` success/queue/error paths.
Also added `disarmSolveRun` before `switchSolvePresetEx` in `ctf2-solve-start` as safety net.

**Files**: `lib/index.js` (ctf-record-win handler, ctf2-solve-start handler)

---

## 7. submit render: Chinese Explanatory → English Terse + Raw Body Passthrough

**Root cause**: Original render used Chinese explanatory text that digested platform errors.
Agent couldn't understand the actual platform response. User requested: terse English,
raw platform body passthrough, agent self-understands errors.

**Fix**: render + execute messages changed to terse English with raw `body` field
from platform response embedded in template string.

**Files**: `lib/index.js` (render, execute message)
