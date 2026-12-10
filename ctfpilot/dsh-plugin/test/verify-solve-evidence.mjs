// Host solve 物理证据契约：stdout 只是时间线，solved/flag 必须来自
// 与本次 run_id、题目目录及进程退出码绑定的独立 JSON sidecar。
// 使用临时 Python 假引擎，可在数秒内复现伪造/陈旧/并发场景。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as plugin from '../lib/index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const tmp = path.join(here, '.temp-solve-evidence')
rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })
const engineDir = path.join(tmp, 'engine')
mkdirSync(engineDir, { recursive: true })

const pyCandidates = [
  process.env.CTFPILOT_PYTHON,
  path.join(os.homedir(), '.local', 'share', 'TeleAgent', 'runtimes', 'python', 'python.exe'),
  'python',
].filter(Boolean)
const python = pyCandidates.find(p => p === 'python' || existsSync(p)) || 'python'

writeFileSync(path.join(engineDir, 'ctfpilot.py'), String.raw`
import argparse
import json
import os
import sys
import time

if len(sys.argv) > 1 and sys.argv[1] == "redrill":
    print(json.dumps({"status": "idle"}))
    raise SystemExit(0)

p = argparse.ArgumentParser()
p.add_argument("cmd")
p.add_argument("dir")
p.add_argument("--mode", default="auto")
p.add_argument("--write-trace", action="store_true")
p.add_argument("--flag-regex")
p.add_argument("--json", action="store_true")
p.add_argument("--run-id", default="")
a = p.parse_args()
scenario = os.path.basename(a.dir)
run_id = a.run_id
result_path = os.path.join(a.dir,
    "_ctfpilot_result.%s.json" % run_id if run_id else "_ctfpilot_result.json")
flag = "flag{physical_evidence}"
payload = {
    "schema_version": 1,
    "run_id": run_id,
    "challenge_dir": os.path.abspath(a.dir),
    "name": scenario,
    "category": "misc",
    "solved": True,
    "flag": flag,
    "time_seconds": 0.125,
    "attempts": 3,
    "mode": a.mode,
    "provenance": {"status": "derived"},
}

def write_payload(value):
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(value, f)

def stdout(solved=True):
    print("[triage] category=misc confidence=1.0")
    print("[result] %s in 99.0s" % ("SOLVED" if solved else "NOT SOLVED"))
    if solved:
        print("[result] FLAG: flag{stdout_forged}")
    print("[meta] " + json.dumps({"category": "misc", "confidence": 1,
        "evidence": [], "steps": [{"phase": "fast", "name": "stub",
        "detail": "physical test", "success": solved, "flag": flag if solved else ""}]}))

if scenario == "bad-exit":
    print("[error] synthetic bad arguments")
    raise SystemExit(2)
if scenario == "no-sidecar":
    stdout(True)
    raise SystemExit(0)
if scenario == "invalid-json":
    with open(result_path, "w", encoding="utf-8") as f:
        f.write("{not-json")
    stdout(True)
    raise SystemExit(0)
if scenario == "stale-run":
    payload["run_id"] = "stale-run-id"
elif scenario == "wrong-dir":
    payload["challenge_dir"] = os.path.abspath(os.path.join(a.dir, "..", "elsewhere"))
elif scenario == "rc1-solved-evidence":
    write_payload(payload)
    stdout(True)
    raise SystemExit(1)
elif scenario == "rc0-unsolved-evidence":
    payload.update(solved=False, flag="", provenance={"status": "none"})
    write_payload(payload)
    stdout(False)
    raise SystemExit(0)
elif scenario == "non-derived":
    payload["provenance"] = {"status": "raw-echo"}
elif scenario == "valid-unsolved":
    payload.update(solved=False, flag="", time_seconds=0.25, attempts=2,
                   provenance={"status": "none"})
    write_payload(payload)
    # Deliberately forge contradictory stdout: the physical sidecar + rc=1 win.
    stdout(True)
    raise SystemExit(1)

write_payload(payload)
# Same-directory calls overlap in the concurrency case. Unique run paths must
# keep both results readable; legacy fixed-path implementations cannot do so.
time.sleep(0.15)
stdout(payload["solved"])
raise SystemExit(0 if payload["solved"] else 1)
`, 'utf8')

const defs = []
await plugin.apply({ tools: { register(d) { defs.push(d) } } }, { engineDir, python })
const def = defs.find(d => d.name === 'ctfpilot')
let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok   ${name}`) }
  else { failed++; console.error(`  FAIL ${name}${detail ? ` :: ${String(detail).slice(0, 500)}` : ''}`) }
}
async function run(scenario) {
  const dir = path.join(tmp, scenario)
  mkdirSync(dir, { recursive: true })
  try {
    const value = await def.execute(
      { command: 'solve', challenge: dir, mode: 'fast' },
      { signal: AbortSignal.timeout(10_000) })
    return { value, dir, error: null }
  } catch (error) {
    return { value: null, dir, error }
  }
}
function errText(r) { return String((r.error && r.error.message) || r.error || '') }

try {
  const solved = await run('valid-solved')
  check('有效 solved：采用 sidecar flag，不信任 stdout 伪造值',
    !solved.error && solved.value.solved === true &&
      solved.value.flag === 'flag{physical_evidence}' && solved.value.elapsed === '0.125',
    errText(solved) || JSON.stringify(solved.value))
  check('有效 solved：返回本次 run_id、独立 evidence_path 与 attempts',
    !solved.error && /^[0-9a-f-]{36}$/i.test(String(solved.value.run_id || '')) &&
      String(solved.value.evidence_path || '').includes(solved.value.run_id) &&
      existsSync(solved.value.evidence_path) && solved.value.attempts === 3 &&
      solved.value.exit_code === 0 && solved.value.challenge_dir === path.resolve(solved.dir),
    errText(solved) || JSON.stringify(solved.value))

  const unsolved = await run('valid-unsolved')
  check('有效 unsolved：rc=1 + solved=false 可返回，伪造 SOLVED stdout 不得翻案',
    !unsolved.error && unsolved.value.solved === false && unsolved.value.flag === '' &&
      unsolved.value.elapsed === '0.25' && unsolved.value.attempts === 2 &&
      unsolved.value.exit_code === 1 && Boolean(unsolved.value.run_id),
    errText(unsolved) || JSON.stringify(unsolved.value))

  const missingDir = path.join(tmp, 'no-sidecar')
  mkdirSync(missingDir, { recursive: true })
  // 旧固定路径即使预先放了“已解决”文件，也不能替代本次 run 的证据。
  writeFileSync(path.join(missingDir, '_ctfpilot_result.json'), JSON.stringify({ solved: true, flag: 'flag{stale}' }), 'utf8')
  const missing = await run('no-sidecar')
  check('缺失 sidecar：stdout SOLVED 与陈旧固定文件均 fail closed',
    Boolean(missing.error) && /solve evidence/i.test(errText(missing)) && /missing|not found/i.test(errText(missing)),
    errText(missing) || JSON.stringify(missing.value))

  for (const [scenario, pattern] of [
    ['stale-run', /run_id mismatch/i],
    ['wrong-dir', /challenge_dir mismatch/i],
    ['invalid-json', /invalid JSON/i],
    ['non-derived', /provenance.*derived/i],
  ]) {
    const r = await run(scenario)
    check(`${scenario}：证据校验失败必须显式拒绝`, Boolean(r.error) && pattern.test(errText(r)),
      errText(r) || JSON.stringify(r.value))
  }

  for (const scenario of ['rc1-solved-evidence', 'rc0-unsolved-evidence']) {
    const r = await run(scenario)
    check(`${scenario}：退出码与 sidecar 矛盾必须拒绝`, Boolean(r.error) && /exit code/i.test(errText(r)),
      errText(r) || JSON.stringify(r.value))
  }

  const bad = await run('bad-exit')
  check('rc=2：保留原始引擎错误，不伪装成领域 unsolved',
    Boolean(bad.error) && /engine exited 2/i.test(errText(bad)) && /synthetic bad arguments/i.test(errText(bad)),
    errText(bad) || JSON.stringify(bad.value))

  const concurrent = await Promise.all([run('valid-solved'), run('valid-solved')])
  check('同题并发：两次运行均有独立 run_id/evidence，互不覆盖',
    concurrent.every(r => !r.error && r.value.solved === true) &&
      concurrent[0].value.run_id !== concurrent[1].value.run_id &&
      concurrent[0].value.evidence_path !== concurrent[1].value.evidence_path &&
      concurrent.every(r => existsSync(r.value.evidence_path)),
    concurrent.map(r => errText(r) || JSON.stringify(r.value)).join('\n'))

  // 确认 sidecar 内容本身可独立回读，而不是 Host 只把 stdout 换个字段。
  if (!solved.error && solved.value.evidence_path && existsSync(solved.value.evidence_path)) {
    const disk = JSON.parse(readFileSync(solved.value.evidence_path, 'utf8'))
    check('证据落盘可回读：run_id/challenge_dir/solved/provenance 与工具值一致',
      disk.run_id === solved.value.run_id && disk.challenge_dir === solved.value.challenge_dir &&
        disk.solved === true && disk.provenance.status === 'derived', JSON.stringify(disk))
  } else {
    check('证据落盘可回读：run_id/challenge_dir/solved/provenance 与工具值一致', false, 'no evidence path')
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\nsolve evidence：${passed} 通过，${failed} 失败`)
process.exit(failed ? 1 : 0)
