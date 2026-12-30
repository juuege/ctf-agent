"""CTFPilot CLI."""
import argparse
import json
import os
import random
import re
import shutil
import sys
import time

import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from core.config import load_config, compiled_flag_patterns, path_under_project, PROJECT_ROOT
from core.flagcheck import FlagChecker
from core.router import route
from core.sandbox import Sandbox
from core.llm import LLMRouter
from memory.trajstore import TrajStore
from learn import writeup_learner

import metrics as M
import rsi as R
import arena as A
import research as RS
import ablation as AB
import refinery as REF


def log(msg):
    print(msg, flush=True)


def _open_ledger_knowledge(db_path):
    """Explicit split-store reader: (ledger_conn, knowledge_conn).

    Replaces the legacy ATTACH/view shim — callers pick their store instead of
    a hidden cross-database view.
    """
    import sqlite3
    kp = os.path.join(os.path.dirname(os.path.abspath(db_path)), "knowledge.db")
    ledger = sqlite3.connect(db_path)
    knowledge = sqlite3.connect(kp)
    knowledge.executescript("""
CREATE TABLE IF NOT EXISTS lessons (
    id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id INTEGER DEFAULT 0, ts REAL,
    category TEXT, technique TEXT, when_to_use TEXT, snippet TEXT DEFAULT '',
    tags TEXT DEFAULT '', hit_count INTEGER DEFAULT 0,
    success_count INTEGER DEFAULT 0, last_used REAL DEFAULT 0
);
""")
    ledger.executescript("""
CREATE TABLE IF NOT EXISTS challenges (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, category TEXT, dir_path TEXT,
    created_at REAL, solved INTEGER DEFAULT 0, mode TEXT, summary TEXT
);
CREATE TABLE IF NOT EXISTS attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id INTEGER, ts REAL,
    phase TEXT, detector TEXT, detail TEXT, success INTEGER, flag TEXT,
    error_class TEXT, evidence TEXT, cost_tokens INTEGER DEFAULT 0,
    trial_tag TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS answers (
    challenge_id INTEGER PRIMARY KEY, flag TEXT NOT NULL,
    verified_at REAL, source TEXT DEFAULT ''
);
""")
    return ledger, knowledge


def get_stores(cfg):
    # CTFPILOT_DB env override: selftest runs on an isolated DB so smoke runs
    # never pollute production memory (lessons/stats/recall).
    db = os.environ.get("CTFPILOT_DB") or path_under_project(cfg["memory"]["db_path"])
    return TrajStore(db)


# [evolve-15 + evolve-32] fixture directories: a challenge whose dir lives under one of these markers is a synthesized holdout/A-B/selftest/replay item, never a production benchmark row.
_SYNTHETIC_DIR_MARKERS = (os.path.join("arena", "tasks") + os.sep,
                          os.path.join("tests", "challs") + os.sep,
                          ".temp" + os.sep)


def _synthetic_db_guard(cfg, chall_dir):
    """[evolve-15 + evolve-32] Synthetic-source DB guard: solving a challenge that lives under arena/tasks (holdout/A-B fixtures), tests/challs (selftest smoke fixtures) or a .temp scratch root (engine-internal ..."""
    if os.environ.get("CTFPILOT_DB"):
        return
    d = os.path.normcase(os.path.abspath(chall_dir))
    if not any(os.path.normcase(m) in d for m in _SYNTHETIC_DIR_MARKERS):
        return
    iso = path_under_project(cfg["memory"]["db_path"]) + ".holdout"
    os.environ["CTFPILOT_DB"] = iso
    log("[store] synthetic-source guard: %s -> isolated store (production "
        "untouched) [evolve-15/32]" % iso)


def _derived_ok(cfg, chall_dir, flag):
    """Provenance gate: a flag that appears verbatim in the original files is
    a raw echo, not a derived solve. Returns (ok, rel_path_or_None)."""
    if not flag:
        return True, None
    if not bool(cfg.get("flagcheck", {}).get("require_derived", True)):
        return True, None
    from core.flagcheck import flag_in_raw
    hit, src = flag_in_raw(chall_dir, flag)
    return (not hit), src


def _replay_guard_suppress(store, cid, name, chall_dir, flag, log, provenance):
    """[evolve-20261117-43 / rsi-114] production replay guard (rsi-111 lesson, live row 964)."""
    try:
        prior = store.find_replay_prior(name, chall_dir, flag, cid)
    except Exception:
        return False
    if prior is None:
        return False
    try:
        store.log_attempt(cid, "verify", "replay-guard",
                          "same-(name,dir,flag) replay of row id=%s; "
                          "duplicate credit suppressed" % prior,
                          False, flag,
                          error_class="semantic:replay-duplicate")
        store.finish_challenge(cid, False, "")
    except Exception:
        return False
    if provenance is not None:
        provenance["status"] = "replay-suppressed"
        provenance["replay_prior"] = prior
    log("[db] replay-guard: SOLVE replays already-credited row id=%s "
        "(same name+dir+flag); this row's credit suppressed (honest "
        "duplicate, not double-counted)" % prior)
    return True


def do_solve(args, cfg):
    chall_dir = os.path.abspath(args.dir)
    run_id = str(getattr(args, "run_id", "") or "")
    if run_id and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", run_id):
        log("[error] invalid --run-id: use 1-128 ASCII letters, digits, '_' or '-'")
        return 2
    if not os.path.isdir(chall_dir):
        log("[error] not a directory: %s" % chall_dir)
        return 2
    checker = FlagChecker(compiled_flag_patterns(cfg), extra_regex=args.flag_regex)
    sandbox = Sandbox(cfg, chall_dir)
    llm = LLMRouter(cfg, log=log)
    _synthetic_db_guard(cfg, chall_dir)  # [evolve-15]
    store = get_stores(cfg)

    t0 = time.time()
    log("[triage] scanning %s" % chall_dir)
    routing = route(chall_dir)
    log("[triage] category=%s confidence=%.2f" % (routing["category"], routing["confidence"]))
    for ev in routing["evidence"][:6]:
        log("   " + ev)

    name = args.name or os.path.basename(chall_dir.rstrip("\\/"))
    try:
        _prior = store.prior_attempt(name)
    except Exception:
        _prior = None
    if _prior:
        log("[solve] note: this challenge was processed before "
            "(id=%s mode=%s solved=%s) -- continuing; if this replays a known "
            "challenge, bench-pull dedup should have caught it upstream"
            % (_prior["id"], _prior["mode"], _prior["solved"]))
    cid = store.new_challenge(name, routing["category"], chall_dir,
                              args.mode, routing["summary"][:500])

    flag = None
    attempts = []
    provenance = {"require_derived": bool(cfg.get("flagcheck", {}).get("require_derived", True)),
                  "status": "none", "raw_file": None}

    from fastpath.detectors import Attempt, run_fast_path

    def _reject_raw_echo(f):
        ok, src = _derived_ok(cfg, chall_dir, f)
        if ok:
            return False
        log("[flagcheck] raw-echo: flag appears verbatim in original file %s;"
            " not counting as a derived solve" % src)
        # DB retraction: previously only the in-memory attempt list was fixed; the stored row kept success=1, so the failure profile credited a cheat echo.
        retracted = store.retract_attempts_by_flag(cid, f)
        if retracted:
            log("[flagcheck] retracted %d crediting attempt(s) in db" % retracted)
        store.log_attempt(cid, "verify", "provenance", "raw-echo in %s" % src,
                          False, f, error_class="semantic:raw-echo")
        attempts.append(Attempt("provenance", "raw-echo in %s" % src, False))
        provenance.update(status="raw-echo", raw_file=src, retracted=retracted)
        # retract the echoing attempt so the auto-lesson/trace do not credit it
        for a in attempts:
            if a.flag == f:
                a.success = False
                a.flag = None
        return True

    if args.mode in ("fast", "auto"):
        log("[fast] running offline detectors...")
        flag = run_fast_path(chall_dir, routing["files"], checker, attempts)
        for a in attempts:
            store.log_attempt(cid, "fast", a.detector, a.detail, a.success, a.flag)
        if flag and _reject_raw_echo(flag):
            flag = None

    if flag is None and args.mode in ("deep", "auto"):
        log("[deep] entering hypothesis loop...")
        from deep.loop import run_deep_loop
        # fast_done: mode=auto already ran the identical fastpath chain on the same chall_dir/files above; the deep Strategy-0 quick pass then skips its rerun (duplicate work + duplicate db rows).
        flag, deep_attempts = run_deep_loop(name, chall_dir, routing,
                                            routing["files"], checker,
                                            sandbox, llm, store, cid, cfg, log,
                                            brain=args.brain,
                                            benchmark=bool(getattr(args, "benchmark", False)),
                                            fast_done=(args.mode == "auto"),
                                            reject_flag=_reject_raw_echo)
        attempts.extend(deep_attempts)
        if flag and _reject_raw_echo(flag):
            flag = None

    dt = time.time() - t0
    if flag:
        provenance["status"] = "derived"
        # [evolve-20261117-43 / rsi-114] production replay guard: a same-(name,dir,flag) re-solve of an already-credited row is a duplicate credit (rsi-111 lesson, live row 964) -- suppress it in place instead of letting a ...
        if (not getattr(args, "allow_replay", False)
                and _replay_guard_suppress(store, cid, name, chall_dir,
                                           flag, log, provenance)):
            # A replay is not a fresh outcome.
            flag = None
            log("[result] REPLAY SUPPRESSED in %.1fs (%d attempts; "
                "duplicate credit not recorded)" % (dt, len(attempts)))
        else:
            log("[result] SOLVED in %.1fs" % dt)
            log("[result] FLAG: %s" % flag)
            store.finish_challenge(cid, True, flag)
            # auto-lesson: what worked here (kept for counting via fixations;
            # excluded from recall because snippet stays empty)
            winner = next((a for a in attempts if a.success and a.flag), None)
            if winner:
                store.add_lesson(cid, routing["category"], winner.detector,
                                 "worked on '%s' (%s)" % (name, winner.detail[:120]),
                                 "", authority="solve")
                store.bump_success(routing["category"], winner.detector)
        # --allow-replay is the explicit informed exit: self-certified replays (selftest fixtures, deliberate reproduction runs) skip the guard and keep the exact incumbent write behavior.
    else:
        log("[result] NOT SOLVED in %.1fs (%d attempts)" % (dt, len(attempts)))
        store.finish_challenge(cid, False, "")
    # trace on BOTH success and failure: failed traces are the raw material
    # for retrospection (失败路径/踩坑归因), previously they were never written.
    if args.write_trace:
        trace_path = os.path.join(chall_dir, "_ctfpilot_trace.json")
        _dump_trace(trace_path, name, routing, attempts, flag, provenance)
    # Tag every attempt with its pipeline phase so downstream tooling
    # (DSH bridge, dashboard, replay) can render a per-step timeline.
    for a in attempts:
        if not getattr(a, "phase", ""):
            a.phase = "fast" if args.mode in ("fast", "auto") else ""
    # Machine-readable summary (bridge tools parse THIS, not the prose log).
    meta = {
        "category": routing["category"],
        "confidence": round(routing["confidence"], 2),
        "evidence": [str(x) for x in routing["evidence"][:8]],
        "steps": [
            {"phase": getattr(a, "phase", ""),
             "name": a.detector,
             "detail": (a.detail or "")[:240],
             "success": bool(a.success),
             "flag": a.flag or ""}
            for a in attempts
        ],
    }
    log("[meta] %s" % json.dumps(meta, ensure_ascii=False))
    rc = 0 if flag else 1
    # Benchmark/unattended output.
    if getattr(args, "benchmark", False):
        log("[benchmark] name=%s solved=%s flag=%s time=%.2f attempts=%d" %
            (name, "true" if flag else "false", flag if flag else "-", dt,
             len(attempts)))
    if getattr(args, "json", False):
        # Host passes a fresh run_id per invocation.
        result_name = ("_ctfpilot_result.%s.json" % run_id) if run_id \
            else "_ctfpilot_result.json"
        result_path = os.path.join(chall_dir, result_name)
        payload = {
            "schema_version": 1,
            "run_id": run_id,
            "challenge_dir": chall_dir,
            "name": name,
            "category": routing["category"],
            "solved": bool(flag),
            "flag": flag or "",
            "time_seconds": round(dt, 3),
            "attempts": len(attempts),
            "mode": args.mode,
            "provenance": provenance,
        }
        # Atomic publication: the Host reads only after process exit, but a
        # crashed writer must never leave a partial JSON that looks usable.
        result_tmp = result_path + ".tmp"
        with open(result_tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(result_tmp, result_path)
        log("[json] %s" % result_path)
    return rc


def _dump_trace(path, name, routing, attempts, flag, provenance=None):
    trace = {
        "challenge": name,
        "category": routing["category"],
        "flag": flag,
        "provenance": provenance or {},
        "attempts": [vars(a) for a in attempts],
    }
    with open(path, "w", encoding="utf-8") as f:
        json.dump(trace, f, ensure_ascii=False, indent=2)
    log("[trace] wrote %s" % path)


def _pull_exclusion(ledger):
    """evolve-20261116-20 (dup 7th hole): the candidate-picker exclusion set carries REAL pulls only."""
    return set(ledger.get("keys") or [])


def _merge_skips(persisted, in_call):
    """Append this call's skips to the persisted audit-only list
    (sorted union, capped at 500, never fed back into the picker)."""
    return sorted((set(persisted or []) | set(in_call)))[-500:]


def _pull_log(dest, msg):
    """rsi-123: append one timestamped line to dest/_bench_pull.log."""
    try:
        import datetime as _dt
        with open(os.path.join(dest, "_bench_pull.log"), "a",
                  encoding="utf-8") as f:
            f.write("%s %s\n" % (_dt.datetime.now().strftime(
                "%Y-%m-%d %H:%M:%S"), msg))
    except OSError:
        pass


def do_bench_pull(args, cfg):
    """Benchmark source pull: randomly pick a challenge that is not yet under dest, materialize it, and keep a cumulative ledger."""
    dest = os.path.abspath(args.dest)
    os.makedirs(dest, exist_ok=True)
    ledger_path = os.path.join(dest, "_bench_ledger.json")
    ledger = {"pulled": 0, "remaining": -1, "history": [], "tag": "", "keys": []}
    try:
        with open(ledger_path, "r", encoding="utf-8") as f:
            saved = json.load(f)
        if isinstance(saved, dict):
            ledger.update(saved)
    except (OSError, ValueError):
        pass
    source = args.source or ("local:" + args.pool if args.pool else "")
    if not source:
        log("[error] need --source <local:dir|gh-org:<org>|gh:<owner>/<repo>> "
            "or legacy --pool <dir>")
        return 2
    if source.startswith("gh:") or source.startswith("gh-org:"):
        from core.ghsource import gh_pull, SourceError, _sanitized
        from core import dedup as _dedup
        _pull_log(dest, "start source=%s pulled=%d keys=%d"
                  % (source, ledger.get("pulled", 0),
                     len(ledger.get("keys") or [])))
        _index, _ipath = _dedup.load_index()
        used = _pull_exclusion(ledger)
        # evolve-20261116-20: skips live in-call only -- the picker exclusion (used) must never absorb the persisted skip history, or a misfire locks its candidate forever against the audit-only contract (pre-fix live probe: 3 ...
        skipped = set()

        def _precheck(pkey, ptitle, pentries):
            """Pre-download duplicate guard (evolve-20261116-16): the same two checks the post-download guards run, decided from the API listing alone -- name layer on key+title, then the git-blob layer on (name, sha, size) pairs."""
            _d, _w = _dedup.is_dup(
                _index, "%s %s" % (pkey, _sanitized(ptitle)),
                whole_repo=pkey.endswith("::."))
            if not _d:
                _d, _w = _dedup.is_dup_blobs(
                    _index, ((e.get("name", ""), e.get("sha", ""),
                              e.get("size", 0)) for e in pentries))
            if _d:
                skipped.add(pkey)   # audit-only, same semantics as the
                                    # post-download skip path
            return _w if _d else ""

        chall_dir = None
        nfiles = nskip = 0
        key = ""
        _t_attempt0 = time.time()
        for _attempt in range(8):
            try:
                key, chall_dir, nfiles, nskip = gh_pull(
                    source, dest, used | skipped,
                    cache_dir=os.path.join(dest, "_gh_cache"),
                    precheck=_precheck)
            except SourceError as e:
                _pull_log(dest, "fail attempt=%d source=%s error=%s"
                          % (_attempt, source, e))
                log("[bench-pull] source error: %s" % e)
                return 4
            if not key:
                _pull_log(dest, "exhausted attempt=%d source=%s reason=%s"
                          % (_attempt, source, chall_dir))
                log("[bench-pull] source exhausted: %s" % chall_dir)
                return 3
            # cross-source guard: the ledger only knows its own pulls; the old timer's done.json (other TA account), the trajectory db and learned cards hold the rest of the 'already done' set.
            _dup, _why = _dedup.is_dup(
                _index, "%s %s" % (key, os.path.basename(chall_dir)),
                whole_repo=key.endswith("::."))
            if _dup:
                _pull_log(dest, "dup-name attempt=%d key=%s why=%s"
                          % (_attempt, key, _why))
                log("[bench-pull] skip=duplicate(%s) key=%s" % (_why, key))
                shutil.rmtree(chall_dir, ignore_errors=True)
                skipped.add(key)   # same candidate is never picked twice
                                    # in this call; ledger keys record only
                                    # real materializations
                continue
            # attach-fingerprint guard (dup 4th hole): same challenge re-packaged under an unrelated name passes name dedup but shares content-file md5s with an already-materialized dir.
            _dup2, _why2 = _dedup.is_dup_dir(_index, chall_dir)
            if _dup2:
                _pull_log(dest, "dup-fp attempt=%d key=%s why=%s"
                          % (_attempt, key, _why2))
                log("[bench-pull] skip=duplicate(%s) key=%s" % (_why2, key))
                shutil.rmtree(chall_dir, ignore_errors=True)
                skipped.add(key)
                continue
            _dedup.note_pull_fp(_index, _ipath, chall_dir)
            _dedup.note_pull_blobs(_index, _ipath, chall_dir)
            _pull_log(dest, "ok attempt=%d key=%s files=%d"
                      % (_attempt, key, nfiles))
            break
        if chall_dir is None:
            _pull_log(dest, "exhausted-all-dup source=%s"
                      % source)
            log("[bench-pull] source exhausted: every candidate was a duplicate")
            return 3
        ledger["keys"] = sorted(used | {key})
        ledger["skipped_keys"] = _merge_skips(ledger.get("skipped_keys"),
                                              skipped)
        ledger["pulled"] = int(ledger.get("pulled", 0)) + 1
        ledger["history"] = (list(ledger.get("history", [])) +
                             [os.path.basename(chall_dir)])[-200:]
        ledger["tag"] = args.tag or ""
        with open(ledger_path, "w", encoding="utf-8") as f:
            json.dump(ledger, f, ensure_ascii=False, indent=2)
        _pull_log(dest, "ledger-written pulled=%d key=%s attempt_s=%.1f"
                  % (ledger["pulled"], key, time.time() - _t_attempt0))
        log("[bench-pull] chall=%s" % chall_dir)
        log("[bench-pull] files=%d skipped=%d" % (nfiles, nskip))
        log("[bench-pull] ledger pulled=%d tag=%s source=%s" %
            (ledger["pulled"], ledger["tag"] or "-", source))
        return 0
    pool = source[len("local:"):] if source.startswith("local:") else (args.pool or "")
    pool = os.path.abspath(pool)
    if not os.path.isdir(pool):
        log("[error] pool not a directory: %s" % pool)
        return 2
    pool_names = sorted(d for d in os.listdir(pool)
                        if os.path.isdir(os.path.join(pool, d)))
    used = set(d for d in os.listdir(dest)
               if os.path.isdir(os.path.join(dest, d)))
    fresh = [c for c in pool_names if c not in used]
    if not fresh:
        log("[bench-pull] pool exhausted")
        return 3
    pick = random.choice(fresh)
    target = os.path.join(dest, pick)
    shutil.copytree(os.path.join(pool, pick), target,
                    ignore=shutil.ignore_patterns("__pycache__", "_ctfpilot*",
                                                  ".temp"))
    remaining = sum(1 for c in pool_names
                    if not os.path.isdir(os.path.join(dest, c)))
    ledger["pulled"] = int(ledger.get("pulled", 0)) + 1
    ledger["history"] = (list(ledger.get("history", [])) + [pick])[-200:]
    ledger["tag"] = args.tag or ""
    ledger["remaining"] = remaining
    with open(ledger_path, "w", encoding="utf-8") as f:
        json.dump(ledger, f, ensure_ascii=False, indent=2)
    log("[bench-pull] chall=%s" % target)
    log("[bench-pull] ledger pulled=%d remaining=%d tag=%s" %
        (ledger["pulled"], ledger["remaining"], ledger["tag"] or "-"))
    return 0


def _knowledge_source_dir():
    """Production writeups source for knowledge builds [evolve-20261116-17]: the dir recorded by the last rebuild-knowledge (stats.json), falling back to the engine's default writeups/ tree."""
    try:
        with open(path_under_project(
                os.path.join("skills", "knowledge", "stats.json")),
                "r", encoding="utf-8") as f:
            src = json.load(f).get("writeups_dir")
        if src and os.path.isdir(src):
            return src, True
    except (OSError, ValueError):
        pass
    fb = path_under_project("writeups")
    return fb, os.path.isdir(fb)


def _rebuild_knowledge_after_learn(cfg, text_path):
    """[evolve-20261116-17] learn-writeup used to end with the card saved and the DB row committed while cases.jsonl / stats.json kept the previous build -- rounds then reported case counts that were never on disk (dfjk ..."""
    # [redrill] campaign 冻结: 交叉重刷考核期间不触发生产 rebuild (rebuild 会全量 upsert writeups 目录 -> 孤儿卡 + 考批外泄面); campaign finalize 后由收尾流程统一 rebuild 一次。
    try:
        import redrill as _rd
        _rst = _rd.active_state()
        if _rst:
            log("[learn] rebuild DEFERRED: redrill campaign %s is active "
                "(closed-book integrity keeps the KB frozen)" %
                _rst["campaign_id"])
            return 0
    except ImportError:
        pass
    src, exists = _knowledge_source_dir()
    if not exists:
        # heal: recorded source dir died (machine migration) — point stats
        # at the engine's own writeups tree and continue
        src = path_under_project("writeups")
        try:
            _stats_path = path_under_project(os.path.join("skills", "knowledge",
                                                   "stats.json"))
            _stats = {}
            try:
                with open(_stats_path, "r", encoding="utf-8") as f:
                    _stats = json.load(f) or {}
            except (OSError, ValueError):
                pass
            _stats["writeups_dir"] = src
            with open(_stats_path, "w", encoding="utf-8") as f:
                json.dump(_stats, f, ensure_ascii=False)
            log("[learn] healed: knowledge source dir re-pointed to %s" % src)
        except OSError as e:
            log("[learn] note: heal failed (%s); run rebuild-knowledge manually" % e)
            return 2
    tp = os.path.normcase(os.path.abspath(text_path))
    sp = os.path.normcase(os.path.abspath(src))
    if not tp.startswith(sp + os.sep):
        # heal: copy the writeup into the tree so cases.jsonl sees it
        import shutil
        try:
            dst = os.path.join(src, os.path.basename(text_path))
            os.makedirs(src, exist_ok=True)
            shutil.copyfile(text_path, dst)
            log("[learn] healed: writeup copied into knowledge tree (%s)" % dst)
        except OSError as e:
            log("[learn] note: copy heal failed (%s); cases.jsonl will not "
                "see it until manual copy" % e)
            return 3
    try:
        rc = do_rebuild_knowledge(
            argparse.Namespace(dir=src, exclude=None, dry_run=False), cfg)
    except Exception as e:  # follow-up only: learn is already committed
        log("[learn] note: knowledge rebuild failed (%s) -- rebuild "
            "pending, run rebuild-knowledge %s" % (e, src))
        return 4
    if rc == 0:
        log("[learn] knowledge rebuilt: new card immediately retrievable "
            "[evolve-20261116-17]")
    else:
        log("[learn] note: rebuild-knowledge rc=%d -- knowledge rebuild "
            "pending, run rebuild-knowledge %s" % (rc, src))
    return rc


def _recall_closed_book(_rd, st, store, cat, args, qtokens):
    """闭卷 recall: 过滤→打分→top20; 不打 recent challenges (防真名泄漏);
    不打 hit_count (考批统计不入生产热度; 见 do_recall 常规路径注释)。"""
    mx, excl, fpats = _rd.recall_filter(st)
    rows = store.knowledge.conn.execute(
        "SELECT id, technique, when_to_use, snippet, tags, ts, challenge_id "
        "FROM lessons WHERE category=? AND (snippet<>'' OR tags<>'')", (cat,)).fetchall()
    vis, why = [], {}
    for r in rows:
        okv, w = _rd.lesson_visible_closed_book(
            (r[0], r[6], r[7], r[2], r[3], r[4]), mx, excl, fpats)
        if okv:
            vis.append(r)
        else:
            why[w] = why.get(w, 0) + 1
    def _score(r):
        txt = "%s %s %s" % (r[2] or "", r[3] or "", r[4] or "")
        if not qtokens:
            return 0
        from knowledge import tokenize
        return len(qtokens & tokenize(txt))
    vis.sort(key=lambda r: (-_score(r), -r[5]))
    seen, out = set(), []
    for r in vis:
        if r[1] in seen:
            continue
        seen.add(r[1])
        extra = ""
        if r[3]:
            extra += " | evidence: %s" % r[3][:120]
        if r[4]:
            extra += " | tags: %s" % str(r[4])[:120]
        out.append("- %s | %s%s" % (r[1], r[2], extra))
        if len(out) >= 20:
            break
    print("== lessons for %s%s (redrill closed-book: fold %d/%d) ==" %
          (cat, (" (query: %s)" % args.query) if getattr(args, "query", None) else "",
           (st.get("active_fold") or 0) + 1, st.get("fold_count", 0)))
    if not out:
        print("  (closed-book view: no visible writeup-quality lessons)")
    for line in out:
        print(line)
    if why:
        print("== closed-book filter: %s ==" %
              ", ".join("%s=%d" % kv for kv in sorted(why.items())))
    return 0


def _redrill_exam_names(st):
    names = set()
    for f in st.get("folds", []):
        for g in f["groups"]:
            names.update(g["names"])
    return names


def do_learn_writeup(args, cfg):
    text_path = os.path.abspath(args.file)
    if not os.path.exists(text_path):
        log("[error] no such file: %s" % text_path)
        return 2
    with open(text_path, "r", encoding="utf-8", errors="replace") as f:
        text = f.read()
    parsed = writeup_learner.parse_writeup(text)
    name = args.name or os.path.splitext(os.path.basename(text_path))[0]

    # [redrill] 入库守门: 考批期间, 考批题的 writeup 只有带引擎 verify
    # MATCH 证据才可入库（防再演式 writeup 污染生产知识库）。
    try:
        import redrill as _rd
        _rst = _rd.active_state()
        if _rst and name in _redrill_exam_names(_rst):
            _grp = _None_grab = None
            for _f in _rst["folds"]:
                for _g in _f["groups"]:
                    if name in _g["names"]:
                        _grp = _g
            if not (_grp and _grp.get("first_match_ts")):
                log("[learn][REJECTED] '%s' belongs to the active redrill "
                    "exam set and has no engine verify evidence -- a recited "
                    "writeup cannot enter the production KB" % name)
                return 2
            log("[learn] redrill slot %s is verify-backed; learn allowed "
                "(production rebuild deferred while campaign is active)"
                % _grp["slot"])
    except ImportError:
        pass

    from core import dedup as _dedup
    _index, _ipath = _dedup.load_index()
    _md5 = _dedup.md5_text(text)
    if (_index.get("writeups_done") or {}).get(name) == _md5:
        log("[learn] skip=duplicate: writeup '%s' already learned "
            "(identical md5 %s..); no new cards, no new db row" % (name, _md5[:8]))
        return 0
    out_dir = path_under_project(os.path.join("skills", "learned"))
    cards = writeup_learner.save_skill_card(name, parsed, out_dir)

    store = get_stores(cfg)
    cid = store.new_challenge("writeup:" + name, parsed["category"],
                              text_path, "learn", text[:500])
    steps = parsed["steps"] or [t for _c, t in parsed["techniques"]]
    if steps:
        store.add_checkpoints(cid, "writeup:" + name, steps[:15])
    # lesson carries the structured fields as evidence, so recall is actually
    # useful (signals / pitfalls / transferable pattern / failure paths).
    f_ = parsed.get("fields", {})
    tags = parsed.get("tags", {})
    evidence = " | ".join(filter(None, [
        ("信号: " + f_["识别信号"]) if f_.get("识别信号") else "",
        ("坑: " + tags["陷阱类型"]) if tags.get("陷阱类型") else "",
        ("迁移: " + tags["可迁移模式"]) if tags.get("可迁移模式") else "",
        ("失败: " + f_["失败原因"]) if f_.get("失败原因") else "",
        ("限制: " + f_["适用限制"]) if f_.get("适用限制") else "",
        ("链: " + f_["核心技术链"])[:200] if f_.get("核心技术链") else "",
    ]))
    if not evidence:
        # writeups without template fields still carry their step outline so
        # recall keeps them (otherwise the empty-snippet filter would drop them)
        evidence = "from writeup '%s'; steps: %s" % (
            name, "; ".join(parsed["steps"][:3])[:200])
    tags_json = json.dumps(tags, ensure_ascii=False) if tags else ""
    for cat, tech in parsed["techniques"]:
        wtu = parsed.get("signals") or "challenge looks like %s; recall from writeup '%s'" % (cat, name)
        store.add_lesson(cid, cat, tech, wtu, evidence, tags=tags_json,
                          authority="learn")

    # 界面给人看，数据给 AI 看：id 是通用语言，输出附中文标签供人读（孤儿 id 无标签）。
    _tdi = writeup_learner.taxonomy_def()
    def _zh(cat_or_dom, is_dom=False):
        tax = _tdi.get("tax")
        if not tax:
            return ""
        if is_dom:
            lab = (tax["domains"].get(cat_or_dom) or {}).get("label") or {}
        else:
            for _d in tax["domains"].values():
                _c = (_d.get("categories") or {}).get(cat_or_dom)
                if _c:
                    lab = _c.get("label") or {}
                    break
            else:
                return ""
        return " [%s]" % (lab.get("zh") or lab.get("en") or "") if (lab.get("zh") or lab.get("en")) else ""

    log("[learn] category=%s%s%s" % (parsed["category"],
         " (domain=%s)" % parsed["domain"] if parsed.get("domain") else "",
         _zh(parsed["category"]) + _zh(parsed.get("domain"), is_dom=True) if parsed.get("domain") else _zh(parsed["category"])))
    if parsed.get("category_inferred"):
        log("[learn][hint] category was INFERRED (writeup 未声明 '- 题型:') -- "
            "audit 会标 inferred；预检/改标签可用 `taxonomy suggest` 与 "
            "`taxonomy reclassify`")
    log("[learn] techniques: %s" % (", ".join(t for _c, t in parsed["techniques"]) or "(none)"))
    log("[learn] checkpoints stored: %d" % len(steps[:15]))
    log("[learn] tags: %s" % (", ".join("%s=%s" % kv for kv in tags.items()) or "(none)"))
    log("[learn] skill cards: %s" % ", ".join(os.path.basename(c) for c in cards))
    # 只在 lesson 真建了（techniques 非空）才继续；dedup md5 必须在 rebuild
    # 成功之后才记——中途崩溃的重跑不能被 skip=duplicate 挡住（否则知识永落不了地）。
    if not parsed["techniques"]:
        log("[learn] no techniques extracted -- NOT marked learned; "
            "fix writeup structure (声明 - 题型/核心技术链) and re-run to create the lesson")
        return 0
    _rebuild_rc = _rebuild_knowledge_after_learn(cfg, text_path)
    if _rebuild_rc == 0:
        _dedup.note_learned(_index, _ipath, name, _md5)
        log("[learn] noted in dedup index: future identical writeups skip")
    else:
        log("[learn] rebuild returned %s -- NOT marked learned; re-run learn-writeup "
            "after fixing the source tree" % _rebuild_rc)
    return 0


def do_recall(args, cfg):
    store = get_stores(cfg)
    shadow_db = (getattr(args, "db", None) or "").strip()
    if shadow_db:
        # [ablation] 变体检索影子库：与生产同 schema 同行格式，同一套 recall 打分代码；影子库的可见性已按变体配好（生产原卡剔除 + 变体卡注入），不叠加闭卷过滤。hit_count 的 bump 落影子库，零污染。
        if not os.path.isfile(shadow_db):
            log("[error] --db 指向的影子库不存在：%s" % shadow_db)
            return 2
        store = TrajStore(shadow_db)
    from learn import writeup_learner as _WL
    _td = _WL.taxonomy_def()
    dom_arg = (getattr(args, "domain", None) or "").strip()
    dom_arg = dom_arg.replace("/", "-") or dom_arg
    recall_cats = None
    domain_of_call = None
    if dom_arg:
        dom_id = _td["domain_alias"].get(dom_arg.lower())
        if dom_id is None:
            log("[error] unknown domain %r (see `ctfpilot.py taxonomy list` for domains)" % dom_arg)
            return 2
        dom = (_td["tax"] or {}).get("domains", {}).get(dom_id, {})
        recall_cats = list((dom.get("categories") or {}).keys())
        domain_of_call = dom_id
        _d_lab = dom.get("label") or {}
        _d_zh = " [%s]" % (_d_lab.get("zh") or _d_lab.get("en")) \
            if (_d_lab.get("zh") or _d_lab.get("en")) else ""
        cat = "%s (domain=%s)%s" % ("/", dom_id, _d_zh)
        if getattr(args, "category", None):
            # domain+category 同时给：domain 归属校验后收窄到单 category
            narrowed = _WL.resolve_stated_category(args.category)
            if narrowed and _td["domain_of"].get(narrowed) == dom_id:
                recall_cats = [narrowed]
                cat = narrowed
            else:
                log("[error] category %r does not belong to domain '%s'"
                    % (args.category, dom_id))
                return 2
    else:
        cat = args.category or "misc"
        resolved = _WL.resolve_stated_category(cat)
        if resolved:
            cat = resolved
            domain_of_call = _td["domain_of"].get(resolved)
    qtokens = None
    if getattr(args, "query", None):
        try:
            from knowledge import tokenize
            qtokens = tokenize(args.query)
        except ImportError:
            pass
    # [redrill] k-fold 闭卷视图: campaign 活跃期间, 考批题解/孤儿卡/ 冻结点后新卡一律不可见 (SOTA: ExpeL 四折验证的经验池隔离) [ablation] 影子库模式不做闭卷叠加（可见性由变体影子库自带）。
    _rd = None
    if not shadow_db:
        try:
            import redrill as _rd
        except ImportError:
            pass
        if _rd is not None:
            _st = _rd.active_state()
            if _st:
                return _recall_closed_book(_rd, _st, store, cat, args, qtokens)
    if recall_cats is not None:
        lessons = store.recall_lessons_multi(recall_cats, 20, query_tokens=qtokens)
    else:
        lessons = store.recall_lessons(cat, 20, query_tokens=qtokens)

    # v0.8.0: enhanced recall flags
    negative = getattr(args, "negative", False)
    cross_domain = getattr(args, "cross_domain", False)
    prog_round = getattr(args, "progressive_round", 0)

    if negative or cross_domain or prog_round:
        enhanced = {"primary": lessons, "negative": [], "cross_domain": [],
                    "progressive": lessons}
        if negative:
            enhanced["negative"] = store.recall_negative(cat, top_k=5)
        if cross_domain:
            # Cross-domain: if primary is empty, fallback to related domains
            if not lessons and dom_arg:
                dom = (_td["tax"] or {}).get("domains", {}).get(dom_id, {})
                all_cats = list((dom.get("categories") or {}).keys())
                # Fallback: web → forensics/reverse, crypto → reverse
                fallback_map = {
                    "web": ["forensics", "reverse"],
                    "forensics": ["web", "reverse"],
                    "reverse": ["web", "forensics"],
                    "crypto": ["reverse", "forensics"],
                    "pwn": ["reverse", "forensics"],
                }
                fb_cats = []
                for c in all_cats:
                    fb = fallback_map.get(c, [])
                    fb_cats.extend(fb)
                fb_cats = list(set(fb_cats))
                if fb_cats:
                    enhanced["cross_domain"] = store.recall_cross_domain(fb_cats, top_k=5)
            elif not lessons and not dom_arg:
                # No domain specified: try cross-domain from the category
                fallback_map = {
                    "web": ["forensics", "reverse"],
                    "forensics": ["web", "reverse"],
                    "reverse": ["web", "forensics"],
                    "crypto": ["reverse", "forensics"],
                    "pwn": ["reverse", "forensics"],
                }
                fb = fallback_map.get(cat, [])
                if fb:
                    enhanced["cross_domain"] = store.recall_cross_domain(fb, top_k=5)
        if prog_round and prog_round > 0:
            qtokens_prog = None
            if getattr(args, "query", None):
                try:
                    from knowledge import tokenize
                    qtokens_prog = tokenize(args.query)
                except ImportError:
                    pass
            enhanced["progressive"] = store.recall_progressive(
                cat, query_tokens=qtokens_prog, round_num=prog_round, top_k=5)
        lessons = enhanced
        # Print enhanced output
        print("== lessons for %s%s ==" %
              (cat, (" (query: %s)" % args.query) if getattr(args, "query", None) else ""))
        if isinstance(lessons, dict):
            if lessons.get("primary"):
                print("-- primary recall --")
                for l in lessons["primary"]:
                    extra = ""
                    if l.get("snippet"):
                        extra += " | evidence: %s" % l["snippet"][:120]
                    if l.get("tags"):
                        extra += " | tags: %s" % str(l["tags"])[:120]
                    print("- %s | %s%s" % (l["technique"], l["when_to_use"], extra))
            if lessons.get("negative"):
                print("-- negative recall (known dead ends) --")
                for l in lessons["negative"]:
                    print("- %s | error: %s | %s" % (l["technique"], l["error_class"], l["detail"][:100]))
            if lessons.get("cross_domain"):
                print("-- cross-domain recall --")
                for l in lessons["cross_domain"]:
                    print("- [%s] %s | %s" % (l["category"], l["technique"], l["when_to_use"][:100]))
            if lessons.get("progressive") and prog_round > 1:
                print("-- progressive recall (round %d) --" % prog_round)
                for l in lessons["progressive"]:
                    print("- %s | %s" % (l["technique"], l["when_to_use"][:100]))
        else:
            print("  (no writeup-quality lessons yet)")
    else:
        # 界面给人看，数据给 AI 看：id 主导 + 中文标签括注（孤儿/未注册 id 无括注）。
        _zh_rc = ""
        if _td.get("tax"):
            for _d in _td["tax"]["domains"].values():
                _c = (_d.get("categories") or {}).get(cat)
                if _c:
                    _l = _c.get("label") or {}
                    if _l.get("zh") or _l.get("en"):
                        _zh_rc = " [%s]" % (_l.get("zh") or _l.get("en"))
                    break
        print("== lessons for %s%s%s ==" %
              (cat, (" (query: %s)" % args.query) if getattr(args, "query", None) else "", _zh_rc))
        if not lessons:
            print("  (no writeup-quality lessons yet; bare auto solve records are "
                  "excluded from recall -- count them with `fixations`)")
        for l in lessons:
            extra = ""
            if l.get("snippet"):
                extra += " | evidence: %s" % l["snippet"][:120]
            if l.get("tags"):
                extra += " | tags: %s" % str(l["tags"])[:120]
            print("- %s | %s%s" % (l["technique"], l["when_to_use"], extra))
    rows = store.conn.execute(
        "SELECT id,name,category,solved FROM challenges ORDER BY id DESC LIMIT 20").fetchall()
    print("== recent challenges ==")
    for r in rows:
        print("- [%s] %-4s %-30s solved=%s" % (r[0], r[2], r[1], bool(r[3])))
    return 0


def _load_exclude_paths(path):
    """Read a holdout JSON (lab format: {items: [{path: ...}, ...]} or a
    plain list) into a normalized set of writeup source paths."""
    try:
        with open(os.path.abspath(path), "r", encoding="utf-8") as f:
            hold = json.load(f)
    except (OSError, ValueError) as e:
        log("[error] cannot read --exclude file: %s" % e)
        return None
    items = hold.get("items", []) if isinstance(hold, dict) else hold
    paths = set()
    for it in items or []:
        p = (it.get("path") if isinstance(it, dict) else str(it)) or ""
        p = p.replace("\\", "/").lstrip("./")
        if p:
            paths.add(p)
    return paths


def do_rebuild_knowledge(args, cfg):
    """SOTA ingestion: writeups -> case cards (cases.jsonl) + lesson upsert."""
    from knowledge import build_cases, save_cases, rebuild_lessons, merge_refined
    src = os.path.abspath(args.dir)
    if not os.path.isdir(src):
        log("[error] not a directory: %s" % src)
        return 2
    nested_writeups = os.path.join(src, "writeups")
    if os.path.isfile(os.path.join(src, "ctfpilot.py")) and \
            os.path.isdir(nested_writeups):
        log("[error] expected a writeups directory, got the engine root; "
            "use instead: %s" % nested_writeups)
        return 2
    cases = build_cases(src)
    # curation (refined signals / adjudicated categories) lives in the PRODUCTION cases.jsonl overlay -- holdout builds must inherit it too, then drop the excluded items, or they would regress to raw parse state.
    overlay = path_under_project(os.path.join("skills", "knowledge",
                                              "cases.jsonl"))
    cases = merge_refined(cases, overlay)
    excluded = 0
    if args.exclude:
        hold_paths = _load_exclude_paths(args.exclude)
        if hold_paths is None:
            return 2
        before = len(cases)
        cases = [c for c in cases if c["source"].lstrip("./") not in hold_paths]
        excluded = before - len(cases)
        log("[knowledge] holdout build: excluded=%d retained=%d" %
            (excluded, len(cases)))
    out = path_under_project(os.path.join(
        "skills", "knowledge-holdout" if args.exclude else "knowledge"))
    cats = {}
    for c in cases:
        cats[c["category"]] = cats.get(c["category"], 0) + 1
    rich = sum(1 for c in cases if c.get("signals"))
    log("[knowledge] cases=%d solved=%d with-signals=%d (%.0f%%)" %
        (len(cases), sum(1 for c in cases if c.get("solved")), rich,
         100.0 * rich / max(1, len(cases))))
    log("[knowledge] categories: %s" %
        ", ".join("%s=%d" % kv for kv in sorted(cats.items())))
    if args.dry_run:
        log("[knowledge] dry run, nothing written")
        return 0
    paths = save_cases(cases, out, extra_stats={
        "writeups_dir": src, "mode": "holdout" if args.exclude else "production",
        "excluded": excluded})
    log("[knowledge] wrote %s" % ", ".join(os.path.basename(p) for p in paths))
    if args.exclude:
        # isolated lessons db: production recall must keep holdout knowledge
        os.environ.setdefault(
            "CTFPILOT_DB",
            path_under_project(cfg["memory"]["db_path"]) + ".holdout")
        log("[knowledge] isolated lessons db: %s (production store untouched)" %
            os.environ["CTFPILOT_DB"])
    store = get_stores(cfg)
    n, dead, twins = rebuild_lessons(store, cases)
    log("[knowledge] lessons upserted: %d (recall now signal-scored); "
        "pruned dead-shadows=%d twins-merged=%d [evolve-20261117-07]" %
        (n, dead, twins))
    return 0


def do_taxonomy(args, cfg):
    """domain→category 两级体系运维（evolve-20261201-01）： list —— 领域/题型全貌（含别名与路由正则计数）； audit —— 健康检查：文件可读、正则可编译、账本 lessons/cases 的 category 全部有归属（未注册 = 孤儿报警）、可选回写修复建议。零退出码 = 健康。"""
    import sqlite3 as _sq
    from learn import writeup_learner as _WL
    td = _WL.taxonomy_def()
    act = getattr(args, "action", "list") or "list"
    if act == "list":
        if td["fallback"]:
            log("[taxonomy] FALLBACK MODE: %s" % (td["error"] or "taxonomy.json missing"))
            log("[taxonomy] routing is on legacy built-ins; fix taxonomy.json, then `taxonomy audit`")
            return 2
        tax = td["tax"]
        log("[taxonomy] version=%s domains=%d categories=%d patterns=%d" %
            (tax.get("version"), len(tax["domains"]),
             sum(len(d.get("categories") or {}) for d in tax["domains"].values()),
             len(td["tech_patterns"])))
        for dom_id, dom in tax["domains"].items():
            lab = dom.get("label") or {}
            cats = dom.get("categories") or {}
            log("domain %-12s %-8s (%d categories)" % (dom_id, lab.get("zh", ""), len(cats)))
            for cid, c in cats.items():
                cl = c.get("label") or {}
                npat = len(c.get("patterns") or [])
                log("  category %-24s %-14s patterns=%d aliases=%s" %
                    (cid, cl.get("zh", ""), npat,
                     ",".join((c.get("aliases") or [])[:4])))
        return 0
    if act == "audit":
        problems = []
        tax = td["tax"]
        if td["fallback"]:
            problems.append("taxonomy.json not active: %s" % (td["error"] or "missing"))
            tax = None
        if tax is not None:
            # (a) 每条 pattern 的正则可编译（_compile_taxonomy 已跳过坏正则，
            #     这里重新裸验让它们显形）
            import re as _re
            for dom_id, dom in tax["domains"].items():
                for cid, c in (dom.get("categories") or {}).items():
                    for i, p in enumerate(c.get("patterns") or []):
                        try:
                            _re.compile(p.get("re", ""))
                        except _re.error as e:
                            problems.append("%s/%s patterns[%d] bad regex: %s"
                                            % (dom_id, cid, i, e))
            # (b) id 冲突（同一 category id 出现在多个 domain 下）
            seen = {}
            for dom_id, dom in tax["domains"].items():
                for cid in (dom.get("categories") or {}):
                    if cid in seen:
                        problems.append(
                            "category id '%s' defined in BOTH '%s' and '%s'"
                            % (cid, seen[cid], dom_id))
                    seen[cid] = dom_id
        # (c) 账本孤儿：lessons.category 不在 taxonomy 里 → 新题型没登记或拼写错
        n_lesson_orphan = 0
        n_chall_orphan = 0
        if tax is not None:
            reg = set(td["cat_map"].values())
            try:
                db_path = os.environ.get("CTFPILOT_DB") or \
                    path_under_project(cfg["memory"]["db_path"])
                con = _sq.connect(db_path)
                orphan_l = con.execute(
                    "SELECT DISTINCT category FROM lessons "
                    "WHERE category NOT IN (%s)" % ",".join("?" * len(reg)),
                    tuple(sorted(reg))).fetchall() if reg else []
                orphan_c = con.execute(
                    "SELECT DISTINCT category FROM challenges "
                    "WHERE category NOT IN (%s)" % ",".join("?" * len(reg)),
                    tuple(sorted(reg))).fetchall() if reg else []
                con.close()
                n_lesson_orphan = len(orphan_l)
                n_chall_orphan = len(orphan_c)
                for row in orphan_l[:10]:
                    problems.append("orphan lesson category %r -- not in taxonomy.json "
                                    "(register it or fix the writeup)" % row[0])
                for row in orphan_c[:10]:
                    problems.append("orphan challenge category %r -- not in taxonomy.json" % row[0])
            except _sq.Error as e:
                # 账本未建（新装机）不算错
                log("[taxonomy] (ledger not queryable yet: %s)" % e)
        if problems:
            for p in problems:
                log("[taxonomy][problem] %s" % p)
            log("[taxonomy] audit: %d problem(s)" % len(problems))
            return 1
        log("[taxonomy] audit: OK (patterns compile, no category conflicts, "
            "ledger categories all registered) lesson-orphans=0 chall-orphans=0")
        return 0
    if act == "suggest":
        # 分类建议器（evolve-20261201-02）：做新题/读新题解前先问“这题归哪类”。
        import re as _re2
        text = getattr(args, "text", "") or ""
        if not text and getattr(args, "file", ""):
            with open(args.file, encoding="utf-8", errors="replace") as f:
                text = f.read()
        if not text.strip():
            log("[taxonomy][suggest] no text: use --text '<题面或描述>' or --file <path>")
            return 2
        if td["fallback"]:
            log("[taxonomy][suggest] FALLBACK MODE: %s" % (td["error"] or "taxonomy.json missing"))
            return 2
        votes, matched = {}, []
        for _pat, _cat, _name in td["tech_patterns"]:
            m = _re2.search(_pat, text, _re2.IGNORECASE)
            if m:
                votes[_cat] = votes.get(_cat, 0) + 1
                matched.append((_cat, _name, m.group(0)[:40]))
        sig_hits = {}
        for _dom_id, _dom in td["tax"]["domains"].items():
            for _cid, _c in (_dom.get("categories") or {}).items():
                _sc = 0
                for _s in (_c.get("signals") or []):
                    if _s and (_s in text or str(_s).lower() in text.lower()):
                        _sc += 1
                if _sc:
                    sig_hits[(_dom_id, _cid)] = _sc
        scores = {}
        for _cat, _v in votes.items():
            scores[_cat] = scores.get(_cat, 0) + _v * 2
        for (_dom_id, _cid), _sc in sig_hits.items():
            scores[_cid] = scores.get(_cid, 0) + _sc
        _dom_of = td["domain_of"]
        log("[taxonomy][suggest] text=%d chars, pattern hits=%d, signal hits=%d"
            % (len(text), sum(votes.values()), sum(sig_hits.values())))
        if not scores:
            log("[taxonomy][suggest] no pattern/signal hit -- 现有题型都不匹配。")
            log("[taxonomy][suggest] 若确属新知识域（如 AI 安全），按 "
                "docs/KNOWLEDGE-OPS.md 第 6 节六步法在 taxonomy.json 登记后再落库；")
            log("[taxonomy][suggest] 否则人工定类，并在 writeup 里显式写 "
                "'- 题型:' 声明（未声明的落库会标 category_inferred，audit 可见）。")
            return 1
        ranked = sorted(scores.items(), key=lambda kv: -kv[1])[:3]
        top_cat, top_score = ranked[0]
        second = ranked[1][1] if len(ranked) > 1 else 0
        conf = "strong" if (top_score >= 2 and top_score >= second * 2) else "weak"
        _zh_sug = {}
        for _dom_id2, _dom2 in td["tax"]["domains"].items():
            for _cid2, _c2 in (_dom2.get("categories") or {}).items():
                _l2 = (_c2.get("label") or {})
                _zh_sug[_cid2] = " [%s]" % (_l2.get("zh") or _l2.get("en")) if (_l2.get("zh") or _l2.get("en")) else ""
        for _cid, _sc in ranked:
            log("[taxonomy][suggest]   candidate %-24s domain=%-10s score=%d%s"
                % (_cid, _dom_of.get(_cid, "?"), _sc, _zh_sug.get(_cid, "")))
        log("[taxonomy][suggest] suggestion: %s/%s (confidence=%s)%s"
            % (_dom_of.get(top_cat, "?"), top_cat, conf, _zh_sug.get(top_cat, "")))
        for _cat, _name, _frag in matched[:6]:
            log("[taxonomy][suggest]   evidence: [%s] %s <- %r"
                % (_cat, _name, _frag))
        if conf != "strong":
            log("[taxonomy][suggest] weak/ambiguous -- 建议人工复核；落库时在 "
                "writeup 显式写 '- 题型:' 以免误路由")
        return 0
    if act == "reclassify":
        # 标签迁移器（evolve-20261201-02）：发现错归类题后的“优化标签”落地 工具。把题名匹配的全部账本行（challenges 做题行 + writeup 学习行） 及其 lessons 卡 category 迁到新题型；新题型必须在 taxonomy 注册 （否则列出全部可选并拒绝）；--dry-run 先看迁移清单不写库。迁移后 recall 立即生效（recall 直接读账本）；learned/*.json ...
        name_q = (getattr(args, "name", "") or "").strip()
        new_raw = (getattr(args, "category", "") or "").strip()
        if not name_q or not new_raw:
            log("[taxonomy][reclassify] usage: taxonomy reclassify "
                "--name <题名> --category <新题型> [--dry-run]")
            return 2
        new_cat = _WL.resolve_stated_category(new_raw)
        if not new_cat:
            log("[taxonomy][reclassify] unknown category %r -- 注册的题型有：" % new_raw)
            for _cid in sorted(set(td["cat_map"].values())):
                log("    %-26s (domain=%s)" % (_cid, td["domain_of"].get(_cid, "?")))
            return 2
        db_path = os.environ.get("CTFPILOT_DB") or \
            path_under_project(cfg["memory"]["db_path"])
        con = _sq.connect(db_path)
        rows = con.execute(
            "SELECT id, name, category FROM challenges WHERE name = ? OR name LIKE ?",
            (name_q, "%" + name_q + "%")).fetchall()
        if not rows:
            log("[taxonomy][reclassify] no challenge rows match %r" % name_q)
            con.close()
            return 1
        dry = bool(getattr(args, "dry_run", False))
        _zh_rc = ""
        _d_of = td["tax"]["domains"].get(td["domain_of"].get(new_cat, "")) or {}
        for _cid3, _c3 in (_d_of.get("categories") or {}).items():
            if _cid3 == new_cat:
                _l3 = _c3.get("label") or {}
                _zh_rc = " [%s]" % (_l3.get("zh") or _l3.get("en")) if (_l3.get("zh") or _l3.get("en")) else ""
                break
        log("[taxonomy][reclassify] target: %s (domain=%s)%s%s"
            % (new_cat, td["domain_of"].get(new_cat, "?"), _zh_rc,
               " -- DRY RUN" if dry else ""))
        n_rows = n_lessons = n_merged = 0
        for cid, cname, old_cat in rows:
            lessons = con.execute(
                "SELECT id, technique, category FROM lessons WHERE challenge_id=?",
                (cid,)).fetchall()
            if old_cat == new_cat and all(l[2] == new_cat for l in lessons):
                continue  # 行与卡都已在新类，无需迁移
            log("[taxonomy][reclassify] challenge id=%d '%s': %s -> %s (%d lessons)"
                % (cid, cname, old_cat, new_cat, len(lessons)))
            n_rows += 1
            if dry:
                continue
            con.execute("UPDATE challenges SET category=? WHERE id=?", (new_cat, cid))
            for lid, tech, lcat in lessons:
                if lcat == new_cat:
                    continue
                dup = con.execute(
                    "SELECT id FROM lessons WHERE category=? AND technique=? AND id<>?",
                    (new_cat, tech, lid)).fetchone()
                if dup:
                    con.execute("DELETE FROM lessons WHERE id=?", (lid,))
                    log("[taxonomy][reclassify]   lesson id=%d merged into existing "
                        "%s/%s (同技术链已有卡，旧行并入)" % (lid, new_cat, (tech or "")[:40]))
                    n_merged += 1
                else:
                    con.execute("UPDATE lessons SET category=? WHERE id=?", (new_cat, lid))
                    n_lessons += 1
        if dry:
            con.close()
            log("[taxonomy][reclassify] dry-run: %d challenge rows would move "
                "(no write)" % n_rows)
            return 0
        con.commit()
        con.close()
        # learned/*.json 同名卡同步（存在才改；题目名去掉 writeup: 前缀后做文件名）
        learned_dir = path_under_project(os.path.join("skills", "learned"))
        n_json = 0
        for cid, cname, _old in rows:
            base = cname[len("writeup:"):] if cname.startswith("writeup:") else ""
            if not base:
                continue
            safe = _WL._safe_filename(base)
            for fn in os.listdir(learned_dir):
                if fn.startswith(safe) and fn.endswith(".json"):
                    fp = os.path.join(learned_dir, fn)
                    try:
                        with open(fp, encoding="utf-8") as f:
                            card = json.load(f)
                        if card.get("category") != new_cat:
                            card["category"] = new_cat
                            with open(fp, "w", encoding="utf-8") as f:
                                json.dump(card, f, ensure_ascii=False, indent=2)
                            n_json += 1
                    except (OSError, ValueError):
                        pass
        log("[taxonomy][reclassify] moved %d challenge rows, %d lessons updated, "
            "%d merged, %d learned-json synced" % (n_rows, n_lessons, n_merged, n_json))
        log("[taxonomy][reclassify] recall 立即生效；验尸命令：recall --category "
            "%s --query <相关词>；门禁：taxonomy audit" % new_cat)
        return 0
    log("[error] unknown taxonomy action %r (list|audit|suggest|reclassify)" % act)
    return 2


def do_eval_retrieval(args, cfg):
    """Retrieval regression (固化留出评测): query = each writeup's 题面描述, target = its own case card; compare against the saved baseline and fail if top1/top3 regress beyond a 5pp tolerance."""
    from knowledge import load_cases, eval_retrieval
    skill_dir = path_under_project("skills")
    cases = load_cases(skill_dir)
    if not cases:
        log("[error] no cases.jsonl -- run rebuild-knowledge first")
        return 2
    stats_path = path_under_project(os.path.join("skills", "knowledge", "stats.json"))
    wdir = args.writeups
    if not wdir and os.path.exists(stats_path):
        with open(stats_path, "r", encoding="utf-8") as f:
            wdir = json.load(f).get("writeups_dir")
    if not wdir or not os.path.isdir(wdir):
        log("[error] writeups dir not found -- pass it or rerun rebuild-knowledge")
        return 2
    res = eval_retrieval(cases, wdir, per_item=True)
    log("[eval-retrieval] writeups=%s cases=%d evaluable=%d" %
        (wdir, res["total"], res["evaluable"]))
    log("  cohort   : %s fingerprint=%s per_item=%d" %
        (res["cohort"]["protocol"], res["cohort"]["fingerprint"],
         len(res["per_item"])))
    for k in ("signal", "recency"):
        m = res[k]
        log("  %-8s top1=%.1f%% top3=%.1f%% mrr=%.3f" %
            (k, m["top1"] * 100, m["top3"] * 100, m["mrr"]))
    base_path = path_under_project(os.path.join("skills", "knowledge", "eval-baseline.json"))
    ok = True
    comparison = {"status": "NO_BASELINE", "check": None, "warning": None}
    if os.path.exists(base_path):
        with open(base_path, "r", encoding="utf-8") as f:
            b = json.load(f)
        s = res["signal"]
        current_view = dict(s)
        current_view.update({"evaluable": res["evaluable"],
                             "cohort": res["cohort"]})
        cohort_verdict = M.retrieval_cohort_check(current_view, b)
        comparison = {"status": "COMPARED",
                      "check": cohort_verdict["check"],
                      "warning": cohort_verdict["warning"]}
        ok = cohort_verdict["comparable"]
        if cohort_verdict["check"]:
            c = cohort_verdict["check"]
            log("  cohort   : %s -- %s" %
                ("MATCH" if c["ok"] else "INCOMPARABLE", c["note"]))
            if c.get("details"):
                log("  cohort diff: %s" % json.dumps(
                    c["details"], ensure_ascii=False, sort_keys=True))
        if cohort_verdict["warning"]:
            log("  cohort   : %s" % cohort_verdict["warning"]["note"])
        if ok:
            ok = s["top1"] >= b["top1"] - 0.05 and s["top3"] >= b["top3"] - 0.05
        log("  baseline : top1=%.1f%% top3=%.1f%% mrr=%.3f (%s)" %
            (b["top1"] * 100, b["top3"] * 100, b["mrr"], b.get("date", "")))
        log("  drift    : top1%+.1fpp top3%+.1fpp mrr%+.3f%s" %
            ((s["top1"] - b["top1"]) * 100, (s["top3"] - b["top3"]) * 100,
             s["mrr"] - b["mrr"],
             " (descriptive only; INCOMPARABLE)" if not cohort_verdict["comparable"] else ""))
        comparison["status"] = "PASS" if ok else (
            "INCOMPARABLE" if not cohort_verdict["comparable"] else "FAIL")
        log("  RESULT   : %s" % ("PASS" if ok else (
            "FAIL (INCOMPARABLE evaluation cohort)"
            if not cohort_verdict["comparable"]
            else "FAIL (retrieval regressed beyond 5pp tolerance)")))
    else:
        log("  (no baseline yet -- run with --save-baseline to set one)")
    if args.save_baseline:
        s = res["signal"]
        with open(base_path, "w", encoding="utf-8") as f:
            json.dump({"top1": s["top1"], "top3": s["top3"], "mrr": s["mrr"],
                       "evaluable": res["evaluable"],
                       "cohort": res["cohort"], "per_item": res["per_item"],
                       "date": time.strftime("%Y-%m-%d %H:%M:%S")}, f,
                      ensure_ascii=False, indent=2)
        log("[eval-retrieval] baseline saved: %s" % base_path)
    latest_path = path_under_project(os.path.join(
        "skills", "knowledge", "eval-latest.json"))
    latest = {"date": time.strftime("%Y-%m-%d %H:%M:%S"),
              "writeups_dir": os.path.abspath(wdir),
              "total": res["total"], "evaluable": res["evaluable"],
              "cohort": res["cohort"], "signal": res["signal"],
              "recency": res["recency"], "per_item": res["per_item"],
              "baseline_path": base_path, "baseline_comparison": comparison}
    with open(latest_path, "w", encoding="utf-8") as f:
        json.dump(latest, f, ensure_ascii=False, indent=2)
    with open(latest_path, "r", encoding="utf-8") as f:
        if json.load(f) != latest:
            raise ValueError("eval latest readback mismatch: %s" % latest_path)
    log("[eval-retrieval] evidence saved: %s" % latest_path)
    return 0 if ok else 1


def do_fixations(args, cfg):
    """Data-driven trigger for the 固化环: which techniques have been recalled
    or solved-with often enough to deserve compilation into a fast detector."""
    store = get_stores(cfg)
    rows = store.fixation_candidates(args.min)
    log("[fixations] techniques with hits+successes >= %d" % args.min)
    if not rows:
        log("  (none yet)")
    for r in rows:
        log("- [%s] %s hits=%d solved=%d rows=%d" %
            (r["category"], r["technique"], r["hits"], r["successes"], r["rows"]))
    return 0


def do_stats(args, cfg):
    store = get_stores(cfg)
    log("[stats] %s" % json.dumps(store.stats(), ensure_ascii=False))
    return 0


def build_dashboard_data(cfg):
    """Query the trajectory store and assemble the dashboard DATA blob."""
    import datetime as _dt
    import sqlite3
    db_path = os.environ.get("CTFPILOT_DB") or path_under_project(cfg["memory"]["db_path"])

    conn, kconn = _open_ledger_knowledge(db_path)
    conn.row_factory = sqlite3.Row
    kconn.row_factory = sqlite3.Row

    # 与 metrics.compute_metrics 共用唯一台账口径：同名题优先取最新真实 解题行，只有 learn 行的题才取最新 learn 行，避免后导入 writeup 覆盖 已解状态。轨迹事件不删，只在展示层聚合。
    latest_cte = M.LATEST_CTE
    stats_row = conn.execute(latest_cte + """
        SELECT COUNT(*) AS total, SUM(solved) AS solved
        FROM ledger ld JOIN rowkind k ON k.name = ld.name
        WHERE k.kind = 'solve'
    """).fetchone()
    total = stats_row[0] or 0
    solved = stats_row[1] or 0

    bycat_rows = conn.execute(latest_cte + """
        SELECT category, COUNT(*) AS total, SUM(solved) AS solved
        FROM ledger ld JOIN rowkind k ON k.name = ld.name
        WHERE k.kind = 'solve' GROUP BY category ORDER BY total DESC
    """).fetchall()

    chall_rows = conn.execute(latest_cte + """
        SELECT ld.id, ld.name, ld.category, ld.solved, ans.flag, ld.mode, ld.ts_str, k.kind
        FROM ledger ld JOIN rowkind k ON k.name = ld.name
        LEFT JOIN answers ans ON ans.challenge_id = ld.id
        ORDER BY ld.id DESC LIMIT 200
    """).fetchall()

    lesson_rows = kconn.execute("""
        SELECT id, category, technique, when_to_use, snippet,
               datetime(ts, 'unixepoch', 'localtime') AS ts_str
        FROM lessons ORDER BY id DESC LIMIT 50
    """).fetchall()

    det_rows = conn.execute("""
        SELECT phase, detector,
               COUNT(*) AS attempts, SUM(success) AS hits
        FROM attempts WHERE phase IN ('fast','deep-pre','exec','verify')
        GROUP BY phase, detector ORDER BY phase, hits DESC
    """).fetchall()

    checkpoint_count = conn.execute("SELECT COUNT(*) FROM checkpoints").fetchone()[0]
    lesson_count = kconn.execute("SELECT COUNT(*) FROM lessons").fetchone()[0]

    # 失败画像：只有真实解题（solve 行）才进入归因口径；'learn' 导入行的失败
    # 不反映真实做题难度。语义类（semantic:*）才是可行动信号，过程类只作背景。
    error_rows = conn.execute(latest_cte + """
        SELECT a.error_class, COUNT(*) AS cnt, SUM(a.success) AS ok
        FROM attempts a JOIN ledger ld ON ld.id = a.challenge_id
        JOIN rowkind k ON k.name = ld.name
        WHERE k.kind = 'solve' AND COALESCE(a.error_class, '')
              NOT IN ('', 'ok')
        GROUP BY a.error_class ORDER BY cnt DESC LIMIT 12
    """).fetchall()

    mode_rows = conn.execute(latest_cte + """
        SELECT mode, COUNT(*) AS cnt FROM ledger ld
        JOIN rowkind k ON k.name = ld.name
        WHERE k.kind = 'solve' GROUP BY mode ORDER BY cnt DESC
    """).fetchall()

    rate = round(solved * 100 / max(total, 1))

    bycat = [{"cat": r["category"], "total": r["total"],
              "solved": r["solved"] or 0} for r in bycat_rows]
    challs = [{"id": r["id"], "name": r["name"], "cat": r["category"],
               "mode": r["mode"] or "", "solved": bool(r["solved"]),
               "flag": r["flag"] or "", "time": r["ts_str"] or "",
               "kind": r["kind"]
              } for r in chall_rows]
    lessons = [{"id": r["id"], "cat": r["category"], "tech": r["technique"],
                "src": r["when_to_use"], "snippet": (r["snippet"] or "")[:300],
                "time": r["ts_str"] or ""
               } for r in lesson_rows]
    detectors = [{"phase": r["phase"], "detector": r["detector"],
                  "attempts": r["attempts"], "hits": r["hits"] or 0
                 } for r in det_rows]
    errors = [{"class": ("semantic:" + r["error_class"])
               if r["error_class"] == "raw-echo"
               else (r["error_class"] or "unknown"),
               "count": r["cnt"], "ok": r["ok"] or 0
              } for r in error_rows]
    modes = [{"mode": r["mode"] or "unknown", "count": r["cnt"]} for r in mode_rows]

    # 领域→题型两级体系（evolve-20261201-01）：随看板下发，面板分类下拉按 domain 分组渲染——后续新领域（AI 安全/xxx）只需改 taxonomy.json，面板 自动出现，零前端代码。
    taxonomy_view = None
    try:
        from learn.writeup_learner import taxonomy_def as _tdf
        _td = _tdf()
        if _td["tax"] is not None:
            taxonomy_view = {
                "domains": {
                    d_id: {
                        "label": d.get("label") or {},
                        "categories": {
                            c_id: (c.get("label") or {})
                            for c_id, c in (d.get("categories") or {}).items()
                        },
                    }
                    for d_id, d in _td["tax"]["domains"].items()
                }
            }
    except ImportError:
        pass

    data_blob = {
        "meta": {"generated": _dt.datetime.now().strftime("%Y-%m-%d %H:%M")},
        "stats": {"total": total, "solved": solved, "rate": rate,
                  "checkpoints": checkpoint_count, "lessons": lesson_count,
                  "attempts": conn.execute(
                      "SELECT COUNT(*) FROM attempts").fetchone()[0],
                  "distinct": len(set(c["name"] for c in challs)),
                  "challs": len(challs)},
        "bycat": bycat, "modes": modes, "challs": challs,
        "lessons": lessons, "detectors": detectors, "errors": errors,
        "taxonomy": taxonomy_view,
    }
    conn.close()
    return data_blob


def do_dashboard(args, cfg):
    """Generate a self-contained interactive HTML dashboard from SQLite data."""
    data_blob = build_dashboard_data(cfg)
    if getattr(args, "as_json", False):
        sys.stdout.write(json.dumps(data_blob, ensure_ascii=False))
        return 0
    out_html = getattr(args, "out", None) or os.path.join(
        PROJECT_ROOT, "CTFPilot-解题看板.html")
    html = DASHBOARD_TEMPLATE.replace("__DATA_JSON__",
                                      json.dumps(data_blob, ensure_ascii=False))
    with open(out_html, "w", encoding="utf-8") as f:
        f.write(html)
    log("[dashboard] wrote %s (%d bytes)" % (out_html, len(html)))
    return 0


def do_catalog(args, cfg):
    """全库题目目录：服务端搜索、筛选、排序和分页，不暴露 flag 真值。"""
    try:
        blob = REF.catalog(
            cfg, query=args.query or "", category=args.category or "",
            status=args.status or "all", mode=args.mode or "",
            kind=args.kind or "solve", names=args.names or [],
            require_flag=bool(args.require_flag), sort=args.sort or "recent",
            limit=args.limit if args.limit is not None else 50,
            offset=args.offset or 0, names_only=bool(args.names_only))
        sys.stdout.write(json.dumps(blob, ensure_ascii=False))
        return 0
    except ValueError as e:
        log("[error] catalog: %s" % e)
        return 2


def do_drill(args, cfg):
    """未解题成果档案：plan → 每题 report → finish；只存产物指针，不存 flag。"""
    try:
        action = args.action or "status"
        if action == "plan":
            try:
                payload = json.loads(args.json_payload or "{}")
            except ValueError:
                raise ValueError("drill plan --json 不是合法 JSON")
            items = payload.get("items") if isinstance(payload, dict) else payload
            filters = payload.get("filters") if isinstance(payload, dict) else {}
            blob = REF.drill_plan(items, filters=filters or {}, cfg=cfg)
        elif action == "report":
            blob = REF.drill_report(args.archive or "", args.name or "",
                                    args.result or "", summary=args.summary or "",
                                    writeup=args.writeup or "", cfg=cfg)
        elif action == "finish":
            blob = REF.drill_finish(args.archive or "", note=args.note or "",
                                    abort=False, cfg=cfg)
        elif action == "abort":
            blob = REF.drill_finish(args.archive or "", note=args.note or "",
                                    abort=True, cfg=cfg)
        elif action in ("status", "list"):
            if args.archive:
                a = REF.drill_get(args.archive, cfg)
                blob = {"archive": a["id"], **REF.drill_summary(a), "detail": a}
            else:
                blob = REF.drill_list(limit=args.limit or 0, cfg=cfg)
        else:
            raise ValueError("未知 drill 动作：%s" % action)
        sys.stdout.write(json.dumps(blob, ensure_ascii=False))
        return 0
    except ValueError as e:
        log("[error] drill: %s" % e)
        return 2


def learning_status_data(name, writeup_path, cfg, ledger_flag=""):
    """Return the four-proof post-confirmation state without any writes."""
    name = str(name or "").strip()
    knowledge_cfg = (cfg or {}).get("knowledge", {})
    source_dir = str(knowledge_cfg.get("source_dir") or "").strip() or _knowledge_source_dir()[0]
    safe = writeup_learner._safe_filename(name)
    writeup = (os.path.abspath(writeup_path) if writeup_path
               else os.path.join(source_dir, safe + ".md"))
    writeup_ok = os.path.isfile(writeup) and not os.path.islink(writeup)

    db_path = os.environ.get("CTFPILOT_DB") or path_under_project(
        (cfg or {}).get("memory", {}).get("db_path", "memory/ledger.db"))
    ledger_ok = False
    lesson_count = 0
    tp = os.path.normcase(os.path.abspath(writeup))
    if os.path.isfile(db_path):
        import sqlite3
        from urllib.request import pathname2url
        uri = "file:" + pathname2url(os.path.abspath(db_path)) + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True)
        kuri = "file:" + pathname2url(
            os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(db_path)),
                                        "knowledge.db"))) + "?mode=ro"
        kconn = sqlite3.connect(kuri, uri=True)
        try:
            kconn.executescript("""
CREATE TABLE IF NOT EXISTS lessons (
    id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id INTEGER DEFAULT 0, ts REAL,
    category TEXT, technique TEXT, when_to_use TEXT, snippet TEXT DEFAULT '',
    tags TEXT DEFAULT '', hit_count INTEGER DEFAULT 0,
    success_count INTEGER DEFAULT 0, last_used REAL DEFAULT 0
);
""")
        except sqlite3.Error:
            pass
        try:
            sql = ("SELECT c.id, c.solved, ans.flag FROM challenges c "
                   "LEFT JOIN answers ans ON ans.challenge_id=c.id "
                   "WHERE c.name=? AND COALESCE(c.mode,'')<>'learn'")
            real = conn.execute(sql + " ORDER BY id DESC LIMIT 1", [name]).fetchone()
            ledger_ok = bool(real and real[1] and
                             (not ledger_flag or real[2] == ledger_flag))
            learn_rows = conn.execute(
                "SELECT id, dir_path FROM challenges WHERE name=? AND mode='learn'",
                ("writeup:" + name,)).fetchall()
            learn_ids = [r[0] for r in learn_rows
                         if r[1] and os.path.normcase(os.path.abspath(r[1])) == tp]
            if learn_ids:
                marks = ",".join("?" for _ in learn_ids)
                lesson_count = kconn.execute(
                    "SELECT COUNT(*) FROM lessons WHERE challenge_id IN (%s) "
                    "AND (COALESCE(snippet,'')<>'' OR COALESCE(tags,'')<>'')" % marks,
                    learn_ids).fetchone()[0] or 0
        finally:
            conn.close()

    sp = os.path.normcase(os.path.abspath(source_dir))
    indexable = tp.startswith(sp + os.sep)
    case_source = os.path.relpath(writeup, source_dir).replace("\\", "/") if indexable else ""
    case_indexed = False
    if indexable and writeup_ok:
        cases_path = str(knowledge_cfg.get("cases_path") or "").strip() or path_under_project(
            os.path.join("skills", "knowledge", "cases.jsonl"))
        if os.path.isfile(cases_path):
            with open(cases_path, "r", encoding="utf-8") as f:
                for line in f:
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue
                    if str(row.get("source") or "").replace("\\", "/") == case_source:
                        case_indexed = True
                        break

    learned = lesson_count > 0
    checks = {"ledger": ledger_ok, "writeup": writeup_ok,
              "learned": learned, "case_indexed": case_indexed}
    if not writeup_ok:
        next_action = "writeup-pending"
    elif not learned:
        next_action = "learn-pending"
    elif not indexable:
        next_action = "outside-source"
    elif not case_indexed:
        next_action = "rebuild-pending"
    elif not ledger_ok:
        next_action = "record-pending"
    else:
        next_action = "ready"
    ready = all(checks.values())
    return {
        "schema_version": 1, "name": name, "status": "ready" if ready else "partial",
        "next_action": next_action, "checks": checks,
        "recall_ready": learned, "lesson_count": lesson_count,
        "writeup_path": writeup, "knowledge_source": source_dir,
        "indexable": indexable, "case_source": case_source,
    }


def do_learning_status(args, cfg):
    """Print the read-only four-proof state; never expose flag/body content."""
    value = learning_status_data(args.name, getattr(args, "writeup", ""), cfg,
                                 getattr(args, "flag", "") or "")
    sys.stdout.write(json.dumps(value, ensure_ascii=False))
    return 0


def do_record_win(args, cfg):
    """Record a user-confirmed solve into the trajectory store."""
    name = args.name
    category = args.category
    flag = args.flag
    if not name or not flag:
        log("[error] record-win requires --name and --flag")
        return 2
    if category is None:
        log("[error] record-win requires --category")
        return 2
    store = get_stores(cfg)
    chall_dir = os.path.abspath(args.dir) if args.dir else name
    outcome = store.record_confirmed_win(
        name, category, chall_dir, args.mode or "manual",
        (args.summary or "confirmed via human gate")[:500], flag)
    if outcome["status"] == "already":
        log("[result] RECORD-WIN: %s (%s) — ALREADY-RECORDED, no duplicate" %
            (name, category))
    else:
        log("[result] RECORD-WIN: %s (%s) — flag %s" % (name, category, flag))
    return 0


def do_dedup_diff(args, cfg):
    """[evolve-20261117-17] Read-only preview of the dedup-index self-heal (core.dedup.self_heal_diff): what a load_index() rebuild WOULD change right now -- per-section added/purged/kept counts, schema drift, carried ..."""
    from core import dedup as D
    rep = D.self_heal_diff(force=bool(getattr(args, "force", False)))
    log("[dedup-diff] %s" % json.dumps(rep, ensure_ascii=False, sort_keys=True))
    return 0


def do_account_model(args, cfg):
    """Account a model-channel (agent) solve into the trajectory store."""
    d = getattr(args, "dir", None)
    if not d or not os.path.isdir(d):
        log("[error] account-model needs an existing challenge dir")
        return 2
    name = getattr(args, "name", None) or os.path.basename(
        os.path.abspath(d.rstrip("\\/")))
    sidecar_path = os.path.join(d, "_ctfpilot_model_result.json")
    sc = {}
    if os.path.exists(sidecar_path):
        try:
            with open(sidecar_path, "r", encoding="utf-8") as f:
                sc = json.load(f)
            if not isinstance(sc, dict):
                sc = {}
        except (OSError, ValueError):
            log("[warn] sidecar unreadable, using CLI args only")
            sc = {}
    flag = getattr(args, "flag", None) or str(sc.get("flag") or "")
    solved = bool(flag) or bool(sc.get("solved"))
    if solved and not flag:
        log("[error] account-model: solved requires a flag")
        return 2
    t_val = getattr(args, "time_s", None)
    if t_val is None:
        t_val = sc.get("time_seconds")
    try:
        time_s = float(t_val or 0.0)
    except (TypeError, ValueError):
        time_s = 0.0
    c_val = getattr(args, "cost_tokens", None)
    if c_val is None:
        c_val = sc.get("cost_tokens")
    try:
        cost_tokens = int(c_val or 0)
    except (TypeError, ValueError):
        cost_tokens = 0
    category = getattr(args, "category", None) or sc.get("category") or "misc"
    summary = getattr(args, "summary", None) or sc.get("summary") or ""
    dead_ends = []
    for de in (getattr(args, "dead_end", None) or []):
        parts = str(de).split(":", 2)
        try:
            dt = float(parts[1]) if len(parts) > 1 else 0.0
        except ValueError:
            dt = 0.0
        dead_ends.append({"tool": parts[0] or "unknown", "time_seconds": dt,
                          "note": parts[2] if len(parts) > 2 else ""})
    for de in (sc.get("dead_ends") or []):
        if isinstance(de, dict) and de.get("tool"):
            try:
                dt = float(de.get("time_seconds") or 0.0)
            except (TypeError, ValueError):
                dt = 0.0
            try:
                dc = int(de.get("cost_tokens") or 0)
            except (TypeError, ValueError):
                dc = 0
            dead_ends.append({"tool": str(de.get("tool")), "time_seconds": dt,
                              "cost_tokens": dc,
                              "note": str(de.get("note") or "")})
    if not solved and not dead_ends:
        log("[error] account-model: nothing to account (no flag, no dead ends)")
        return 2
    store = get_stores(cfg)
    prior = store.prior_attempt(name)
    if solved and prior and prior.get("solved") and prior.get("flag") == flag:
        log("[account-model] skip: %s already solved+accounted with same flag" % name)
        return 3
    if not solved and prior:
        log("[account-model] skip: unsolved model round for %s, prior row exists" % name)
        return 3
    dead_txt = ", ".join("%s %gs" % (x["tool"], x["time_seconds"]) for x in dead_ends)
    row_summary = "model-channel %s in %.1fs%s" % (
        "solved" if solved else "unsolved", time_s,
        ("; dead-ends: " + dead_txt) if dead_txt else "")
    if summary:
        row_summary = "%s | %s" % (row_summary, summary)
    cid = store.new_challenge(name, category, os.path.abspath(d),
                              "model-channel", row_summary[:500])
    if solved:
        store.log_attempt(cid, "model", "model-channel",
                          "model-channel solved in %.1fs: %s" % (time_s, summary),
                          True, flag, cost_tokens=cost_tokens)
        store.finish_challenge(cid, True, flag)
        store.add_lesson(cid, category, "model-channel",
                         "worked on '%s' (model-channel solved, %.1fs)" % (name, time_s),
                         "", authority="solve")
        store.bump_success(category, "model-channel")
    else:
        store.finish_challenge(cid, False, "")
    for de in dead_ends:
        store.log_attempt(cid, "model", de["tool"],
                          "dead-end after %.1fs: %s" % (de["time_seconds"], de["note"]),
                          False, error_class="semantic:dead-end",
                          cost_tokens=de.get("cost_tokens", 0))
    merged = {"name": name, "category": category, "solved": bool(solved),
              "flag": flag, "time_seconds": time_s, "cost_tokens": cost_tokens,
              "mode": "model-channel",
              "summary": summary, "dead_ends": dead_ends,
              "accounted_at": time.time()}
    try:
        with open(sidecar_path, "w", encoding="utf-8") as f:
            json.dump(merged, f, ensure_ascii=False, indent=1)
    except OSError:
        pass
    log("[account-model] name=%s solved=%s time=%.1f cost=%d dead_ends=%d" %
        (name, str(bool(solved)).lower(), time_s, cost_tokens, len(dead_ends)))
    return 0


def do_adjudicate(args, cfg):
    """Write a JSON-safe adjudication block into a challenge's result file."""
    d = getattr(args, "dir", None)
    if not d or not os.path.isdir(d):
        log("[error] adjudicate needs an existing challenge dir")
        return 2
    rpath = os.path.join(d, "_ctfpilot_result.json")
    if not os.path.exists(rpath):
        log("[error] adjudicate: %s not found (solve --json writes it)" % rpath)
        return 2
    try:
        with open(rpath, "r", encoding="utf-8") as f:
            data = json.load(f)
    except ValueError as e:
        log("[error] adjudicate: result file is not valid JSON (%s); repair "
            "it manually first -- this tool never touches a corrupt file "
            "(evolve-20261117-05)" % e)
        return 2
    if not isinstance(data, dict):
        log("[error] adjudicate: result file must hold a JSON object")
        return 2
    true_status = getattr(args, "true_status", None) or ""
    reason = getattr(args, "reason", None) or ""
    if not true_status or not reason:
        log("[error] adjudicate: --true-status and --reason are required")
        return 2
    set_solved = getattr(args, "set_solved", None)
    set_flag = getattr(args, "set_flag", None)
    if set_solved is not None and set_solved not in ("0", "1"):
        log("[error] adjudicate: --set-solved expects 0 or 1")
        return 2
    block = data.get("adjudication")
    if not isinstance(block, dict):
        block = {}
    # retraction semantics per the live precedent: flipping solved 1->0
    # retracts; --set-solved 1 is an explicit confirmation
    block["retracted"] = set_solved != "1"
    block["adjudicated_by"] = (getattr(args, "by", None) or
                               "ctfpilot adjudicate %s" %
                               time.strftime("%Y-%m-%d %H:%M:%S"))
    block["true_status"] = true_status
    block["reason"] = reason
    # originals: auto-captured from the pre-mutation top level unless
    # explicitly overridden (the rsi-066 precedent passed them explicitly)
    orig_solved = getattr(args, "original_solved", None)
    orig_flag = getattr(args, "original_flag", None)
    if set_solved is not None or set_flag is not None:
        if orig_solved is None:
            orig_solved = "1" if data.get("solved") else "0"
        if orig_flag is None:
            orig_flag = "" if data.get("flag") is None else str(data.get("flag"))
    if orig_solved is not None:
        try:
            block["original_solved"] = int(orig_solved)
        except (TypeError, ValueError):
            block["original_solved"] = 0
    if orig_flag is not None:
        block["original_flag"] = str(orig_flag)
    for kv in (getattr(args, "field", None) or []):
        if "=" not in str(kv):
            log("[error] adjudicate: --field expects key=value, got %r" % kv)
            return 2
        k, v = str(kv).split("=", 1)
        block[k] = v
    if set_solved is not None:
        data["solved"] = bool(int(set_solved))
    if set_flag is not None:
        data["flag"] = str(set_flag)
    data["adjudication"] = block
    # byte-faithful backup of the pre-adjudication state (the _ctfpilot*
    # prefix keeps it out of future bench pulls)
    bpath = os.path.join(d, "_ctfpilot_result.pre-adjudicate-%s.json" %
                         time.strftime("%Y%m%d-%H%M%S"))
    shutil.copyfile(rpath, bpath)
    # the single json.dumps write path: repr-style escapes can never appear
    with open(rpath, "w", encoding="utf-8") as f:
        f.write(json.dumps(data, ensure_ascii=True, indent=2) + "\n")
    # verify after commit (rsi-071 finding (e): never claim success without
    # re-parsing the written bytes)
    try:
        with open(rpath, "r", encoding="utf-8") as f:
            json.load(f)
    except ValueError as e:
        log("[error] adjudicate: readback failed (%s); pre-adjudication "
            "backup kept at %s" % (e, bpath))
        return 2
    log("[adjudicate] %s true_status=%s backup=%s" %
        (rpath, true_status, os.path.basename(bpath)))
    return 0


def _trailing_adjudication_defect(summary):
    """Return (line, error) when the summary's LAST non-empty line opens an adjudication block that does not parse; (None, None) when the tail is safe to append to."""
    lines = [ln for ln in str(summary or "").splitlines() if ln.strip()]
    if not lines:
        return None, None
    last = lines[-1].strip()
    if not last.startswith('{"adjudication"'):
        return None, None
    try:
        parsed = json.loads(last)
    except ValueError as e:
        return last, "json parse failed: %s" % e
    if not isinstance(parsed, dict) or \
            not isinstance(parsed.get("adjudication"), dict):
        return last, "adjudication value is not a JSON object"
    return None, None


def do_adjudicate_db(args, cfg):
    """Adjudicate a production DB row that no result file can reach."""
    import sqlite3
    import hashlib
    row_id = getattr(args, "db_row", None)
    if row_id is None:
        log("[error] adjudicate-db needs --db-row <id>")
        return 2
    true_status = getattr(args, "true_status", None) or ""
    reason = getattr(args, "reason", None) or ""
    if not true_status or not reason:
        log("[error] adjudicate-db: --true-status and --reason are required")
        return 2
    set_solved = getattr(args, "set_solved", None)
    if set_solved is not None and set_solved not in ("0", "1"):
        log("[error] adjudicate-db: --set-solved expects 0 or 1")
        return 2
    db_path = os.environ.get("CTFPILOT_DB") or \
        path_under_project(cfg["memory"]["db_path"])
    if not os.path.exists(db_path):
        log("[error] adjudicate-db: db not found (%s)" % db_path)
        return 2
    # autocommit mode: the surgery below drives its own explicit single transaction (BEGIN IMMEDIATE ..
    conn = sqlite3.connect(db_path, isolation_level=None)
    try:
        try:
            row = conn.execute(
                "SELECT c.id, c.solved, ans.flag, c.summary FROM challenges c "
                "LEFT JOIN answers ans ON ans.challenge_id=c.id WHERE c.id=?",
                (row_id,)).fetchone()
        except sqlite3.OperationalError:
            row = conn.execute(
                "SELECT id, solved, flag, summary FROM challenges WHERE id=?",
                (row_id,)).fetchone()
        if row is None:
            log("[error] adjudicate-db: no challenges row with id=%s" % row_id)
            return 2
        _rid, orig_solved, orig_flag, summary = row
        summary = "" if summary is None else str(summary)
        # (0) pre-op summary sanity [evolve-20261117-23]: the dir face refuses a corrupt result file; parity means refusing a summary whose trailing block is already unparseable BEFORE any checkpoint/backup/UPDATE -- never bury ...
        _bad_tail, _bad_err = _trailing_adjudication_defect(summary)
        if _bad_tail is not None:
            log("[error] adjudicate-db: summary's trailing adjudication "
                "block is corrupt (%s); refusing before backup/UPDATE -- "
                "repair row %s's summary manually first"
                % (_bad_err, row_id))
            return 2
        # validate --field specs before any side effect (no stray backup on refusal)
        block = {}
        for kv in (getattr(args, "field", None) or []):
            if "=" not in str(kv):
                log("[error] adjudicate-db: --field expects key=value, "
                    "got %r" % kv)
                return 2
            k, v = str(kv).split("=", 1)
            block[k] = v
        # (1) WAL checkpoint(TRUNCATE): the backup must be a complete,
        #     self-consistent snapshot, not a main-file-plus-WAL pair
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        # (2) byte-faithful whole-file backup next to the DB, persistent
        #     (rsi-084: snapshots parked in .temp/ do not survive sweeps)
        bname = "trajectories.pre-adjuddb-%s-%s.sqlite" % (
            row_id, time.strftime("%Y%m%d-%H%M%S"))
        bpath = os.path.join(os.path.dirname(os.path.abspath(db_path)), bname)
        shutil.copyfile(db_path, bpath)
        with open(bpath, "rb") as f:
            bsha = hashlib.sha256(f.read()).hexdigest()
        # block content: same shape as the dir face; every value through the stdlib JSON encoder (repr-style escapes can never appear -- the rsi-066 / evolve-20261117-05 lesson)
        block["true_status"] = true_status
        block["reason"] = reason
        block["original_solved"] = int(orig_solved or 0)
        block["original_flag"] = "" if orig_flag is None else str(orig_flag)
        block["adjudicated_by"] = (getattr(args, "by", None) or
                                   "ctfpilot adjudicate-db %s" %
                                   time.strftime("%Y-%m-%d %H:%M:%S"))
        # compact one-line encoding: byte-format matches the rsi-086 hand
        # surgery block already in production (verify rfinds this shape)
        suffix = json.dumps({"adjudication": block}, ensure_ascii=False)
        new_summary = (summary.rstrip() + "\n" + suffix) if summary.strip() \
            else suffix
        # (3) single-transaction UPDATE of exactly this row
        conn.execute("BEGIN IMMEDIATE")
        if set_solved is not None:
            conn.execute("UPDATE challenges SET solved=? WHERE id=?",
                         (int(set_solved), row_id))
            if set_solved == "0":
                # flipping to unsolved retracts the controlled answer too
                # (legacy-shaped DBs without answers table are tolerated)
                try:
                    conn.execute("DELETE FROM answers WHERE challenge_id=?",
                                 (row_id,))
                except sqlite3.OperationalError:
                    pass
        if getattr(args, "set_flag", None) is not None:
            # answers is the controlled surface; legacy-shaped DBs (older
            # selftest fixtures) may lack it — ensure before writing.
            conn.execute(
                "CREATE TABLE IF NOT EXISTS answers ("
                "challenge_id INTEGER PRIMARY KEY, flag TEXT NOT NULL, "
                "verified_at REAL, source TEXT DEFAULT '')")
            if str(args.set_flag) == "":
                # empty flag = retraction: clear the controlled answer AND the
                # legacy challenges.flag column (legacy-shaped DBs)
                try:
                    conn.execute("DELETE FROM answers WHERE challenge_id=?",
                                 (row_id,))
                except sqlite3.OperationalError:
                    pass
                try:
                    conn.execute("UPDATE challenges SET flag='' WHERE id=?",
                                 (row_id,))
                except sqlite3.OperationalError:
                    pass
            else:
                conn.execute("INSERT OR REPLACE INTO answers(challenge_id, flag, "
                             "verified_at, source) VALUES(?,?,?,?)",
                             (row_id, str(args.set_flag), time.time(),
                              "adjudicate-db"))
        conn.execute("UPDATE challenges SET summary=? WHERE id=?",
                     (new_summary, row_id))
        conn.execute("COMMIT")
        # (4) verify after commit: re-read the row, re-parse the block
        try:
            row2 = conn.execute(
                "SELECT c.solved, ans.flag, c.summary FROM challenges c "
                "LEFT JOIN answers ans ON ans.challenge_id=c.id WHERE c.id=?",
                (row_id,)).fetchone()
        except sqlite3.OperationalError:
            row2 = conn.execute(
                "SELECT solved, flag, summary FROM challenges WHERE id=?",
                (row_id,)).fetchone()
        if row2 is None:
            log("[error] adjudicate-db: row %s vanished after commit; "
                "pre-surgery backup kept at %s" % (row_id, bpath))
            return 2
        if set_solved is not None and int(row2[0]) != int(set_solved):
            log("[error] adjudicate-db: verify failed (solved); backup=%s"
                % bpath)
            return 2
        if getattr(args, "set_flag", None) is not None and \
                str(row2[1] or "") != str(args.set_flag):
            log("[error] adjudicate-db: verify failed (flag); backup=%s"
                % bpath)
            return 2
        tail = str(row2[2] or "")
        mpos = tail.rfind('{"adjudication"')
        if mpos < 0:
            log("[error] adjudicate-db: verify failed (no block); "
                "backup=%s" % bpath)
            return 2
        try:
            parsed = json.loads(tail[mpos:])
            if parsed.get("adjudication", {}).get("true_status") \
                    != true_status:
                raise ValueError("true_status mismatch")
        except ValueError as e:
            log("[error] adjudicate-db: verify failed (block parse: %s); "
                "backup=%s" % (e, bpath))
            return 2
        log("[adjudicate-db] row=%s true_status=%s solved=%s flag_set=%s "
            "backup=%s sha256=%s" %
            (row_id, true_status, row2[0],
             "yes" if getattr(args, "set_flag", None) is not None else "no",
             bname, bsha))
        return 0
    finally:
        conn.close()


def do_challenge_detail(args, cfg):
    """One challenge's full ledger record: metadata + attempt timeline + its lessons.
    JSON to stdout so the sidebar detail page can render it verbatim (no logs mixed in)."""
    import sqlite3
    import datetime as _dt
    db_path = os.environ.get("CTFPILOT_DB") or path_under_project(cfg["memory"]["db_path"])
    conn, kconn = _open_ledger_knowledge(db_path)
    conn.row_factory = sqlite3.Row

    row = None
    if getattr(args, "id", None):
        row = conn.execute(
            "SELECT c.*, ans.flag FROM challenges c "
            "LEFT JOIN answers ans ON ans.challenge_id=c.id WHERE c.id=?",
            (int(args.id),)).fetchone()
    if row is None and getattr(args, "name", None):
        cand = conn.execute(
            "SELECT c.*, ans.flag FROM challenges c "
            "LEFT JOIN answers ans ON ans.challenge_id=c.id "
            "WHERE c.name=? ORDER BY c.id DESC",
            (str(args.name),)).fetchall()
        if cand:
            row = cand[0]
    if row is None:
        log("[error] challenge not found (pass --id N or --name NAME)")
        return 2

    cid = row["id"]
    att_rows = conn.execute("""
        SELECT phase, detector, detail, success, flag, error_class,
               datetime(ts,'unixepoch','localtime') AS ts_str
        FROM attempts WHERE challenge_id=? ORDER BY ts ASC""",
                            (cid,)).fetchall()
    les_rows = kconn.execute("""
        SELECT technique, when_to_use, snippet, tags,
               datetime(ts,'unixepoch','localtime') AS ts_str
        FROM lessons WHERE challenge_id=? ORDER BY ts ASC""",
                             (cid,)).fetchall()

    ca = row["created_at"]
    created_str = ""
    try:
        created_str = _dt.datetime.fromtimestamp(float(ca)).strftime("%Y-%m-%d %H:%M:%S")
    except (TypeError, ValueError, OSError):
        created_str = str(ca) if ca else ""

    record = {
        "id": cid,
        "name": row["name"],
        "category": row["category"],
        "mode": row["mode"] or "",
        "solved": bool(row["solved"]),
        "flag": row["flag"] or "",
        "summary": row["summary"] or "",
        "created_at": created_str,
        "attempts": [
            {"phase": r["phase"] or "", "detector": r["detector"] or "",
             "detail": r["detail"] or "", "success": bool(r["success"]),
             "flag": r["flag"] or "", "error_class": r["error_class"] or "",
             "time": r["ts_str"] or ""}
            for r in att_rows
        ],
        "lessons": [
            {"tech": r["technique"] or "", "src": r["when_to_use"] or "",
             "snippet": (r["snippet"] or "")[:300], "tags": r["tags"] or "",
             "time": r["ts_str"] or ""}
            for r in les_rows
        ],
        "attempt_count": len(att_rows),
    }
    sys.stdout.write(json.dumps(record, ensure_ascii=False))
    return 0


def _writeup_for_lesson(cfg, when_to_use):
    """Parse the writeup title in a when_to_use/src field and locate the local body file."""
    m = re.search(r"recall from writeup '((?:[^']|\\')+)'", when_to_use or "")
    if not m:
        return "", None
    title = m.group(1)
    wu_dir = path_under_project(os.path.join("writeups"))
    cand = os.path.join(wu_dir, title + ".md")
    if os.path.isfile(cand):
        return title, os.path.abspath(cand)
    # Date directory distribution (writeups/2026-11-17/xxx.md): title basename is only
    # the last segment after splitting on '/', so search across date directories.
    base = os.path.basename(title)
    try:
        for entry in sorted(os.listdir(wu_dir)):
            p = os.path.join(wu_dir, entry, base + ".md")
            if os.path.isfile(p):
                return title, os.path.abspath(p)
    except OSError:
        pass
    return title, None


def do_lesson_detail(args, cfg):
    """Full entry for a single lesson card: all library fields + linked challenge + writeup body."""
    import sqlite3
    import datetime as _dt
    db_path = os.environ.get("CTFPILOT_DB") or path_under_project(cfg["memory"]["db_path"])
    kconn = sqlite3.connect(
        os.path.join(os.path.dirname(os.path.abspath(db_path)), "knowledge.db"))
    kconn.row_factory = sqlite3.Row
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    row = kconn.execute("""
        SELECT l.id, l.category, l.technique, l.when_to_use, l.snippet, l.tags,
               l.hit_count, l.success_count, l.last_used, l.challenge_id,
               datetime(l.ts, 'unixepoch', 'localtime') AS ts_str
        FROM lessons l WHERE l.id = ?""", (int(args.id),)).fetchone()
    if row is not None:
        crow = conn.execute(
            "SELECT name, solved, mode FROM challenges WHERE id=?",
            (row["challenge_id"],)).fetchone()
        if crow is not None:
            row = {k: row[k] for k in row.keys()}
            row["chall_name"] = crow[0]
            row["chall_solved"] = crow[1]
            row["chall_mode"] = crow[2]
    if row is None:
        log("[error] lesson not found (pass --id N; see dashboard lessons[].id)")
        return 2

    def _ts(v):
        try:
            f = float(v or 0)
            return _dt.datetime.fromtimestamp(f).strftime("%Y-%m-%d %H:%M:%S") if f > 0 else ""
        except (TypeError, ValueError, OSError):
            return ""

    writeup = {"title": "", "path": None, "bytes": 0, "body": None}
    title, wu_path = _writeup_for_lesson(cfg, row["when_to_use"] or "")
    writeup["title"] = title
    if title:
        if wu_path:
            writeup["path"] = wu_path
            try:
                with open(wu_path, "r", encoding="utf-8", errors="replace") as f:
                    body = f.read(32768)
                writeup["bytes"] = os.path.getsize(wu_path)
                writeup["body"] = body
            except OSError:
                writeup["path"] = None

    record = {
        "id": row["id"],
        "cat": row["category"] or "",
        "tech": row["technique"] or "",
        "when_to_use": row["when_to_use"] or "",
        "snippet": row["snippet"] or "",
        "tags": row["tags"] or "",
        "hit_count": int(row["hit_count"] or 0),
        "success_count": int(row["success_count"] or 0),
        "last_used": _ts(row["last_used"]),
        "time": row["ts_str"] or "",
        "challenge": {"id": row["challenge_id"], "name": row["chall_name"] or "",
                      "solved": bool(row["chall_solved"]), "mode": row["chall_mode"] or ""}
                     if row["challenge_id"] else None,
        "writeup": writeup,
    }
    sys.stdout.write(json.dumps(record, ensure_ascii=False))
    return 0


def do_eval_suite(args, cfg):
    """Full-metrics regression gate with an isolated smoke ledger."""
    import evidence as E
    manifest = E.build_manifest(
        PROJECT_ROOT, ["tests/challs"],
        ["ctfpilot.py", "metrics.py", "evidence.py",
         "redrill.py", "ablation.py", "taxonomy.json", "config.json",
         "core", "fastpath", "deep", "learn", "memory/trajstore.py",
         "knowledge.py", "rsi.py", "arena.py", "research.py"],
        cfg)
    log("[eval-suite] evidence benchmark=%s run=%s" %
        (manifest["benchmark_id"][:12], manifest["manifest_id"][:12]))
    previous_db = os.environ.get("CTFPILOT_DB")
    prod_db = previous_db or path_under_project(cfg["memory"]["db_path"])
    tmp_db = os.path.join(PROJECT_ROOT, ".temp", "evalsuite.sqlite")
    base_path = path_under_project(
        os.path.join("skills", "knowledge", "metrics-baseline.json"))
    hist = path_under_project(
        os.path.join("skills", "knowledge", "metrics-history.jsonl"))
    try:
        os.makedirs(os.path.dirname(tmp_db), exist_ok=True)
        if os.path.exists(tmp_db):
            os.remove(tmp_db)
        os.environ["CTFPILOT_DB"] = tmp_db
        log("[eval-suite] isolated memory db: %s" % tmp_db)
        base = os.path.join(PROJECT_ROOT, "tests", "challs")
        results = []
        for name in sorted(os.listdir(base)):
            d = os.path.join(base, name)
            if not os.path.isdir(d):
                continue
            log("==== eval-suite: %s ====" % name)
            rc = do_solve(_NS(dir=d, mode="auto", brain="mock", name=name,
                              flag_regex=None, write_trace=False), cfg)
            results.append((name, rc == 0))
        ok = sum(1 for _n, s in results if s)
        smoke = {"total": len(results),
                 "pass_rate": round(ok / max(len(results), 1), 4)}
        log("[eval-suite] smoke set: %d/%d solved" % (ok, len(results)))

        # Retrieval reads the production knowledge source, not the smoke DB.
        kstats_path = path_under_project(
            os.path.join("skills", "knowledge", "stats.json"))
        knowledge = {}
        try:
            with open(kstats_path, "r", encoding="utf-8") as f:
                knowledge = json.load(f)
        except (OSError, ValueError):
            pass
        retrieval = None
        try:
            from knowledge import load_cases, eval_retrieval
            cases = load_cases(path_under_project("skills"))
            wdir = knowledge.get("writeups_dir") or ""
            if cases and wdir and os.path.isdir(wdir):
                res = eval_retrieval(cases, wdir, per_item=True)
                retrieval = {"top1": res["signal"]["top1"],
                             "top3": res["signal"]["top3"],
                             "mrr": res["signal"]["mrr"],
                             "evaluable": res["evaluable"],
                             "cohort": res["cohort"],
                             "per_item": res["per_item"]}
        except Exception as e:
            log("[eval-suite] retrieval eval skipped: %s" % e)

        snap = M.compute_metrics(tmp_db, knowledge=knowledge, smoke=smoke)
        snap["evidence"] = manifest
        if retrieval:
            snap["retrieval"] = retrieval
        # Capture production before CTFPILOT_DB was redirected; never confuse the isolated smoke store with the production trajectory store.
        if os.path.exists(prod_db):
            snap_prod = M.compute_metrics(prod_db, knowledge=knowledge)
        else:
            snap_prod = {"available": False, "error": "database not found",
                         "path": os.path.abspath(prod_db)}
            log("[eval-suite] production snapshot unavailable: database not "
                "found: %s" % os.path.abspath(prod_db))

        bl = None
        regression_compared = False
        baseline_initialized = False
        verdict = {"passed": True, "checks": []}
        if os.path.exists(base_path):
            with open(base_path, "r", encoding="utf-8") as f:
                bl = json.load(f)
            verdict = M.gate_metrics(snap, bl)
            regression_compared = True
            log("baseline : %s" % (time.strftime(
                "%Y-%m-%d %H:%M:%S",
                time.localtime(bl.get("_saved_ts") or 0))
                if bl.get("_saved_ts") else "unknown"))
        elif not args.save_baseline:
            verdict = {"passed": False, "checks": [{
                "metric": "metrics_baseline", "base": None, "now": None,
                "ok": False,
                "note": "no baseline; use --save-baseline to initialize explicitly"}]}
            log("[eval-suite] BASELINE: MISSING; ordinary comparison cannot pass")
        integrity_errors = E.verify_manifest(PROJECT_ROOT, manifest,
                                             check_code=True)
        for problem in integrity_errors:
            verdict["checks"].append({"metric": "run_integrity", "ok": False,
                                      "note": problem})
        if integrity_errors:
            verdict["passed"] = False
        for c in verdict["checks"]:
            mark = "ok" if c["ok"] else "REGRESSION"
            suffix = "" if c["ok"] and c["metric"] != "retrieval_cohort" \
                else " " + (c.get("note") or "")
            log("  %-22s base=%s now=%s delta=%s %s%s" %
                (c["metric"], c.get("base"), c.get("now"), c.get("delta"),
                 mark if not c["ok"] else "", suffix))
        for warning in verdict.get("warnings", []):
            log("  %-22s %s" % (warning["metric"], warning["note"]))

        if args.save_baseline:
            out = dict(snap)
            out["_saved_ts"] = int(time.time())
            out["smoke_total"] = smoke["total"]
            os.makedirs(os.path.dirname(base_path), exist_ok=True)
            with open(base_path, "w", encoding="utf-8") as f:
                json.dump(out, f, ensure_ascii=False, indent=2)
            with open(base_path, "r", encoding="utf-8") as f:
                readback = json.load(f)
            if readback != out:
                raise ValueError("metrics baseline readback mismatch: %s" % base_path)
            if bl is None:
                baseline_initialized = True
                log("[eval-suite] BASELINE: INITIALIZED and read back: %s" %
                    base_path)
            else:
                log("[eval-suite] baseline saved and read back: %s" % base_path)

        # Initialization is also a historical event; never omit its evidence.
        M.snapshot_history_append({
            "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
            "smoke": smoke,
            "snapshot": snap,
            "production_snapshot": snap_prod,
            "verdict": verdict,
            "baseline_initialized": baseline_initialized,
            "regression_compared": regression_compared,
        }, hist)
        evidence_out = getattr(args, "evidence_out", None)
        if evidence_out:
            record = E.write_run_record(evidence_out, manifest, snap, verdict)
            log("[eval-suite] evidence record: %s (id=%s)" %
                (os.path.abspath(evidence_out), record["record_id"][:12]))
        log("[eval-suite] RESULT: %s" % ("PASS" if verdict["passed"] else
            "FAIL (gate not satisfied)"))
        return 0 if verdict["passed"] else 1
    finally:
        if previous_db is None:
            os.environ.pop("CTFPILOT_DB", None)
        else:
            os.environ["CTFPILOT_DB"] = previous_db


def do_evidence_verify(args, cfg):
    """Verify a run record, optionally without comparing the live worktree."""
    import evidence as E
    path = os.path.abspath(args.record)
    try:
        record = E.load_run_record(path, require_pass=True)
    except OSError as e:
        log("[evidence-verify][error] cannot read record: %s" % e)
        return 2
    except (TypeError, ValueError) as e:
        log("[evidence-verify][error] %s" % e)
        log("[evidence-verify] RESULT: FAIL")
        return 1
    manifest = record["manifest"]
    log("[evidence-verify] record=%s benchmark=%s run=%s mode=%s" %
        (record["record_id"][:12], manifest["benchmark_id"][:12],
         manifest["manifest_id"][:12],
         "hash-only" if args.hash_only else "current-tree"))
    problems = [] if args.hash_only else E.verify_manifest(
        PROJECT_ROOT, manifest, check_code=True)
    for problem in problems:
        log("[evidence-verify] FAIL: %s" % problem)
    passed = not problems
    log("[evidence-verify] RESULT: %s" % ("PASS" if passed else "FAIL"))
    return 0 if passed else 1


def do_rsi(args, cfg):
    """RSI self-improvement loop. Engine proposes; human + eval-suite admit."""
    action = getattr(args, "action", None) or "cycle"
    if action == "cycle":
        return 0 if R.cycle(cfg=cfg) is not None else 1
    if action == "list":
        rows = R.list_proposals(status=getattr(args, "status", None),
                                limit=int(getattr(args, "limit", 50) or 50))
        log("== rsi proposals (%d) ==" % len(rows))
        for p in rows:
            log("- [%s] %s | %s -> %s | %s" %
                (p.get("id"), p.get("type"), p.get("target"),
                 p.get("status"), str(p.get("why"))[:120]))
        return 0
    pid = getattr(args, "pid", None)
    if not pid:
        log("[error] rsi %s needs a proposal id (see: rsi list)" % action)
        return 2
    note = getattr(args, "note", "") or ""
    # [evolve-20261117-10] adoption now carries chain payload explicitly: --chain-json holds the winner/rollback/evidence fields for the version-chain line; transition() commits ledger+chain together.
    chain_fields = None
    cj = getattr(args, "chain_json", None)
    if cj:
        try:
            chain_fields = json.loads(cj)
        except ValueError:
            log("[error] --chain-json is not valid JSON")
            return 2
        if not isinstance(chain_fields, dict):
            log("[error] --chain-json must be a JSON object")
            return 2
    # CLI verbs are approve/reject/adopt; the ledger state machine stores past-tense statuses (approved/rejected/adopted).
    transition_action = {"approve": "approved", "reject": "rejected",
                         "adopt": "adopted"}.get(action, action)
    # [evolve-20261117-16] resolve snapshot inputs once, absolute; the transition() guard raises BEFORE any ledger/chain write when the rollback text claims a sha256 that matches nothing on disk.
    cand = getattr(args, "candidate_files_cli", None) or None
    inc = getattr(args, "incumbent_files_cli", None) or None
    cand = [os.path.abspath(x) for x in cand] if cand else None
    inc = [os.path.abspath(x) for x in inc] if inc else None
    hit = R.transition(pid, transition_action, note=note,
                       chain_fields=chain_fields,
                       candidate_files=cand, incumbent_files=inc)
    if hit is None:
        log("[error] no such proposal: %s" % pid)
        return 2
    if transition_action == "adopted":
        ce = hit.get("chain_entry")
        if ce:
            log("[rsi] ADOPTED %s -> version-chain entry %d (%s)" %
                (pid, ce, R.chain_path()))
        else:
            log("[rsi] ADOPTED %s (chain line already present; "
                "ledger history only)" % pid)
        if cand or inc:
            log("      snapshots: %d candidate / %d incumbent under %s" %
                (len(cand or []), len(inc or []),
                 os.path.join(R.SNAPSHOTS_REL, pid)))
        log("      following eval-suite run is MANDATORY:")
        log("      python -X utf8 ctfpilot.py eval-suite")
    else:
        log("[rsi] %s: %s (%s)" % (transition_action, pid, hit.get("target")))
    return 0


def do_arena(args, cfg):
    """Arena practice bank. Training ledger stays separate from production."""
    action = getattr(args, "action", None) or "stats"
    if action == "register":
        if not (args.name and args.category):
            log("[error] arena register needs --name and --category")
            return 2
        reg = A.register(args.name, args.category, args.source or "manual",
                         tier=args.tier or "normal")
        log("[arena] registered '%s' (%s, tier=%s); items=%d" %
            (args.name, args.category, args.tier or "normal",
             len(reg["items"])))
        return 0
    if action == "pull":
        # reuse bench-pull mechanics, then register the pulled challenge
        rc = do_bench_pull(args, cfg)
        if rc != 0:
            return rc
        if not args.dest:
            log("[error] arena pull needs --dest")
            return 2
        dest = os.path.abspath(args.dest)
        pulled = sorted((d for d in os.listdir(dest)
                         if os.path.isdir(os.path.join(dest, d))),
                        key=lambda n: os.path.getmtime(
                            os.path.join(dest, n)), reverse=True)
        if not pulled:
            log("[arena] nothing pulled")
            return 3
        name = pulled[0]
        routing = route(os.path.join(dest, name))
        A.register(name, routing["category"], args.source or "",
                   tier="normal")
        log("[arena] pulled+registered '%s' (triage=%s)" %
            (name, routing["category"]))
        return 0
    if action == "record":
        if not (args.name and args.category):
            log("[error] arena record needs --name and --category")
            return 2
        # [redrill] 记分守门: campaign 活跃期间, 考批题禁止直接 arena record（伪造成绩通道物理封锁; 记分只能走 redrill record 的 引擎证据校验路径）。
        try:
            import redrill as _rd
            _rst = _rd.active_state()
            if _rst and args.name in _redrill_exam_names(_rst):
                log("[arena][REJECTED] '%s' is in the active redrill exam "
                    "set; credit it only via `redrill record --slot ...` "
                    "(engine-verify evidence required)" % args.name)
                return 2
        except ImportError:
            pass
        if args.fail:
            solved, fast = False, False
        else:
            solved, fast = True, bool(args.fast)
        hit = A.record_result(args.name, args.category, solved,
                              tier=args.tier or "normal", fast_solved=fast,
                              time_s=getattr(args, "time_s", None),
                              cost_tokens=getattr(args, "cost_tokens", None))
        A.recompute_tiers()
        cost_txt = (" cost=%d" % (args.cost_tokens or 0)) \
            if getattr(args, "cost_tokens", None) is not None else ""
        log("[arena] '%s': solves=%d fails=%d tier=%s%s" %
            (hit["name"], hit["solves"], hit["fails"], hit["tier"], cost_txt))
        return 0
    lb = A.recompute_tiers()
    board = A.leaderboard()
    log("== arena leaderboard (practice only; production untouched) ==")
    ov = board["overall"]
    ax = ""
    if ov.get("mean_time_s") is not None:
        ax += " clock=%.1fs" % ov["mean_time_s"]
    if ov.get("mean_cost_tokens") is not None:
        ax += " cost=%.0ftok" % ov["mean_cost_tokens"]
    log("  overall : %d/%d solved (%.1f%%)%s" %
        (ov["solved"], ov["attempted"], ov["win_rate"], ax))
    for c in board["categories"]:
        cx = ""
        if c.get("mean_time_s") is not None:
            cx += " clock=%.1fs" % c["mean_time_s"]
        if c.get("mean_cost_tokens") is not None:
            cx += " cost=%.0ftok" % c["mean_cost_tokens"]
        log("  %-10s %d/%d solved (%.1f%%) tiers easy=%d normal=%d hard=%d%s" %
            (c["category"], c["solved"], c["attempted"], c["win_rate"],
             c["by_tier"]["easy"], c["by_tier"]["normal"], c["by_tier"]["hard"], cx))
    log("[arena] tiers recomputed: %d changed; items=%d" %
        (lb["changed"], board["registered"]))
    return 0


# ---------------------------------------------------------------------------
# [ablation 2026-12-01] refine / evolve 两族 CLI 收口（实现全在 ablation.py）。
# ---------------------------------------------------------------------------

def _ab_json(blob):
    """首行单行 JSON + 人类可读摘要行（与 redrill status --as-json 同风格）。"""
    print(json.dumps(blob, ensure_ascii=False))
    if isinstance(blob, dict):
        for k in ("trial", "champion", "status", "reason", "hint"):
            if k in blob and blob[k] is not None:
                log("[ablation] %s: %s" % (k, blob[k]))
    return 0


def do_refine(args, cfg):
    """题库精炼（消融式）：plan → submit(生成候选) → ablate-begin(影子库+
    派发基准) → report(物理复核指标) → eval-submit → verdict → finalize。"""
    action = getattr(args, "action", None) or "status"
    try:
        if action == "plan":
            tid = AB.refine_plan(cfg=cfg, name=args.name,
                                 rounds=int(args.rounds or 2),
                                 user_prompt=getattr(args, "prompt", "") or "")
            return _ab_json({"trial": tid, "kind": "refine",
                             "target": args.name, "status": "drafting",
                             "hint": "下一步：派发生成预设会话产出候选描述"})
        if action == "submit":
            added = AB.refine_submit(tid=args.trial or "",
                                     payload_json=args.json_payload or "")
            return _ab_json({"trial": args.trial, "added": added,
                             "hint": "候选已就绪：可发起消融（ablate-begin）"})
        if action == "material":
            return _ab_json(AB.refine_material(cfg=cfg, tid=args.trial or ""))
        if action == "ablate-begin":
            blob = AB.refine_ablate_begin(cfg=cfg, tid=args.trial or "",
                                          rnd=int(args.round or 1),
                                          vid=args.variant or "")
            return _ab_json(blob)
        if action == "eval-brief":
            return _ab_json(AB.eval_brief(tid=args.trial or ""))
        if action == "report":
            out = AB.refine_report(cfg=cfg, tid=args.trial or "",
                                   vid=args.variant or "",
                                   rnd=int(args.round or 1),
                                   item=args.item or "",
                                   correct=(None if args.correct is None
                                            else int(args.correct)),
                                   note=args.note or "")
            return _ab_json(out)
        if action == "eval-submit":
            out = AB.refine_eval_submit(tid=args.trial or "",
                                        vid=args.variant or "",
                                        payload_json=args.json_payload or "")
            return _ab_json(out)
        if action == "verdict":
            blob = AB.verdict_trial(AB.AblationStore(), args.trial or "")
            if getattr(args, "as_json", False):
                return _ab_json(blob)
            log("== refine verdict %s ==" % args.trial)
            for r in blob["rows"]:
                log("- %-3s %-14s correct %s/%s | %6dms %5d tok %3d步 | 复杂度 %-8s | 评 %s %4.2f | score %.4f → %s %s"
                    % (r["vid"], (r["direction"] or r["role"])[:14],
                       r["correct_n"], r["runs"], r["duration_ms_avg"],
                       r["cost_tokens_avg"], r["steps_avg"],
                       r["complexity_first"] or "?", r["eval_verdict"] or "-",
                       r["eval_score"], r["final"],
                       ("（%s）" % r["reason"][:60]) if r["reason"] else ""))
            log("champion: %s" % (blob["champion"] or "（无：未达门限）"))
            return 0
        if action == "finalize":
            out = AB.refine_finalize(cfg=cfg, tid=args.trial or "",
                                     confirm=bool(getattr(args, "confirm", False)))
            if getattr(args, "as_json", False) or not out.get("confirm_required"):
                return _ab_json(out)
            log("[refine] finalize 预览（--confirm 落盘）：%s" %
                json.dumps(out, ensure_ascii=False)[:800])
            return 0
        if action == "status":
            if not args.trial:
                blob = AB.trials_status(kind="refine", limit=args.limit or 20)
            else:
                blob = AB.trial_status(tid=args.trial)
            if getattr(args, "as_json", False):
                return _ab_json(blob)
            log(json.dumps(blob, ensure_ascii=False, indent=2))
            return 0
        if action == "list":
            blob = AB.trials_status(kind="refine", limit=args.limit or 20)
            if getattr(args, "as_json", False):
                return _ab_json(blob)
            for t in blob["trials"]:
                log("- %s %-8s %-28s 候选%2d 运行%3d champ=%s"
                    % (t["id"], t["status"], t["target"][:28],
                       t["candidates"], t["runs"], t["champion"] or "-"))
            return 0
        if action == "abort":
            return _ab_json(AB.trial_abort(tid=args.trial or ""))
        log("[error] unknown refine action: %s" % action)
        return 2
    except ValueError as e:
        log("[error] %s" % e)
        return 2


def do_evolve(args, cfg):
    """系统演进（RSI·万物皆可演进）：targets → plan(快照 incumbent) → submit(创造候选) → ablate(机器口径+会话口径) → eval → verdict → adopt(走 RSI version-chain) / revert。"""
    action = getattr(args, "action", None) or "status"
    try:
        if action == "targets":
            blob = {"targets": [
                {"key": k, "label": t["label"], "desc": t["desc"],
                 "files": [os.path.relpath(f, AB.PLUGIN_ROOT)
                           for f in t["files"]],
                 "warm": t["warm"], "bench": t["bench"]}
                for k, t in AB.EVOLVE_TARGETS.items()]}
            if getattr(args, "as_json", False):
                return _ab_json(blob)
            for t in blob["targets"]:
                log("- %-22s %-22s %s（%d 文件，%s，%s）"
                    % (t["key"], t["label"], t["desc"], len(t["files"]),
                       "重启生效" if t["warm"] else "热生效",
                       "bench=" + t["bench"]))
            return 0
        if action == "plan":
            freeze = [x.strip() for x in (getattr(args, "freeze", "") or "").split(",") if x.strip()]
            tid = AB.evolve_plan(cfg=cfg, target=args.target or "",
                                 rounds=int(args.rounds or 1),
                                 user_prompt=getattr(args, "prompt", "") or "",
                                 freeze=freeze or None)
            return _ab_json({"trial": tid, "kind": "evolve",
                             "target": args.target,
                             "label": (AB.EVOLVE_TARGETS.get(args.target, {})
                                       .get("label", "")),
                             "status": "drafting",
                             "hint": "下一步：派发创造模式预设会话产出候选变更"})
        if action == "submit":
            out = AB.evolve_submit(tid=args.trial or "",
                                   payload_json=args.json_payload or "")
            return _ab_json({"trial": args.trial, "hint": "候选已登记：可发起消融", **out})
        if action == "ablate":
            blob = AB.evolve_ablate(cfg=cfg, tid=args.trial or "",
                                    rnd=int(args.round or 1))
            return _ab_json(blob)
        if action == "apply":
            blob = AB.evolve_apply_hold(cfg=cfg, tid=args.trial or "",
                                        vid=args.variant or "",
                                        rnd=int(args.round or 1))
            return _ab_json(blob)
        if action == "release":
            return _ab_json(AB.evolve_release(cfg=cfg, tid=args.trial or ""))
        if action == "eval-submit":
            out = AB.refine_eval_submit(tid=args.trial or "",
                                        vid=args.variant or "",
                                        payload_json=args.json_payload or "")
            return _ab_json(out)
        if action == "eval-brief":
            return _ab_json(AB.eval_brief(tid=args.trial or ""))
        if action == "verdict":
            blob = AB.verdict_trial(AB.AblationStore(), args.trial or "")
            if getattr(args, "as_json", False):
                return _ab_json(blob)
            log("== evolve verdict %s ==" % args.trial)
            for r in blob["rows"]:
                log("- %-3s %-14s correct %s/%s | %6dms | 复杂度 %-8s | 评 %s | score %.4f → %s"
                    % (r["vid"], (r["direction"] or r["role"])[:14],
                       r["correct_n"], r["runs"], r["duration_ms_avg"],
                       r["complexity_first"] or "?", r["eval_verdict"] or "-",
                       r["score"], r["final"]))
            log("champion: %s" % (blob["champion"] or "（无）"))
            return 0
        if action == "adopt":
            out = AB.evolve_adopt(cfg=cfg, tid=args.trial or "",
                                  confirm=bool(getattr(args, "confirm", False)))
            if getattr(args, "as_json", False) or not out.get("confirm_required"):
                return _ab_json(out)
            log("[evolve] adopt 预览（--confirm 落盘）：%s" %
                json.dumps(out, ensure_ascii=False)[:800])
            return 0
        if action == "revert":
            return _ab_json(AB.evolve_revert(tid=args.trial or ""))
        if action == "status":
            if not args.trial:
                blob = AB.trials_status(kind="evolve", limit=args.limit or 20)
            else:
                blob = AB.trial_status(tid=args.trial)
            if getattr(args, "as_json", False):
                return _ab_json(blob)
            log(json.dumps(blob, ensure_ascii=False, indent=2))
            return 0
        if action == "list":
            blob = AB.trials_status(kind="evolve", limit=args.limit or 20)
            if getattr(args, "as_json", False):
                return _ab_json(blob)
            for t in blob["trials"]:
                log("- %s %-8s %-22s 候选%2d champ=%s"
                    % (t["id"], t["status"], t["target"][:22],
                       t["candidates"], t["champion"] or "-"))
            return 0
        if action == "abort":
            return _ab_json(AB.trial_abort(tid=args.trial or ""))
        log("[error] unknown evolve action: %s" % action)
        return 2
    except ValueError as e:
        log("[error] %s" % e)
        return 2


def do_ablation_selftest(args, cfg):
    """消融引擎自检（默认隔离 tmp；--root 自定）。任何用例失败 rc=1。"""
    root = getattr(args, "root", None) or ""
    root = root or None
    passed, failed, _msgs = AB.selftest(root=root)
    return 0 if failed == 0 else 1


def do_refinery_selftest(args, cfg):
    root = getattr(args, "root", None) or None
    passed, failed, _msgs = REF.selftest(root=root)
    return 0 if failed == 0 else 1


def do_research(args, cfg):
    """Research queue: human-guided study topics with evidence-pointer gating."""
    action = getattr(args, "action", None) or "list"
    if action == "add":
        topic = args.topic or ""
        if not topic:
            log("[error] research add needs a TOPIC")
            return 2
        rec = RS.add_topic(topic, category=args.category or "misc",
                           source=args.source or "manual")
        log("[research] queued '%s' (%s); draft file already written by "
            "add_topic -- fill it, then attach evidence pointers."
            % (topic, rec["category"]))
        return 0
    if action == "evidence":
        if not (args.topic and args.pointer):
            log("[error] research evidence needs TOPIC and --pointer")
            return 2
        RS.register_evidence(args.topic, args.pointer,
                             getattr(args, "kind", "local-file"))
        rows = RS.list_topics(status="ready-ingest")
        log("[research] topics ready for ingest: %d" % len(rows))
        return 0
    if action == "ingest":
        if not args.topic:
            log("[error] research ingest needs TOPIC")
            return 2
        hit = RS.ingest_route(args.topic)
        return 0 if hit is not None else 2
    rows = RS.list_topics(status=getattr(args, "status", None),
                          limit=int(getattr(args, "limit", 50) or 50))
    log("== research queue (%d topics) ==" % len(rows))
    for t in rows:
        ev = len(t.get("evidence") or [])
        log("- [%s] %s | %s | evidence %d/2 | %s" %
            (t.get("id"), t.get("topic"), t.get("category"), ev,
             t.get("status")))
    return 0


DASHBOARD_TEMPLATE = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CTFPilot 解题看板</title>
<style>
:root{--bg:#f4f8fc;--card:#fff;--line:#e2ecf7;--blue:#2b7de9;--blue2:#155fce;
--ink:#152238;--muted:#5d7089;--green:#12996b;--green-s:#e7f8f1;--amber:#b97800;
--amber-s:#fff6e5;--red:#d34a4a;--purple:#7a5cd6;--radius:14px;
--shadow:0 1px 2px rgba(16,42,80,.04),0 8px 24px rgba(16,42,80,.05)}
*{box-sizing:border-box}
body{margin:0;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
background:radial-gradient(1000px 480px at 85% -10%,#e6f1ff 0%,transparent 60%),var(--bg);
color:var(--ink);font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased}
.mono{font-family:"Cascadia Code","Consolas",monospace}
.wrap{max-width:1280px;margin:0 auto;padding:20px 24px}
h1,h2,h3,h4{margin:0}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow)}
.btn{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);
background:#fff;color:var(--ink);border-radius:8px;padding:6px 10px;font-size:12px;
cursor:pointer;transition:.18s;font-family:inherit}
.btn:hover{border-color:#bcd6f7;background:#f8fbff}
.chip{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:#3f5a7d;
background:#f3f8ff;border:1px solid #dceafb;border-radius:999px;padding:3px 9px}
.hero{padding:22px 26px;display:flex;gap:24px;align-items:stretch;position:relative;overflow:hidden;
background:linear-gradient(112deg,rgba(255,255,255,.96) 0%,rgba(245,250,255,.96) 58%,rgba(233,242,255,.92) 100%)}
.hero:after{content:"";position:absolute;right:-90px;top:-110px;width:320px;height:320px;border-radius:50%;
background:radial-gradient(circle,rgba(43,125,233,.12),transparent 68%);pointer-events:none}
.hero-main{flex:1;min-width:0;position:relative;z-index:1}
.eyebrow{font-size:10.5px;letter-spacing:1.6px;font-weight:700;color:var(--blue2);text-transform:uppercase}
.hero h1{font-size:25px;letter-spacing:.3px;margin:6px 0 5px}
.hero p{margin:0;color:var(--muted);font-size:13px;max-width:640px}
.hero-side{display:grid;grid-template-columns:1fr;gap:6px;width:200px;flex:none;position:relative;z-index:1}
.hstat{border:1px solid #dfeafa;background:rgba(255,255,255,.72);border-radius:10px;padding:7px 11px;
display:flex;justify-content:space-between;align-items:baseline;gap:8px}
.hstat span{font-size:11px;color:var(--muted)}
.hstat b{font-size:12.5px;color:var(--blue2)}
.kpi-grid{display:grid;grid-template-columns:repeat(6,1fr);gap:10px;margin-top:14px}
.kpi{padding:12px 13px 11px;position:relative;overflow:hidden;transition:.18s}
.kpi:hover{transform:translateY(-2px);border-color:#cfe1f8}
.kpi-label{font-size:11.5px;color:var(--muted)}
.kpi-num{font-size:23px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums}
.kpi-sub{font-size:10.8px;color:#7c8da4;margin-top:1px}
.kpi-ic{position:absolute;right:9px;top:9px;width:24px;height:24px;border-radius:7px;display:grid;place-items:center}
.kpi-ic svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.kpi-ic.b{background:#e9f2ff;color:var(--blue2)}
.kpi-ic.g{background:var(--green-s);color:var(--green)}
.kpi-ic.a{background:var(--amber-s);color:var(--amber)}
.kpi-ic.p{background:#f0ecff;color:var(--purple)}
.tabs{display:flex;gap:3px;margin:20px 0 14px;border-bottom:1px solid var(--line);overflow-x:auto}
.tab{padding:9px 13px;font-size:12.5px;color:var(--muted);white-space:nowrap;border-bottom:2px solid transparent;cursor:pointer;transition:.15s}
.tab:hover{color:var(--blue2)}
.tab.active{color:var(--blue2);font-weight:600;border-bottom-color:var(--blue)}
.grid-2{display:grid;grid-template-columns:repeat(2,1fr);gap:12px;margin-bottom:14px}
.panel{padding:15px 16px 14px;min-width:0}
.panel-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:9px;gap:8px}
.panel-head h3{font-size:13px;display:flex;align-items:center;gap:7px}
.panel-head h3 svg{width:15px;height:15px;stroke:var(--blue);fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.note{font-size:10.8px;color:#7c8da4}
.donut-wrap{position:relative;width:150px;height:150px;margin:2px auto 4px}
.donut svg{width:100%;height:100%;transform:rotate(-90deg)}
.donut circle{fill:none;stroke-width:12}
.donut .track{stroke:#edf3fb}
.donut .ring{stroke:url(#ringGrad);stroke-linecap:round;transition:stroke-dashoffset 1s cubic-bezier(.22,.8,.3,1)}
.donut-center{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;pointer-events:none}
.donut-center strong{font-size:24px;line-height:1.1}
.donut-center span{font-size:10.5px;color:var(--muted)}
.legend{display:flex;flex-wrap:wrap;gap:10px 14px;justify-content:center;font-size:11.2px;color:var(--muted)}
.legend i{width:7px;height:7px;border-radius:2px;display:inline-block;margin-right:4px;vertical-align:1px}
.bars{display:flex;flex-direction:column;gap:10px;margin-top:3px}
.bar-row{display:grid;grid-template-columns:108px 1fr 70px;align-items:center;gap:9px}
.bar-name{font-size:11.6px;color:#3b506e;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar-track{height:9px;border-radius:999px;background:#f2f7fd;overflow:hidden;position:relative}
.bar-total,.bar-fill{position:absolute;left:0;top:0;height:100%;border-radius:999px}
.bar-total{background:#dcebfb}
.bar-fill{background:linear-gradient(90deg,#8fc0fa,#2b7de9);width:0;transition:width .9s cubic-bezier(.22,.8,.3,1)}
.bar-fill.green{background:linear-gradient(90deg,#7be0b8,#12996b)}
.bar-fill.amber{background:linear-gradient(90deg,#ffd489,#d39200)}
.bar-fill.purple{background:linear-gradient(90deg,#c3b4f2,#7a5cd6)}
.bar-fill.red{background:linear-gradient(90deg,#f4adad,#d34a4a)}
.bar-val{font-size:11px;color:var(--muted);text-align:right;font-variant-numeric:tabular-nums}
.stack{display:flex;height:12px;border-radius:999px;overflow:hidden;background:#eef4fb;margin:9px 0 10px}
.stack span{display:block;height:100%}
.stack-legend{display:flex;flex-wrap:wrap;gap:8px 12px;font-size:11px;color:var(--muted)}
.stack-legend i{width:7px;height:7px;border-radius:2px;display:inline-block;margin-right:4px}
.tbl-wrap{overflow:auto;max-height:480px;border:1px solid var(--line);border-radius:12px;background:#fff;box-shadow:var(--shadow)}
table{width:100%;border-collapse:collapse;font-size:12px;min-width:640px}
thead th{position:sticky;top:0;background:#f7fbff;color:#58708f;font-weight:600;text-align:left;
padding:8px 11px;border-bottom:1px solid var(--line);font-size:11px;z-index:2}
tbody td{padding:7px 11px;border-bottom:1px solid #edf3fa;vertical-align:middle;color:#33465f}
tbody tr:last-child td{border-bottom:none}
tbody tr:hover td{background:#fafdff}
.name-cell{font-family:"Cascadia Code","Consolas",monospace;font-size:11.3px;color:#33465f;
max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.right{text-align:right;font-variant-numeric:tabular-nums}
.muted{color:var(--muted);font-size:11px}
.pill{display:inline-flex;align-items:center;gap:4px;font-size:10.3px;padding:2px 7px;border-radius:999px;line-height:1.5;white-space:nowrap}
.pill.ok{background:var(--green-s);color:#0b7a53}
.pill.no{background:#f2f5f9;color:#7a8ba1}
.badge{font-size:10.2px;padding:2px 6px;border-radius:5px;line-height:1.4}
.badge.auto{background:#e9f2ff;color:var(--blue2)}
.badge.deep{background:#f0ecff;color:#5b3fc0}
.badge.fast{background:#e7f8f1;color:#0b7a53}
.badge.learn{background:var(--amber-s);color:var(--amber)}
.badge.gray{background:#f4f7fb;color:var(--muted)}
.cat{font-size:9.8px;padding:2px 6px;border-radius:5px;line-height:1.3}
.cat.misc{background:#e9f2ff;color:var(--blue2)}
.cat.reverse{background:var(--green-s);color:#0b7a53}
.cat.crypto{background:var(--amber-s);color:var(--amber)}
.cat.forensics{background:#f0ecff;color:#5b3fc0}
.cat.pwn{background:#fdeeee;color:#b33535}
.cat.web{background:#fff0f0;color:#c44}
.cat.osint{background:#f0fff0;color:#3a8a3a}
.toolbar{display:flex;align-items:center;gap:9px;flex-wrap:wrap;padding:11px 13px;
border-bottom:1px solid var(--line);background:#fbfdff}
.search{display:flex;align-items:center;gap:7px;background:#fff;border:1px solid var(--line);
border-radius:8px;padding:5px 9px;min-width:200px;flex:1;max-width:320px}
.search input{border:none;outline:none;font-size:12px;font-family:inherit;width:100%;background:transparent}
.filters{display:flex;gap:5px;flex-wrap:wrap}
.fbtn{font-size:11px;padding:4px 8px;border-radius:7px;border:1px solid var(--line);
background:#fff;color:var(--muted);cursor:pointer;font-family:inherit}
.fbtn:hover{border-color:#c5dcf7;color:var(--blue2)}
.fbtn.on{background:#e9f2ff;border-color:#c9e0fb;color:var(--blue2);font-weight:600}
.lesson{display:grid;grid-template-columns:56px 1fr;gap:10px;padding:7px 3px;border-bottom:1px solid #edf3fa;font-size:11.8px}
.lesson:last-child{border-bottom:none}
.lesson .src{font-size:10.6px;color:#7c8da4;margin-top:1px}
.det-row{display:grid;grid-template-columns:60px 1fr 64px 56px;gap:8px;align-items:center;padding:6px 2px;border-bottom:1px solid #edf3fa;font-size:11.5px}
.det-row:last-child{border-bottom:none}
.det-row .nm{font-size:11px;color:#33465f}
.det-bar{height:5px;border-radius:99px;background:#eef4fb;overflow:hidden}
.det-fill{height:100%;border-radius:99px;background:linear-gradient(90deg,#9cc9f9,#2b7de9)}
.modal{position:fixed;inset:0;z-index:100;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(16,35,60,.42)}
.modal.open{display:flex}
.modal-card{width:min(720px,100%);max-height:84vh;overflow:auto;background:rgba(255,255,255,.96);
backdrop-filter:blur(16px);border:1px solid rgba(255,255,255,.85);border-radius:18px;
box-shadow:0 30px 80px rgba(10,30,60,.28);padding:18px 20px;animation:pop .2s ease}
@keyframes pop{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.modal-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:4px}
.icon-btn{border:1px solid var(--line);background:#fff;border-radius:8px;width:28px;height:28px;
display:grid;place-items:center;cursor:pointer;color:var(--muted)}
.icon-btn:hover{color:var(--ink);border-color:#c5dcf7}
.flag-box{margin-top:10px;background:#f4f9ff;border:1px dashed #cfe2fb;border-radius:9px;
padding:8px 10px;font-family:"Cascadia Code","Consolas",monospace;font-size:11.5px;color:#1b4d87;word-break:break-all}
.toast{position:fixed;left:50%;bottom:24px;transform:translate(-50%,14px);background:#152238;
color:#fff;font-size:12px;padding:7px 13px;border-radius:8px;opacity:0;pointer-events:none;
transition:.22s;z-index:120;box-shadow:0 10px 30px rgba(10,30,60,.25)}
.toast.show{opacity:1;transform:translate(-50%,0)}
footer{border-top:1px solid var(--line);background:rgba(255,255,255,.6);padding:14px 0 20px;
color:#7c8da4;font-size:11px;margin-top:24px}
@media(max-width:960px){.kpi-grid{grid-template-columns:repeat(3,1fr)}.grid-2{grid-template-columns:1fr}.hero{flex-direction:column}.hero-side{width:100%}}
@media(max-width:600px){.kpi-grid{grid-template-columns:repeat(2,1fr)}.wrap{padding:12px}.hero h1{font-size:21px}}
@media print{.tabs,.toolbar,.modal{display:none!important}.tbl-wrap{max-height:none;overflow:visible}}
</style>
</head>
<body>

<svg style="position:absolute;width:0;height:0" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
<defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
<stop offset="0%" stop-color="#6fb0f8"/><stop offset="100%" stop-color="#155fce"/>
</linearGradient></defs>
</svg>

<div class="wrap">

  <div class="hero card">
    <div class="hero-main">
      <div class="eyebrow">CTF SOLVING DASHBOARD</div>
      <h1>CTFPilot 解题看板</h1>
      <p>每道题的 triage → fast → deep 全过程实时入库。题型分布、解题率、经验库一目了然。</p>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:12px">
        <span class="chip">#ctfpilot</span>
        <span class="chip" style="background:var(--green-s);border-color:#c9efdf;color:#0b7a53">轨迹记忆 v2</span>
        <span class="chip" id="heroCats" style="gap:4px;flex-wrap:wrap"></span>
      </div>
    </div>
    <div class="hero-side">
      <div class="hstat"><span>总题数</span><b id="hsTotal">--</b></div>
      <div class="hstat"><span>解出</span><b id="hsSolved">--</b></div>
      <div class="hstat"><span>解题率</span><b id="hsRate">--</b></div>
      <div class="hstat"><span>经验</span><b id="hsLessons">--</b></div>
    </div>
  </div>

  <div class="kpi-grid" id="kpiGrid"></div>

  <div class="tabs" id="tabs">
    <div class="tab active" data-target="overview">概览</div>
    <div class="tab" data-target="ledger">运行台账</div>
    <div class="tab" data-target="detectors">检测器矩阵</div>
    <div class="tab" data-target="knowledge">知识库</div>
  </div>

  <section id="overview">
    <div class="grid-2">
      <div class="card panel">
        <div class="panel-head"><h3><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/></svg>解题率</h3><span class="note">累计口径</span></div>
        <div class="donut-wrap"><svg class="donut" viewBox="0 0 120 120">
          <circle class="track" cx="60" cy="60" r="48"/>
          <circle class="ring" id="donutRing" cx="60" cy="60" r="48"/>
        </svg>
        <div class="donut-center"><strong id="rateText">--</strong><span>解出率</span></div></div>
        <div class="legend">
          <span><i style="background:#2b7de9"></i>成功 <b id="lgSolved">--</b></span>
          <span><i style="background:#dfe9f5"></i>未解 <b id="lgRest">--</b></span>
        </div>
        <div style="display:flex;gap:8px;margin-top:10px">
          <div style="flex:1;border:1px solid var(--line);border-radius:9px;padding:7px 10px;display:flex;justify-content:space-between;font-size:11px;color:var(--muted)"><span>去重题目</span><b id="distinctNum">--</b></div>
          <div style="flex:1;border:1px solid var(--line);border-radius:9px;padding:7px 10px;display:flex;justify-content:space-between;font-size:11px;color:var(--muted)"><span>运行模式</span><b id="modeCount">--</b></div>
        </div>
      </div>
      <div class="card panel">
        <div class="panel-head"><h3><svg viewBox="0 0 24 24"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>题型分布</h3><span class="note">成功 / 总</span></div>
        <div class="bars" id="catBars"></div>
      </div>
    </div>
    <div class="grid-2">
      <div class="card panel">
        <div class="panel-head"><h3><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3"/><path d="M13 15h4"/></svg>运行模式构成</h3><span class="note">按记录数</span></div>
        <div class="stack" id="modeStack"></div>
        <div class="stack-legend" id="modeLegend"></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px">
          <div style="border:1px solid var(--line);border-radius:9px;padding:7px 10px;display:flex;justify-content:space-between;font-size:11px;color:var(--muted)"><span>检查点</span><b id="cpNum">--</b></div>
          <div style="border:1px solid var(--line);border-radius:9px;padding:7px 10px;display:flex;justify-content:space-between;font-size:11px;color:var(--muted)"><span>题目记录</span><b id="chNum">--</b></div>
        </div>
      </div>
      <div class="card panel">
        <div class="panel-head"><h3><svg viewBox="0 0 24 24"><path d="M4 19a2 2 0 0 1 2-2h13"/><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v16H6.5A2.5 2.5 0 0 0 4 21.5"/></svg>最近活动</h3><span class="note">最新 8 条</span></div>
        <div id="recentList"></div>
      </div>
    </div>
  </section>

  <section id="ledger" style="display:none">
    <div class="card">
      <div class="toolbar">
        <label class="search"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#7c8da4" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/></svg>
          <input id="q" type="search" placeholder="搜索题目…" autocomplete="off">
        </label>
        <div class="filters" id="catFilters"></div>
      </div>
      <div class="tbl-wrap">
        <table>
          <thead><tr><th>题目</th><th>题型</th><th>结果</th><th>模式</th><th class="right">flag</th><th>最近</th></tr></thead>
          <tbody id="ledgerBody"></tbody>
        </table>
      </div>
      <div style="padding:8px 13px;border-top:1px solid var(--line);font-size:10.8px;color:#7c8da4;background:#fbfdff">
        <span id="ledgerCount">--</span>
      </div>
    </div>
  </section>

  <section id="detectors" style="display:none">
    <div class="card" style="margin-bottom:12px">
      <div class="panel-head"><h3><svg viewBox="0 0 24 24"><path d="M13 2 3 14h7l-1 8 10-12h-7l1-8z"/></svg>快通道检测器</h3><span class="note">fast phase</span></div>
      <div id="fastDetectors"></div>
    </div>
    <div class="card">
      <div class="panel-head"><h3><svg viewBox="0 0 24 24"><path d="M9.5 4A3.5 3.5 0 0 0 6 7.5 3.5 3.5 0 0 0 4 14a3 3 0 0 0 2 5 3.5 3.5 0 0 0 6.5 1.5"/><path d="M14.5 4A3.5 3.5 0 0 1 18 7.5 3.5 3.5 0 0 1 20 14a3 3 0 0 1-2 5 3.5 3.5 0 0 1-6.5 1.5"/><path d="M12 8h2.5M12 12h3M12 16h2"/></svg>深通道策略梯</h3><span class="note">exec / plan / verify phase</span></div>
      <div id="deepDetectors"></div>
    </div>
  </section>

  <section id="knowledge" style="display:none">
    <div class="card" style="margin-bottom:12px">
      <div class="panel-head"><h3><svg viewBox="0 0 24 24"><path d="M4 19a2 2 0 0 1 2-2h13"/><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v16H6.5A2.5 2.5 0 0 0 4 21.5"/></svg>经验库</h3><span class="note" id="lessonSummary">--</span></div>
      <div id="lessonList"></div>
    </div>
  </section>

  <footer>
    CTFPilot 解题看板 · 数据快照 <b id="footTime">--</b> · 仅用于授权比赛与本地靶场
  </footer>
</div>

<div class="modal" id="detailModal">
  <div class="modal-card">
    <div class="modal-head"><h3 style="font-size:15px">记录详情</h3><button class="icon-btn" onclick="closeModal('detailModal')">✕</button></div>
    <p style="font-size:12px;color:var(--muted);margin:4px 0 12px" id="detailSub">--</p>
    <dl style="display:grid;grid-template-columns:88px 1fr;gap:7px 12px;font-size:12px;margin:0" id="detailGrid"></dl>
    <div class="flag-box" id="detailFlag">--</div>
  </div>
</div>
<div class="toast" id="toast">已复制</div>

<script>
const DATA = __DATA_JSON__;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// 界面给人看，数据给 AI 看（evolve-20261201-03）：题型 id（api-datasec）是引擎
// 与路由的通用语言；界面渲染中文标签（接口与API数据安全），id 退到 title 悬停
// 对照；未注册/孤儿的 id 原样返回——问题显形而不是掩盖。
const TAX_LBL = new Map();
(() => { const tx = DATA.taxonomy; if (!tx || !tx.domains) return;
  for (const d of Object.values(tx.domains)) {
    // blob 里 categories[cid] 的值本身就是双语 label 字典 {zh,en}（引擎
    // taxonomy_view 无嵌套 .label 键——宿主 client.js 归一化时会补嵌套，
    // 本模板直接消费原始形状）。
    for (const [cid, ct] of Object.entries(d.categories || {})) TAX_LBL.set(cid, ct || null);
  } })();
const catZh = c => { const l = TAX_LBL.get(c); return (l && (l.zh || l.en)) || c; };
const catTip = c => { const z = catZh(c); return z === c ? c : z + '（' + c + '）'; };
const fmt = n => Number(n).toLocaleString('zh-CN');

$('#footTime').textContent = DATA.meta.generated;
$('#hsTotal').textContent = fmt(DATA.stats.total);
$('#hsSolved').textContent = fmt(DATA.stats.solved);
$('#hsRate').textContent = DATA.stats.rate + '%';
$('#hsLessons').textContent = fmt(DATA.stats.lessons);

const kpis = [
  {l:'题库记录',n:DATA.stats.total,s:'去重 ' + DATA.stats.distinct + ' 道',t:'b'},
  {l:'成功解出',n:DATA.stats.solved,s:'记录口径 ' + DATA.stats.rate + '%',t:'g'},
  {l:'检查点',n:DATA.stats.checkpoints,s:'writeup 部分得分',t:'p'},
  {l:'经验入库',n:DATA.stats.lessons,s:'可 recall 检索',t:'a'},
  {l:'记录总数',n:DATA.stats.challs,s:'含重复运行',t:'b'},
  {l:'覆盖题型',n:(new Set(DATA.bycat.map(c=>c.cat))).size,s:'分类数',t:'p'},
];
$('#kpiGrid').innerHTML = kpis.map((k,i)=>`<div class="card kpi">
  <span class="kpi-ic ${k.t}"><svg viewBox="0 0 24 24"><path d="M12 3 4 6v6c0 4.5 3.2 8.2 7.5 9.5 4.3-1.3 7.5-5 7.5-9.5V6L12 3z"/></svg></span>
  <div class="kpi-label">${esc(k.l)}</div><div class="kpi-num">${fmt(k.n)}</div><div class="kpi-sub">${esc(k.s)}</div></div>`).join('');
$$('.kpi-num').forEach(el => {
  const target = Number(el.textContent.replace(/,/g,'')), dur = 650, t0 = performance.now();
  (function step(t){const p=Math.min(1,(t-t0)/dur),e=1-Math.pow(1-p,3);
    el.textContent=fmt(Math.round(target*e));if(p<1)requestAnimationFrame(step);
  })(t0);
});

const C = 2 * Math.PI * 48;
$('#rateText').textContent = DATA.stats.rate + '%';
$('#lgSolved').textContent = fmt(DATA.stats.solved);
$('#lgRest').textContent = fmt(DATA.stats.total - DATA.stats.solved);
$('#distinctNum').textContent = DATA.stats.distinct;
$('#modeCount').textContent = DATA.modes.length + ' 种';
$('#cpNum').textContent = DATA.stats.checkpoints;
$('#chNum').textContent = DATA.stats.challs;
const ring = $('#donutRing');
ring.style.strokeDasharray = C.toFixed(2);
ring.style.strokeDashoffset = C.toFixed(2);
setTimeout(()=>{ring.style.strokeDashoffset = (C*(1-DATA.stats.rate/100)).toFixed(2)},150);

const toneMap = {misc:'',reverse:'green',crypto:'amber',forensics:'purple',pwn:'red',web:'red',osint:'green'};
const maxCat = Math.max(...DATA.bycat.map(x=>x.total),1);
$('#catBars').innerHTML = DATA.bycat.map(c=>{
  const wT = Math.max(3,Math.round(c.total/maxCat*100));
  const wS = c.total?Math.round((c.solved||0)/maxCat*100):0;
  return `<div class="bar-row"><div class="bar-name" title="${esc(catTip(c.cat))}">${esc(catZh(c.cat))}</div>
    <div class="bar-track"><span class="bar-total" style="width:${wT}%"></span><span class="bar-fill ${toneMap[c.cat]||''}" style="width:${wS}%"></span></div>
    <div class="bar-val"><b>${(c.solved||0)}</b>/${c.total}</div></div>`;
}).join('');

const mTone = {auto:'#2b7de9',deep:'#5b9cf3',fast:'#9cc4f8',learn:'#c9defa'};
const totM = DATA.modes.reduce((a,b)=>a+b.count,1);
$('#modeStack').innerHTML = DATA.modes.map(m=>`<span style="width:${(m.count/totM*100).toFixed(1)}%;background:${mTone[m.mode]||'#dbe8f7'}" title="${m.mode} ${m.count}"></span>`).join('');
$('#modeLegend').innerHTML = DATA.modes.map(m=>`<span><i style="background:${mTone[m.mode]||'#dbe8f7'}"></i>${esc(m.mode)} <b>${m.count}</b></span>`).join('');

// hero 装饰徽章动态化（evolve-20261201-03）：题量 top-5 题型的中文标签，
// 取代旧静态英文 id（曾误导用户以为是筛选项）。
$('#heroCats').innerHTML = DATA.bycat.slice(0,5).map(c=>
  `<span class="cat ${c.cat}" title="${esc(catTip(c.cat))}">${esc(catZh(c.cat))}</span>`).join('');

// hero 装饰徽章动态化（evolve-20261201-03）：展示题量 top-5 题型的中文标签，
// 取代旧静态英文 id（曾经误导用户以为是筛选项）。
$('#heroCats').innerHTML = DATA.bycat.slice(0,5).map(c=>
  `<span class="cat ${c.cat}" title="${esc(catTip(c.cat))}">${esc(catZh(c.cat))}</span>`).join('');

const recent = DATA.challs.slice(0,8);
$('#recentList').innerHTML = recent.map(c=>`
  <div class="lesson">
    <span class="cat ${c.cat}" title="${esc(catTip(c.cat))}">${esc(catZh(c.cat))}</span>
    <div><div style="font-size:12px;color:#33465f">${esc(c.name)}</div>
    <div class="src">${c.solved?'✓ 已解出':'未解'} · ${esc(c.time||'')}</div></div>
  </div>`).join('') || '<div style="padding:16px;text-align:center;color:#7c8da4;font-size:12px">暂无记录</div>';

const secs = $$('section');
const tabsEl = $$('#tabs .tab');
function showTab(id){
  secs.forEach(s=>s.style.display = s.id===id?'block':'none');
  tabsEl.forEach(t=>t.classList.toggle('active',t.dataset.target===id));
}
tabsEl.forEach(t=>t.addEventListener('click',()=>showTab(t.dataset.target)));

const state={cat:'all',q:''};
const cats=['all'].concat([...new Set(DATA.bycat.map(c=>c.cat))]);
$('#catFilters').innerHTML = cats.map(c=>`<button class="fbtn ${c==='all'?'on':''}" data-cat="${c}" title="${c==='all'?'' : esc(catTip(c))}">${c==='all'?'全部':esc(catZh(c))}</button>`).join('');
$$('#catFilters .fbtn').forEach(b=>b.addEventListener('click',()=>{
  state.cat=b.dataset.cat;$$('#catFilters .fbtn').forEach(x=>x.classList.toggle('on',x===b));renderLedger();
}));
$('#q').addEventListener('input',e=>{state.q=e.target.value.trim().toLowerCase();renderLedger();});

function renderLedger(){
  let rows = DATA.challs.slice();
  if(state.cat!=='all') rows=rows.filter(r=>r.cat===state.cat);
  if(state.q) rows=rows.filter(r=>(r.name+r.cat+catZh(r.cat)).toLowerCase().includes(state.q));
  $('#ledgerBody').innerHTML = rows.map(r=>`
    <tr data-name="${esc(r.name)}">
      <td><span class="name-cell">${esc(r.name)}</span></td>
      <td><span class="cat ${r.cat}" title="${esc(catTip(r.cat))}">${esc(catZh(r.cat))}</span></td>
      <td><span class="pill ${r.solved?'ok':'no'}">${r.solved?'已解出':'未解'}</span></td>
      <td><span class="badge ${r.mode||'gray'}">${esc(r.mode||'')}</span></td>
      <td class="right muted">${r.flag?`<span style="font-family:Cascadia Code,Consolas,monospace;font-size:11px;color:#1b4d87">${esc(r.flag)}</span>`:'—'}</td>
      <td class="muted">${esc(r.time||'')}</td>
    </tr>`).join('') || '<tr><td colspan="6" style="text-align:center;padding:26px;color:#7c8da4">无匹配记录</td></tr>';
  $('#ledgerCount').textContent = `显示 ${rows.length} / ${DATA.challs.length} 条`;
  $$('#ledgerBody tr[data-name]').forEach(tr=>tr.addEventListener('click',()=>openDetail(tr.dataset.name)));
}
renderLedger();

function openDetail(name){
  const rs = DATA.challs.filter(c=>c.name===name);
  if(!rs.length) return;
  const latest = rs[0], solved = rs.some(c=>c.solved);
  const flag = rs.find(c=>c.solved&&c.flag)?.flag || '';
  $('#detailSub').textContent = latest.name;
  $('#detailGrid').innerHTML = `
    <dt style="color:var(--muted)">题型</dt><dd><span class="cat ${latest.cat}" title="${esc(catTip(latest.cat))}">${esc(catZh(latest.cat))}</span></dd>
    <dt style="color:var(--muted)">结果</dt><dd>${solved?'<span class="pill ok">已解出</span>':'<span class="pill no">未解</span>'}</dd>
    <dt style="color:var(--muted)">运行次数</dt><dd>${rs.length} 次</dd>
    <dt style="color:var(--muted)">模式</dt><dd><span class="badge ${latest.mode||'gray'}">${esc(latest.mode||'')}</span></dd>
    <dt style="color:var(--muted)">最近</dt><dd>${esc(latest.time||'')}</dd>
    <dt style="color:var(--muted)">编号</dt><dd class="mono">${rs.map(x=>'#'+x.id).join(' · ')}</dd>`;
  $('#detailFlag').textContent = flag || '本题没有记录到 flag';
  $('#detailModal').classList.add('open');
  document.body.style.overflow='hidden';
}
function closeModal(id){document.getElementById(id).classList.remove('open');document.body.style.overflow='';}
document.getElementById('detailModal').addEventListener('click',e=>{if(e.target.id==='detailModal')closeModal('detailModal')});
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeModal('detailModal')});

function detRowsHtml(dets){
  if(!dets.length) return '<div style="padding:14px;text-align:center;color:#7c8da4;font-size:12px">暂无数据</div>';
  return dets.map(d=>{
    const pct = d.attempts ? Math.round((d.hits||0)/d.attempts*100) : 0;
    return `<div class="det-row">
      <span class="cat ${d.phase==='fast'?'misc':'reverse'}">${esc(d.phase)}</span>
      <div><div class="nm">${esc(d.detector)}</div><div class="det-bar" style="margin-top:4px"><div class="det-fill" style="width:${Math.max(4,pct)}%"></div></div></div>
      <div class="muted" style="text-align:right">${(d.hits||0)} / ${d.attempts}</div>
      <div style="text-align:right"><b style="color:${pct>=40?'#12996b':pct>=15?'#b97800':'#7a8ba1'}">${pct}%</b></div>
    </div>`;
  }).join('');
}
$('#fastDetectors').innerHTML = detRowsHtml(DATA.detectors.filter(d=>d.phase==='fast'));
$('#deepDetectors').innerHTML = detRowsHtml(DATA.detectors.filter(d=>d.phase!=='fast'));

$('#lessonSummary').textContent = `${DATA.lessons.length} 条经验 · 覆盖 ${new Set(DATA.lessons.map(l=>l.cat)).size} 类题型`;
$('#lessonList').innerHTML = DATA.lessons.map(l=>`
  <div class="lesson">
    <span class="cat ${l.cat}" title="${esc(catTip(l.cat))}">${esc(catZh(l.cat))}</span>
    <div><div style="color:#33465f">${esc(l.tech)}</div>
    <div class="src">${esc(l.src||'')} · ${esc((l.snippet||'').slice(0,80))}</div></div>
  </div>`).join('') || '<div style="padding:16px;text-align:center;color:#7c8da4;font-size:12px">暂无经验</div>';

const io = new IntersectionObserver(es=>{es.forEach(en=>{if(en.isIntersecting){
  tabsEl.forEach(t=>t.classList.toggle('active',t.dataset.target===en.target.id));
}})},{rootMargin:'-100px 0px -60% 0px',threshold:0});
secs.forEach(s=>io.observe(s));
</script>
</body>
</html>"""


def do_selftest(args, cfg):
    """Run the bundled smoke-test challenges end to end."""
    tmp_db = os.path.join(PROJECT_ROOT, ".temp", "selftest.sqlite")
    os.makedirs(os.path.dirname(tmp_db), exist_ok=True)
    if os.path.exists(tmp_db):
        os.remove(tmp_db)
    os.environ["CTFPILOT_DB"] = tmp_db
    log("[selftest] isolated memory db: %s" % tmp_db)
    base = os.path.join(PROJECT_ROOT, "tests", "challs")
    results = []
    for name in sorted(os.listdir(base)):
        d = os.path.join(base, name)
        if not os.path.isdir(d):
            continue
        log("")
        log("==== selftest: %s ====" % name)
        rc = do_solve(_NS(dir=d, mode="auto", brain="mock", name=name,
                          flag_regex=None, write_trace=False), cfg)
        results.append((name, rc == 0))
    log("")
    log("==== selftest summary ====")
    ok = sum(1 for _n, s in results if s)
    for n, s in results:
        log("  %-24s %s" % (n, "PASS" if s else "FAIL"))
    log("passed %d/%d" % (ok, len(results)))
    from selftest_suite import run_module_selftests
    mod_results = run_module_selftests(globals(), cfg, tmp_db)
    log("module selftests: %d/%d" % (sum(1 for r in mod_results if r), len(mod_results)))
    rc = 0 if (ok == len(results) and results and all(mod_results)) else 1
    return rc


class _NS:
    def __init__(self, **kw):
        self.__dict__.update(kw)


def main():
    ap = argparse.ArgumentParser(prog="ctfpilot")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("solve")
    p.add_argument("dir")
    p.add_argument("--mode", choices=["auto", "fast", "deep"], default="auto")
    p.add_argument("--brain", choices=["auto", "llm", "mock"], default="auto")
    p.add_argument("--name")
    p.add_argument("--flag-regex")
    p.add_argument("--write-trace", action="store_true")
    p.add_argument("--benchmark", action="store_true",
                   help="unattended mode: no user interaction; print a "
                        "machine-parsable [benchmark] result line")
    p.add_argument("--json", action="store_true",
                   help="write _ctfpilot_result.json into the challenge dir "
                        "and print [json] <abs path>; with --run-id, write "
                        "an independent _ctfpilot_result.<run-id>.json")
    p.add_argument("--run-id", default="",
                   help="Host-generated unique id embedded in the solve "
                        "evidence and its filename (ASCII letters/digits/_/-)")
    p.add_argument("--allow-replay", dest="allow_replay",
                   action="store_true",
                   help="[evolve-20261117-43] skip the production replay "
                        "guard: a same-(name,dir,flag) re-solve of an "
                        "already-credited row is normally suppressed in "
                        "place (rsi-111 lesson, row 964); set this only "
                        "for self-certified deliberate replays (fixture "
                        "re-runs, reproduction experiments)")

    p = sub.add_parser("bench-pull")
    p.add_argument("--source", default="",
                   help="local:<pool_dir> | gh-org:<org> (e.g. "
                        "gh-org:CTF-Archives) | gh:<owner>/<repo>")
    p.add_argument("--pool", default="",
                   help="legacy: local challenge pool dir (one challenge per "
                        "subdir); same as --source local:<dir>")
    p.add_argument("--dest", required=True,
                   help="destination dir (pulled challenges + ledger land here)")
    p.add_argument("--tag", default="",
                   help="batch tag recorded in the ledger")

    p = sub.add_parser("dedup-diff")
    p.add_argument("--force", action="store_true",
                   help="preview a FORCED rebuild diff (still read-only; "
                        "the mutating path is load_index/force=True)")

    p = sub.add_parser("learn-writeup")
    p.add_argument("file")
    p.add_argument("--name")

    p = sub.add_parser("learning-status")
    p.add_argument("--name", required=True, help="challenge title")
    p.add_argument("--writeup", default="", help="optional exact writeup path")
    p.add_argument("--flag", default="",
                   help="optional accepted flag for exact ledger binding; never returned")

    p = sub.add_parser("recall")
    p.add_argument("--category")
    p.add_argument("--domain",
                   help="taxonomy domain id or label (ctf / data-sec / 数据安全): "
                        "aggregate recall over every category in the domain; "
                        "--category further narrows to one of them")
    p.add_argument("--query", help="signal keywords, e.g. 'NTRU lattice LLL'")
    p.add_argument("--db", dest="db", default="",
                   help="[ablation] 变体检索影子库路径（消融隔离检索面）；"
                        "默认不启用＝生产库")
    p.add_argument("--negative", action="store_true",
                   help="v0.8.0: 负向召回——返回类似题上失败过的模式")
    p.add_argument("--cross-domain", action="store_true",
                   help="v0.8.0: 跨域召回——主域为空时 fallback 到相关域")
    p.add_argument("--progressive-round", dest="progressive_round", type=int, default=0,
                   help="v0.8.0: 渐进式召回轮次（1=宽泛提示 2+=精准技术）")

    p = sub.add_parser("taxonomy")
    p.add_argument("action", nargs="?", default="list",
                   choices=["list", "audit", "suggest", "reclassify"],
                   help="list: full domain→category tree; "
                        "audit: health check (patterns compile, no orphan "
                        "categories in the ledger); "
                        "suggest: classify a new challenge/writeup text "
                        "(pattern vote + signal match, hints new-category "
                        "via KNOWLEDGE-OPS §6 when nothing hits); "
                        "reclassify: move ledger rows + lessons of a "
                        "challenge name to a registered category")
    p.add_argument("--text", default="",
                   help="suggest: 题面/新题解描述文本")
    p.add_argument("--file", default="",
                   help="suggest: 从文件读文本（优先于 --text）")
    p.add_argument("--name", default="",
                   help="reclassify: 题名（精确或包含匹配，含 writeup: 学习行与做题行）")
    p.add_argument("--category", default="",
                   help="reclassify: 目标题型（id/中文别名/domain/category 复合均可，须已注册）")
    p.add_argument("--dry-run", action="store_true",
                   help="reclassify: 只列迁移清单不写库")

    p = sub.add_parser("rebuild-knowledge")
    p.add_argument("dir", help="writeups directory (repo ctfpilot/writeups)")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--exclude", default="",
                   help="holdout JSON (lab holdout.json): listed writeups are "
                        "held out of the build -- writes to "
                        "skills/knowledge-holdout + isolated lessons DB; "
                        "production KB and recall are not touched")

    p = sub.add_parser("eval-retrieval")
    p.add_argument("writeups", nargs="?",
                   help="writeups dir (default: dir used by last rebuild-knowledge)")
    p.add_argument("--save-baseline", action="store_true")

    p = sub.add_parser("fixations")
    p.add_argument("--min", type=int, default=3)

    sub.add_parser("stats")
    sub.add_parser("selftest")

    p = sub.add_parser("dashboard")
    p.add_argument("--out", help="output HTML file path (default: CTFPilot-看板.html)")
    p.add_argument("--json", dest="as_json", action="store_true",
                   help="print the dashboard DATA blob as JSON instead of writing HTML")

    p = sub.add_parser("record-win")
    p.add_argument("--name", required=True, help="challenge name")
    p.add_argument("--category", required=True, help="category")
    p.add_argument("--flag", required=True, help="the confirmed flag")
    p.add_argument("--dir", default="", help="optional challenge directory")
    p.add_argument("--mode", default="manual", help="mode label for the ledger row")
    p.add_argument("--summary", default="", help="optional one-line summary")

    p = sub.add_parser("account-model")
    p.add_argument("dir", help="challenge directory (sidecar lives here)")
    p.add_argument("--name", default="", help="challenge name (default: dir basename)")
    p.add_argument("--flag", default="", help="solved flag (marks the round as solved)")
    p.add_argument("--category", default="", help="category label (default: sidecar/misc)")
    p.add_argument("--time-s", dest="time_s", type=float, default=None,
    help="wall-clock seconds the model channel spent")
    p.add_argument("--cost", dest="cost_tokens", type=int, default=None,
    help="LLM tokens the model channel spent (cost axis, evolve-20261116-05)")
    p.add_argument("--summary", default="", help="one-line solve summary")
    p.add_argument("--dead-end", dest="dead_end", action="append",
    help="repeatable 'tool:seconds[:note]' measurable dead end")

    p = sub.add_parser("adjudicate")
    p.add_argument("dir", help="challenge directory (result file lives there)")
    p.add_argument("--true-status", dest="true_status", required=True,
                   help="adjudicated verdict, e.g. 'NOT SOLVED (dynamic "
                        "$FLAG, offline-unverifiable)'")
    p.add_argument("--reason", required=True,
                   help="why the engine verdict is overridden")
    p.add_argument("--by", default="",
                   help="adjudicator identity line (default: timestamp)")
    p.add_argument("--set-solved", dest="set_solved", choices=["0", "1"],
                   help="also rewrite the top-level solved verdict")
    p.add_argument("--set-flag", dest="set_flag", default=None,
                   help="also rewrite the top-level flag ('' clears it)")
    p.add_argument("--original-solved", dest="original_solved", default=None,
                   help="pre-adjudication solved (default: auto-captured)")
    p.add_argument("--original-flag", dest="original_flag", default=None,
                   help="pre-adjudication flag, JSON-escaped safely "
                        "(default: auto-captured)")
    p.add_argument("--field", action="append",
                   help="repeatable extra adjudication field key=value")

    # [evolve-20261117-18] DB-row adjudication face: rows whose dir holds no _ctfpilot_result.json (the rsi-086 row-496 selftest-leak precedent) were unreachable by the dir face; this runs the identical surgery discipline ...
    p = sub.add_parser("adjudicate-db")
    p.add_argument("--db-row", dest="db_row", type=int, required=True,
                   help="challenges row id (ledger id, see stats/dashboard)")
    p.add_argument("--true-status", dest="true_status", required=True,
                   help="adjudicated verdict, e.g. 'NOT SOLVED (selftest "
                        "fixture leak, not a challenge)'")
    p.add_argument("--reason", required=True,
                   help="why the stored verdict is overridden")
    p.add_argument("--by", default="",
                   help="adjudicator identity line (default: timestamp)")
    p.add_argument("--set-solved", dest="set_solved", choices=["0", "1"],
                   help="also rewrite the row's solved verdict")
    p.add_argument("--set-flag", dest="set_flag", default=None,
                   help="also rewrite the row's flag ('' clears it)")
    p.add_argument("--field", action="append",
                   help="repeatable extra adjudication field key=value")

    p = sub.add_parser("challenge-detail")
    p.add_argument("--id", type=int, default=None, help="challenge ledger id")
    p.add_argument("--name", default=None, help="challenge name (latest record)")

    p = sub.add_parser("catalog")
    p.add_argument("--query", default="", help="题名/分类/通道/摘要的全库包含搜索")
    p.add_argument("--category", default="")
    p.add_argument("--status", choices=["all", "solved", "unsolved"], default="all")
    p.add_argument("--mode", default="")
    p.add_argument("--kind", choices=["all", "solve", "learn"], default="solve")
    p.add_argument("--name", dest="names", action="append", default=[])
    p.add_argument("--require-flag", dest="require_flag", action="store_true")
    p.add_argument("--sort", choices=["recent", "name", "category"], default="recent")
    p.add_argument("--limit", type=int, default=50, help="0 = 全部匹配项；分页单页最多 200")
    p.add_argument("--offset", type=int, default=0)
    p.add_argument("--names-only", dest="names_only", action="store_true",
                   help="只返回全部匹配题名，供“选择全部筛选结果”使用")

    p = sub.add_parser("drill")
    p.add_argument("action", nargs="?", default="status",
                   choices=["plan", "report", "finish", "abort", "status", "list"])
    p.add_argument("--archive", default="", help="成果档案 ID（dr-...）")
    p.add_argument("--json", dest="json_payload", default="", help="plan: {items,filters}")
    p.add_argument("--name", default="", help="report: 档案内题名")
    p.add_argument("--result", default="", help="report: solved|failed|missing|skipped")
    p.add_argument("--summary", default="", help="report: 解题与知识摘要")
    p.add_argument("--writeup", default="", help="report: 已落盘 writeup 的真实路径")
    p.add_argument("--note", default="", help="finish/abort: 收尾说明")
    p.add_argument("--limit", type=int, default=50, help="list: 0 = 全部档案")

    p = sub.add_parser("lesson-detail")
    p.add_argument("--id", type=int, required=True,
                   help="lesson id (dashboard lessons[].id)")


    p = sub.add_parser("eval-suite")
    p.add_argument("--save-baseline", action="store_true",
                   help="record the current snapshot as the new baseline "
                        "(after intentional improvements)")
    p.add_argument("--evidence-out", dest="evidence_out", default=None,
                   help="write an immutable hash-verified run record; the "
                        "target must not already exist")

    p = sub.add_parser("evidence-verify")
    p.add_argument("record", help="immutable eval-suite run record JSON")
    p.add_argument("--hash-only", dest="hash_only", action="store_true",
                   help="verify immutable hashes and PASS only; do not compare "
                        "the historical candidate against the current worktree")

    p = sub.add_parser("rsi")
    p.add_argument("action", nargs="?", default="cycle",
                   choices=["cycle", "list", "approve", "reject", "adopt"])
    p.add_argument("pid", nargs="?", default=None,
                   help="proposal id (for approve/reject/adopt)")
    p.add_argument("--status", help="list filter: proposed|approved|rejected|adopted")
    p.add_argument("--note", default="", help="free-text note recorded in history")
    p.add_argument("--chain-json", dest="chain_json", default=None,
                    help="adopt: JSON object with version-chain payload "
                         "(winner/rollback/evidence/next_candidates); "
                         "ledger+chain commit together or not at all")
    # [evolve-20261117-16] adoption snapshots: the CLI hashes the round's REAL files into skills/rsi/snapshots/<pid>/ and guards every sha256 the rollback text claims against them -- replaces the hand-computed hash that ...
    p.add_argument("--candidate-file", dest="candidate_files_cli",
                   action="append", default=None,
                   help="adopt: an engine file this round CHANGED; hashed, "
                        "snapshotted durably, and guard-checked against the "
                        "rollback text (repeatable)")
    p.add_argument("--incumbent-file", dest="incumbent_files_cli",
                   action="append", default=None,
                   help="adopt: a pre-round snapshot file for rollback; "
                        "hashed + guard-checked the same way (repeatable)")
    p.add_argument("--limit", type=int, default=50)

    p = sub.add_parser("arena")
    p.add_argument("action", nargs="?", default="stats",
    choices=["register", "pull", "record", "stats"])
    p.add_argument("--name", help="register/record: challenge name")
    p.add_argument("--category", help="register/record: category")
    p.add_argument("--source", default="",
    help="register: source tag (pool dir / gh:owner/repo / manual)")
    p.add_argument("--tier", choices=["easy", "normal", "hard"],
    help="register: manual tier override")
    p.add_argument("--dest", help="pull: destination dir (same as bench-pull)")
    p.add_argument("--fail", action="store_true",
    help="record: outcome was a failure")
    p.add_argument("--fast", action="store_true",
    help="record: solved via fast path only")
    p.add_argument("--time", dest="time_s", type=float, default=None,
    help="record: wall-clock seconds (practice clock, cost axis companion)")
    p.add_argument("--cost", dest="cost_tokens", type=int, default=None,
    help="record: LLM tokens spent (cost axis, evolve-20261116-05)")

    # [redrill] k-fold 交叉重刷训练协议 (详见 redrill.py 模块头注释的
    # 设计溯源; agent 侧只允许 runner 动作词, 面板/审计走全部动作)
    p = sub.add_parser("redrill")
    p.add_argument("action", nargs="?", default="status",
                   choices=["plan", "begin", "verify", "fast-try", "hint",
                            "record", "fold-done", "control", "status",
                            "finalize", "abandon", "audit", "diag",
                            "archives", "archive", "selftest"])
    p.add_argument("--slot", help="agent action: slot id (S01..)")
    p.add_argument("--flag", default="",
                   help="verify: candidate flag; engine never echoes the truth")
    p.add_argument("--via", choices=["fast", "manual", "fail", "missing"],
                   help="record: outcome path; fast/manual require engine "
                        "verify evidence")
    p.add_argument("--note", default="", help="record: optional note")
    p.add_argument("--level", type=int, default=0, help="hint: force level 1..3")
    p.add_argument("--seed", type=int, default=42, help="plan: fold shuffle seed")
    p.add_argument("--name", dest="names", action="append", default=[],
                   help="plan: 只从指定已解题建 campaign，可重复；不传沿用原全题库行为")
    p.add_argument("--campaign", default="", help="archive: 历史 campaign ID")
    p.add_argument("--limit", type=int, default=50, help="archives: 0 = 全部")
    p.add_argument("--folds", type=int, default=5, help="plan: fold count")
    p.add_argument("--fold-size", dest="fold_size", type=int, default=10,
                   help="plan: max challenges per fold")
    p.add_argument("--sandbox", default="", help="plan/selftest: sandbox root override")
    p.add_argument("--registry", default="", help="plan/selftest: arena registry override")
    p.add_argument("--dry-run", dest="dry_run", action="store_true",
                   help="plan: preview folds/groups/missing WITHOUT creating the campaign state")
    p.add_argument("--pause", action="store_true", help="control")
    p.add_argument("--abort", action="store_true", help="control")
    p.add_argument("--continue", dest="continue_", action="store_true", help="control")
    p.add_argument("--skip-slot", dest="skip_slot", default="", help="control: mark slot skipped")
    p.add_argument("--as-json", dest="as_json", action="store_true",
                   help="status/audit: machine-readable output")
    p.add_argument("--sessions", nargs="*", default=[],
                   help="audit: session jsonl paths")

    p = sub.add_parser("research")
    p.add_argument("action", nargs="?", default="list",
                   choices=["add", "evidence", "ingest", "list"])
    p.add_argument("topic", nargs="?", default=None, help="topic title")
    p.add_argument("--category", default="misc", help="add: category tag")
    p.add_argument("--source", default="manual", help="add: origin tag")
    p.add_argument("--pointer", default="", help="evidence: source pointer")
    p.add_argument("--kind", default="local-file",
                   help="evidence: local-file | url | writeup")
    p.add_argument("--status", help="list filter: queued|drafting|ready-ingest|ingested")
    p.add_argument("--limit", type=int, default=50)

    # [ctf2 2026-12-21] CTF2 (dasctf.com) 开放平台 REST 直连：解题框架直接 调用赛事平台接口（Bearer 鉴权，token 只从 env/config 读、不落日志）。
    p = sub.add_parser("ctf2")
    p.add_argument("action", nargs="?", default="me",
                   choices=["me", "ping", "request",
                           "next-challenges", "competitions",
                           "competition-detail",
                           "practice-read", "practice-attachment",
                           "practice-start-env", "practice-get-env",
                           "practice-delete-env",
                           "practice-submit", "agent-note",
                           "competition-read", "competition-start-env",
                           "competition-get-env", "competition-delete-env",
                           "competition-submit", "dashboard",
                           "session-create", "session-get",
                           "auto-bootstrap", "web-oracle",
                           "swarm-plan", "swarm-status"])
    p.add_argument("--method", default="GET",
                   help="request: HTTP 动词（GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS）")
    p.add_argument("--path", default="",
                   help="request/competition-detail: 相对路径，如 /agent/me/ 或比赛 id")
    p.add_argument("--body", default="",
                   help="request: JSON 字符串或原始文本请求体")
    p.add_argument("--param", action="append", default=[],
                   help="request: 查询参数 k=v（可重复）")
    p.add_argument("--ground-id", default="", help="practice-*: 练习题库 id")
    p.add_argument("--challenge-id", default="", help="practice-*: 题目 id")
    p.add_argument("--file-id", default="", help="practice-attachment: 附件文件 id")
    p.add_argument("--dest", default="",
                   help="auto-bootstrap: 工作空间根目录；引擎在此按题名建子目录并下载附件")
    p.add_argument("--competition-id", default="", help="competition-*: 比赛 id")
    p.add_argument("--stage-id", default="", help="competition-*: 阶段 id")
    p.add_argument("--flag", default="", help="practice-submit/competition-submit: 确认 flag")
    p.add_argument("--kind", default="result", help="agent-note: plan|finding|result")
    p.add_argument("--note-body", default="", help="agent-note: 笔记正文（≤2000 字）")
    p.add_argument("--out", default="", help="dashboard: 输出 HTML 文件路径")
    p.add_argument("--base-url", default="",
                   help="覆盖 base_url（默认 config ctf2.base_url / env CTF2_API_BASE）")
    p.add_argument("--timeout", type=int, default=0,
                   help="覆盖单次请求超时秒数")
    p.add_argument("--max-chars", type=int, default=0,
                   help="覆盖响应体截断字符数")
    p.add_argument("--as-json", dest="as_json", action="store_true",
                   help="me/ping: 首行单行 JSON（Host 桥用）")
    p.add_argument("--session-token", default="",
                   help="session-create/get/auto-bootstrap: 会话句柄")
    p.add_argument("--url", default="",
                   help="web-oracle: 靶机 URL")
    p.add_argument("--round", dest="round_num", type=int, default=1,
                   help="web-oracle: 自适应轮次（1=框架识别 2=漏洞利用 3=最终利用）")
    p.add_argument("--batch-size", dest="batch_size", type=int, default=0,
                   help="swarm-plan: no-env 批次大小（0=默认 12）")
    p.add_argument("--source", default="practice",
                   help="swarm-plan: practice / competition / auto")

    # [ablation 2026-12-01] 消融测试引擎的两族 CLI 入口： refine = 题库知识描述精炼（生成预设产候选 → ctf-quick 消融 → 评价预设审 → 择优进生产知识）； evolve = harness/预设/插件自身的 RSI 演进（万物皆可演进，机器口径 eval-suite + 会话口径 ctf-quick 双通道消融）。
    p = sub.add_parser("refine")
    p.add_argument("action", nargs="?", default="status",
                   choices=["plan", "submit", "material", "ablate-begin", "report",
                            "eval-submit", "eval-brief", "verdict",
                            "finalize", "status", "list", "abort"])
    p.add_argument("--name", help="plan: 台账目标题名（已解且有 flag 才可精炼）")
    p.add_argument("--trial", default="", help="trial id（ab-NNNN）")
    p.add_argument("--variant", default="", help="ablate-begin/report/eval-submit: variant id")
    p.add_argument("--round", dest="round", type=int, default=1, help="轮次")
    p.add_argument("--rounds", dest="rounds", type=int, default=2,
                   help="plan: 消融轮数（默认 2）")
    p.add_argument("--correct", choices=["0", "1"], default=None,
                   help="report: agent 自报（引擎按台账正解物理复核并覆盖）")
    p.add_argument("--item", default="", help="report: 题名（默认取 trial 目标）")
    p.add_argument("--note", default="", help="report: 备注")
    p.add_argument("--json", dest="json_payload", default="",
                   help="submit/eval-submit: JSON 载荷")
    p.add_argument("--prompt", default="",
                   help="plan: 用户额外提示词（生成/演进会话可见，不进引擎逻辑）")
    p.add_argument("--confirm", action="store_true",
                   help="finalize: 确认写入生产知识库")
    p.add_argument("--limit", type=int, default=50)
    p.add_argument("--as-json", dest="as_json", action="store_true",
                   help="status/list/material/verdict: 首行单行 JSON（面板/Host 桥用）")

    p = sub.add_parser("evolve")
    p.add_argument("action", nargs="?", default="status",
                   choices=["targets", "plan", "submit", "ablate",
                            "apply", "release", "bench", "eval-submit",
                            "eval-brief", "verdict", "adopt", "revert",
                            "status", "list", "abort"])
    p.add_argument("--target", default="",
                   help="plan: 演进目标 key（targets 可查注册表）")
    p.add_argument("--freeze", default="",
                   help="plan: 会话口径冻结题集（逗号分隔的已解题名；report 需正解复核）")
    p.add_argument("--trial", default="", help="trial id（ev-NNNN）")
    p.add_argument("--variant", default="", help="eval-submit: variant id")
    p.add_argument("--round", dest="round", type=int, default=1)
    p.add_argument("--rounds", dest="rounds", type=int, default=1)
    p.add_argument("--json", dest="json_payload", default="",
                   help="submit/eval-submit: JSON 载荷")
    p.add_argument("--prompt", default="", help="plan: 用户额外提示词")
    p.add_argument("--confirm", action="store_true", help="adopt: 确认落盘")
    p.add_argument("--limit", type=int, default=50)
    p.add_argument("--as-json", dest="as_json", action="store_true")

    p2 = sub.add_parser("ablation-selftest",
                        help="消融引擎自检（隔离 root，零生产写入）")
    p2.add_argument("--root", default="",
                    help="自检隔离目录（默认系统临时目录）")
    p3 = sub.add_parser("refinery-selftest",
                        help="全库选题与三类产物档案自检（隔离 root，零生产写入）")
    p3.add_argument("--root", default="")


    args = ap.parse_args()
    cfg = load_config()
    if args.cmd == "solve":
        sys.exit(do_solve(args, cfg))
    elif args.cmd == "bench-pull":
        sys.exit(do_bench_pull(args, cfg))
    elif args.cmd == "dedup-diff":
        sys.exit(do_dedup_diff(args, cfg))
    elif args.cmd == "learn-writeup":
        sys.exit(do_learn_writeup(args, cfg))
    elif args.cmd == "learning-status":
        sys.exit(do_learning_status(args, cfg))
    elif args.cmd == "recall":
        sys.exit(do_recall(args, cfg))
    elif args.cmd == "taxonomy":
        sys.exit(do_taxonomy(args, cfg))
    elif args.cmd == "rebuild-knowledge":
        sys.exit(do_rebuild_knowledge(args, cfg))
    elif args.cmd == "eval-retrieval":
        sys.exit(do_eval_retrieval(args, cfg))
    elif args.cmd == "fixations":
        sys.exit(do_fixations(args, cfg))
    elif args.cmd == "stats":
        sys.exit(do_stats(args, cfg))
    elif args.cmd == "selftest":
        sys.exit(do_selftest(args, cfg))
    elif args.cmd == "dashboard":
        sys.exit(do_dashboard(args, cfg))
    elif args.cmd == "record-win":
        sys.exit(do_record_win(args, cfg))
    elif args.cmd == "account-model":
        sys.exit(do_account_model(args, cfg))
    elif args.cmd == "adjudicate":
        sys.exit(do_adjudicate(args, cfg))
    elif args.cmd == "adjudicate-db":
        sys.exit(do_adjudicate_db(args, cfg))
    elif args.cmd == "challenge-detail":
        sys.exit(do_challenge_detail(args, cfg))
    elif args.cmd == "catalog":
        sys.exit(do_catalog(args, cfg))
    elif args.cmd == "drill":
        sys.exit(do_drill(args, cfg))
    elif args.cmd == "lesson-detail":
        sys.exit(do_lesson_detail(args, cfg))
    elif args.cmd == "eval-suite":
        sys.exit(do_eval_suite(args, cfg))
    elif args.cmd == "evidence-verify":
        sys.exit(do_evidence_verify(args, cfg))
    elif args.cmd == "rsi":
        sys.exit(do_rsi(args, cfg))
    elif args.cmd == "arena":
        sys.exit(do_arena(args, cfg))
    elif args.cmd == "redrill":
        sys.exit(do_redrill(args, cfg))
    elif args.cmd == "research":
        sys.exit(do_research(args, cfg))
    elif args.cmd == "ctf2":
        sys.exit(do_ctf2(args, cfg))
    elif args.cmd == "refine":
        sys.exit(do_refine(args, cfg))
    elif args.cmd == "evolve":
        sys.exit(do_evolve(args, cfg))
    elif args.cmd == "ablation-selftest":
        sys.exit(do_ablation_selftest(args, cfg))
    elif args.cmd == "refinery-selftest":
        sys.exit(do_refinery_selftest(args, cfg))


_CTF2_UNSAFE_NAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')


def _ctf2_safe_name(name, fallback="challenge", limit=80):
    s = _CTF2_UNSAFE_NAME_RE.sub("_", str(name or "")).strip(" .")
    return (s[:limit].rstrip(" .") if s else "") or fallback


def _ctf2_fetch_attachments(dest_root, name, files, ground_id, challenge_id,
                            source="practice", cfg=None):
    """Create <dest_root>/<challenge name>/ and download the CTF2 attachments
    into it. Returns {challenge_dir, downloaded:[{name,id,size,path}],
    download_errors:[{id,name,error}]}."""
    import urllib.request
    from core import ctf2api as _C2
    root = os.path.abspath(dest_root)
    safe = _ctf2_safe_name(name, fallback="challenge-" + str(challenge_id or "x")[:8])
    out_dir = os.path.join(root, safe)
    os.makedirs(out_dir, exist_ok=True)
    downloaded, errors = [], []
    for i, f in enumerate(files or []):
        if not isinstance(f, dict):
            continue
        fid = str(f.get("id") or "")
        finfo = f.get("file") if isinstance(f.get("file"), dict) else {}
        raw_name = finfo.get("original_name") or f.get("name") or fid or ("file%d" % i)
        fname = _ctf2_safe_name(raw_name, fallback="file%d" % i, limit=120)
        url = str(f.get("download_url") or f.get("url") or f.get("file_url") or "")
        if not url and fid and ground_id and challenge_id and source == "practice":
            try:
                r = _C2.practice_attachment_url(ground_id, challenge_id, fid, cfg=cfg)
                dd = (r or {}).get("data") or {}
                inner = dd.get("data") if isinstance(dd, dict) and isinstance(dd.get("data"), dict) else dd
                if isinstance(inner, dict):
                    url = str(inner.get("download_url") or inner.get("url") or inner.get("file_url") or "")
            except Exception:
                url = ""
        if not url:
            errors.append({"id": fid, "name": fname, "error": "no download url"})
            continue
        try:
            rq = urllib.request.Request(url, headers={"User-Agent": "ctfpilot"})
            with urllib.request.urlopen(rq, timeout=30) as resp:
                blob = resp.read()
            path = os.path.join(out_dir, fname)
            with open(path, "wb") as fh:
                fh.write(blob)
            downloaded.append({"name": fname, "id": fid, "size": len(blob), "path": path})
        except Exception as e:
            errors.append({"id": fid, "name": fname, "error": str(e)[:160]})
    return {"challenge_dir": out_dir, "downloaded": downloaded,
            "download_errors": errors}


def do_ctf2(args, cfg):
    """CTF2 (dasctf.com) 开放平台 REST 直连入口。"""
    from core import ctf2api as C2

    ctf2_cfg = cfg.get("ctf2", {}) or {}
    action = args.action or "me"
    as_json = bool(getattr(args, "as_json", False))

    def _emit(obj):
        if as_json:
            log(json.dumps(obj, ensure_ascii=False))
        else:
            log(json.dumps(obj, ensure_ascii=False, indent=2))
        return 0

    try:
        if action == "me":
            data = C2.me(cfg=ctf2_cfg)
            return _emit({"ok": True, "action": "me", "data": data})
        if action == "ping":
            data = C2.me(cfg=ctf2_cfg)
            # 精简：只回关键字段，避免把整页身份信息灌进上下文
            keys = ("id", "name", "username", "team", "role", "avatar",
                    "email", "created", "score", "rank")
            slim = {k: data.get(k) for k in keys if k in data} if isinstance(data, dict) else data
            return _emit({"ok": True, "action": "ping", "data": slim})
        if action == "next-challenges":
            data = C2.next_challenges(cfg=ctf2_cfg)
            return _emit({"ok": True, "action": "next-challenges", "data": data})
        if action == "competitions":
            data = C2.competitions(cfg=ctf2_cfg)
            return _emit({"ok": True, "action": "competitions", "data": data})
        if action == "competition-detail":
            cid = (getattr(args, "path", "") or "").strip()
            if not cid:
                log("[ctf2][error] competition-detail requires the competition id "
                    "(pass as --path /<competition-id>)")
                return 2
            data = C2.competition_detail(cid, cfg=ctf2_cfg)
            return _emit({"ok": True, "action": "competition-detail",
                         "competition_id": cid, "data": data})
        if action == "practice-read":
            g, c = (getattr(args, "ground_id", "") or "").strip(), \
                   (getattr(args, "challenge_id", "") or "").strip()
            if not g or not c:
                log("[ctf2][error] practice-read requires --ground-id and --challenge-id")
                return 2
            return _emit({"ok": True, "action": "practice-read",
                         "data": C2.practice_challenge(g, c, cfg=ctf2_cfg)})
        if action == "practice-attachment":
            g, c, f = (getattr(args, "ground_id", "") or "").strip(), \
                      (getattr(args, "challenge_id", "") or "").strip(), \
                      (getattr(args, "file_id", "") or "").strip()
            if not (g and c and f):
                log("[ctf2][error] practice-attachment requires --ground-id "
                    "--challenge-id --file-id")
                return 2
            return _emit({"ok": True, "action": "practice-attachment",
                         "data": C2.practice_attachment_url(g, c, f, cfg=ctf2_cfg)})
        if action == "practice-start-env":
            g, c = (getattr(args, "ground_id", "") or "").strip(), \
                   (getattr(args, "challenge_id", "") or "").strip()
            if not (g and c):
                log("[ctf2][error] practice-start-env requires --ground-id "
                    "--challenge-id")
                return 2
            return _emit({"ok": True, "action": "practice-start-env",
                         "data": C2.practice_start_environment(g, c, cfg=ctf2_cfg)})
        if action == "practice-get-env":
            g, c = (getattr(args, "ground_id", "") or "").strip(), \
                   (getattr(args, "challenge_id", "") or "").strip()
            if not (g and c):
                log("[ctf2][error] practice-get-env requires --ground-id "
                    "--challenge-id")
                return 2
            return _emit({"ok": True, "action": "practice-get-env",
                         "data": C2.practice_get_environment(g, c, cfg=ctf2_cfg)})
        if action == "practice-delete-env":
            g, c = (getattr(args, "ground_id", "") or "").strip(), \
                   (getattr(args, "challenge_id", "") or "").strip()
            if not (g and c):
                log("[ctf2][error] practice-delete-env requires --ground-id "
                    "--challenge-id")
                return 2
            return _emit({"ok": True, "action": "practice-delete-env",
                         "data": C2.practice_delete_environment(g, c, cfg=ctf2_cfg)})
        if action == "practice-submit":
            g, c, f = (getattr(args, "ground_id", "") or "").strip(), \
                      (getattr(args, "challenge_id", "") or "").strip(), \
                      (getattr(args, "flag", "") or "").strip()
            if not (g and c and f):
                log("[ctf2][error] practice-submit requires --ground-id "
                    "--challenge-id --flag")
                return 2
            return _emit({"ok": True, "action": "practice-submit",
                         "data": C2.practice_submit(g, c, f, cfg=ctf2_cfg)})
        if action == "agent-note":
            kind = (getattr(args, "kind", "") or "result").strip() or "result"
            body = (getattr(args, "note_body", "") or "").strip()
            if not body:
                log("[ctf2][error] agent-note requires --note-body")
                return 2
            return _emit({"ok": True, "action": "agent-note",
                         "data": C2.agent_note(kind, body, cfg=ctf2_cfg)})
        if action == "competition-read":
            comp, stage, ch = (getattr(args, "competition_id", "") or "").strip(), \
                              (getattr(args, "stage_id", "") or "").strip(), \
                              (getattr(args, "challenge_id", "") or "").strip()
            if not (comp and stage):
                log("[ctf2][error] competition-read requires --competition-id "
                    "--stage-id")
                return 2
            if ch:
                return _emit({"ok": True, "action": "competition-read",
                             "data": C2.agent_competition_challenge(
                                 comp, stage, ch, cfg=ctf2_cfg)})
            return _emit({"ok": True, "action": "competition-read",
                         "data": C2.agent_competition_challenges(
                             comp, stage, cfg=ctf2_cfg)})
        if action == "competition-start-env":
            comp, stage, ch = (getattr(args, "competition_id", "") or "").strip(), \
                              (getattr(args, "stage_id", "") or "").strip(), \
                              (getattr(args, "challenge_id", "") or "").strip()
            if not (comp and stage and ch):
                log("[ctf2][error] competition-start-env requires --competition-id "
                    "--stage-id --challenge-id")
                return 2
            return _emit({"ok": True, "action": "competition-start-env",
                         "data": C2.agent_competition_start_environment(
                             comp, stage, ch, cfg=ctf2_cfg)})
        if action == "competition-get-env":
            comp, stage, ch = (getattr(args, "competition_id", "") or "").strip(), \
                              (getattr(args, "stage_id", "") or "").strip(), \
                              (getattr(args, "challenge_id", "") or "").strip()
            if not (comp and stage and ch):
                log("[ctf2][error] competition-get-env requires --competition-id "
                    "--stage-id --challenge-id")
                return 2
            return _emit({"ok": True, "action": "competition-get-env",
                         "data": C2.agent_competition_get_environment(
                             comp, stage, ch, cfg=ctf2_cfg)})
        if action == "competition-delete-env":
            comp, stage, ch = (getattr(args, "competition_id", "") or "").strip(), \
                              (getattr(args, "stage_id", "") or "").strip(), \
                              (getattr(args, "challenge_id", "") or "").strip()
            if not (comp and stage and ch):
                log("[ctf2][error] competition-delete-env requires --competition-id "
                    "--stage-id --challenge-id")
                return 2
            return _emit({"ok": True, "action": "competition-delete-env",
                         "data": C2.agent_competition_delete_environment(
                             comp, stage, ch, cfg=ctf2_cfg)})
        if action == "competition-submit":
            comp, stage, ch, f = (getattr(args, "competition_id", "") or "").strip(), \
                                 (getattr(args, "stage_id", "") or "").strip(), \
                                 (getattr(args, "challenge_id", "") or "").strip(), \
                                 (getattr(args, "flag", "") or "").strip()
            if not (comp and stage and ch and f):
                log("[ctf2][error] competition-submit requires --competition-id "
                    "--stage-id --challenge-id --flag")
                return 2
            return _emit({"ok": True, "action": "competition-submit",
                         "data": C2.agent_competition_submit(
                             comp, stage, ch, f, cfg=ctf2_cfg)})
        if action == "dashboard":
            data = C2.dashboard_data(cfg=ctf2_cfg)
            # 数据通道（面板用）：--as-json 直接返回 JSON，不生成 HTML。
            # 产物通道（浏览器看板）：显式 --out 生成 HTML 到 engineDir。
            if as_json:
                return _emit({"ok": True, "action": "dashboard", "data": data})
            out_html = (getattr(args, "out", "") or "").strip()
            if not out_html:
                out_html = os.path.join(PROJECT_ROOT, "CTF2-看板.html")
            html = C2.build_ctf2_dashboard_html(data)
            with open(out_html, "w", encoding="utf-8") as f:
                f.write(html)
            log("[ctf2-dashboard] wrote %s (%d bytes)" % (out_html, len(html)))
            return _emit({"ok": True, "action": "dashboard", "html_path": out_html})

        # ---- v0.8.0: platform session handle ----
        if action == "session-create":
            store = get_stores(cfg)
            source = (getattr(args, "source", "") or "practice").strip()
            g = (getattr(args, "ground_id", "") or "").strip()
            c = (getattr(args, "challenge_id", "") or "").strip()
            comp = (getattr(args, "competition_id", "") or "").strip()
            stage = (getattr(args, "stage_id", "") or "").strip()
            token = store.create_ctf2_session(
                source=source, ground_id=g, challenge_id=c,
                competition_id=comp, stage_id=stage)
            return _emit({"ok": True, "action": "session-create",
                         "session_token": token})

        if action == "session-get":
            token = (getattr(args, "session_token", "") or "").strip()
            if not token:
                log("[ctf2][error] session-get requires --session-token")
                return 2
            store = get_stores(cfg)
            sess = store.get_ctf2_session(token)
            if not sess:
                return _emit({"ok": False, "action": "session-get",
                              "error": "session not found"})
            return _emit({"ok": True, "action": "session-get", "data": sess})

        if action == "auto-bootstrap":
            """One-call bootstrap: create session + read challenge + start env
            (if container) + return all context. Agent never needs to call
            me/next-challenges/practice-read/get-env/start-env individually."""
            store = get_stores(cfg)
            source = (getattr(args, "source", "") or "practice").strip()
            g = (getattr(args, "ground_id", "") or "").strip()
            c = (getattr(args, "challenge_id", "") or "").strip()
            comp = (getattr(args, "competition_id", "") or "").strip()
            stage = (getattr(args, "stage_id", "") or "").strip()
            token = (getattr(args, "session_token", "") or "").strip()

            # If no token, create one
            if not token:
                token = store.create_ctf2_session(
                    source=source, ground_id=g, challenge_id=c,
                    competition_id=comp, stage_id=stage)
            else:
                sess = store.get_ctf2_session(token)
                if not sess:
                    return _emit({"ok": False, "action": "auto-bootstrap",
                                  "error": "session not found"})
                # Reuse existing IDs from session
                g = g or sess.get("ground_id", "")
                c = c or sess.get("challenge_id", "")
                comp = comp or sess.get("competition_id", "")
                stage = stage or sess.get("stage_id", "")

            result = {"ok": True, "action": "auto-bootstrap",
                      "session_token": token, "source": source}

            # Read challenge
            if source == "competition" or comp:
                if not (comp and stage and c):
                    return _emit({"ok": False, "action": "auto-bootstrap",
                                  "error": "competition mode requires --competition-id --stage-id --challenge-id"})
                chal_data = C2.agent_competition_challenge(comp, stage, c, cfg=ctf2_cfg)
                inner = chal_data.get("data", {}) if isinstance(chal_data, dict) else {}
                inner = inner.get("data", inner) if isinstance(inner, dict) else {}
                result["name"] = inner.get("name", "")
                result["description"] = inner.get("description", "")
                result["category"] = inner.get("category", "")
                result["has_container"] = inner.get("has_container", False)
                result["files"] = inner.get("files", [])
            else:
                if not (g and c):
                    return _emit({"ok": False, "action": "auto-bootstrap",
                                  "error": "practice mode requires --ground-id --challenge-id"})
                chal_data = C2.practice_challenge(g, c, cfg=ctf2_cfg)
                inner = chal_data.get("data", {}) if isinstance(chal_data, dict) else {}
                inner = inner.get("data", inner) if isinstance(inner, dict) else {}
                result["name"] = inner.get("name", "")
                result["description"] = inner.get("description", "")
                result["category"] = inner.get("category", "")
                result["has_container"] = inner.get("has_container", False)
                result["files"] = inner.get("files", [])

            _dest = (getattr(args, "dest", "") or "").strip()
            if _dest:
                try:
                    result.update(_ctf2_fetch_attachments(
                        _dest, result.get("name") or c or "challenge",
                        result.get("files") or [], g, c, source=source,
                        cfg=ctf2_cfg))
                except Exception as _e:
                    result["challenge_dir_error"] = str(_e)[:200]

            # Start environment if container
            if result.get("has_container"):
                try:
                    if source == "competition" or comp:
                        env_data = C2.agent_competition_start_environment(
                            comp, stage, c, cfg=ctf2_cfg)
                    else:
                        env_data = C2.practice_start_environment(
                            g, c, cfg=ctf2_cfg)
                    env_inner = env_data.get("data", {}) if isinstance(env_data, dict) else {}
                    env_inner = env_inner.get("data", env_inner) if isinstance(env_inner, dict) else {}
                    result["env_access_url"] = env_inner.get("access_url", "")
                    result["env_remaining_s"] = env_inner.get("remaining_seconds", 0)
                    # Update session
                    store.update_ctf2_session_env(
                        token, access_url=result["env_access_url"],
                        remaining_s=result["env_remaining_s"])
                except C2.Ctf2Error as e:
                    result["env_error"] = "%s: %s" % (e.kind, e.message)

            # Update session with challenge metadata
            store.conn.execute(
                "UPDATE ctf2_sessions SET challenge_name=?, challenge_category=?, "
                "challenge_description=?, updated_at=? WHERE session_token=?",
                (result.get("name", ""), result.get("category", ""),
                 result.get("description", ""), time.time(), token))
            store.conn.commit()

            return _emit(result)

        if action == "web-oracle":
            """Response oracle: classify HTTP responses and suggest targeted probes."""
            try:
                from fastpath.web_oracle import probe_framework, generate_payloads
                url = (getattr(args, "url", "") or "").strip()
                round_num = getattr(args, "round_num", 1) or 1
                if round_num == 1:
                    if not url:
                        log("[ctf2][error] web-oracle requires --url <target-url>")
                        return 2
                    oracle_result = probe_framework(url)
                    payloads = generate_payloads(oracle_result, round_num=1)
                    return _emit({"ok": True, "action": "web-oracle",
                                  "oracle": oracle_result, "payloads": payloads})
                else:
                    # Round 2+: need oracle result from round 1
                    # Agent passes oracle result as --body JSON
                    oracle_json = (getattr(args, "body", "") or "").strip()
                    if oracle_json:
                        try:
                            oracle_result = json.loads(oracle_json)
                        except ValueError:
                            return _emit({"ok": False, "action": "web-oracle",
                                          "error": "invalid oracle JSON in --body"})
                    else:
                        return _emit({"ok": False, "action": "web-oracle",
                                      "error": "round 2+ requires oracle result as --body JSON"})
                    payloads = generate_payloads(oracle_result, round_num=round_num)
                    return _emit({"ok": True, "action": "web-oracle",
                              "payloads": payloads})
            except ImportError as e:
                log("[ctf2][error] web-oracle module not found: %s" % e)
                return _emit({"ok": False, "action": "web-oracle",
                              "error": "web_oracle module not available"})
            except Exception as e:
                log("[ctf2][error] web-oracle failed: %s: %s" % (type(e).__name__, e))
                return _emit({"ok": False, "action": "web-oracle",
                              "error": "%s: %s" % (type(e).__name__, str(e)[:200])})

        if action == "swarm-plan":
            """Partition unsolved challenges into no-env and env groups for parallel solving."""
            try:
                source = (getattr(args, "source", "") or "auto").strip()
                if source == "competition":
                    # Competition mode: pull from competitions
                    comps = C2.competitions(cfg=ctf2_cfg)
                    comp_list = comps.get("data", {}).get("items", []) if isinstance(comps, dict) else []
                    entered = next((c for c in comp_list if c.get("entered")), comp_list[0] if comp_list else None)
                    if not entered:
                        return _emit({"ok": False, "action": "swarm-plan", "error": "no competition available"})
                    # Get first stage
                    detail = C2.competition_detail(entered["id"], cfg=ctf2_cfg)
                    stages = detail.get("data", {}).get("stages", []) if isinstance(detail, dict) else []
                    stage = stages[0] if stages else None
                    if not stage:
                        return _emit({"ok": False, "action": "swarm-plan", "error": "no stage available"})
                    chs = C2.agent_competition_challenges(entered["id"], stage["id"], cfg=ctf2_cfg)
                    items = chs.get("data", {}).get("items", []) if isinstance(chs, dict) else []
                else:
                    # Practice mode: pull from next-challenges
                    nc = C2.next_challenges(cfg=ctf2_cfg)
                    items = nc.get("data", {}).get("items", []) if isinstance(nc, dict) else []

                # Partition by has_container
                no_env = []
                env = []
                for item in items:
                    if item.get("is_solved"):
                        continue
                    if item.get("has_container"):
                        env.append({
                            "id": item.get("id", ""),
                            "name": item.get("name", ""),
                            "category": item.get("category", ""),
                            "ground_id": item.get("practice_ground_id", ""),
                            "competition_id": item.get("competition_id", ""),
                            "has_container": True,
                        })
                    else:
                        no_env.append({
                            "id": item.get("id", ""),
                            "name": item.get("name", ""),
                            "category": item.get("category", ""),
                            "ground_id": item.get("practice_ground_id", ""),
                            "competition_id": item.get("competition_id", ""),
                            "has_container": False,
                        })

                batch_size = getattr(args, "batch_size", 0) or 12
                result = {
                    "ok": True,
                    "action": "swarm-plan",
                    "source": source,
                    "no_env": no_env,
                    "env": env,
                    "no_env_count": len(no_env),
                    "env_count": len(env),
                    "total_unsolved": len(no_env) + len(env),
                    "batch_size": batch_size,
                }
                return _emit(result)
            except C2.Ctf2Error as e:
                return _emit({"ok": False, "action": "swarm-plan",
                              "error": "%s: %s" % (e.kind, e.message)})
            except Exception as e:
                return _emit({"ok": False, "action": "swarm-plan",
                              "error": "%s: %s" % (type(e).__name__, str(e)[:200])})

        if action == "swarm-status":
            """Return aggregate swarm state: active, queued, solved, unsolved."""
            store = get_stores(cfg)
            stats = store.stats()
            active = 0
            # Count active sessions from ctf2_sessions table
            active_rows = store.conn.execute(
                "SELECT COUNT(*) FROM ctf2_sessions WHERE env_active=1"
            ).fetchone()
            active = active_rows[0] if active_rows else 0
            queued = max(0, stats.get("challenges", 0) - stats.get("solved", 0) - active)
            result = {
                "ok": True,
                "action": "swarm-status",
                "active": active,
                "queued": queued,
                "solved": stats.get("solved", 0),
                "unsolved": stats.get("challenges", 0) - stats.get("solved", 0),
                "total": stats.get("challenges", 0),
            }
            return _emit(result)

        if action == "request":
            if not args.path:
                log("[ctf2][error] request requires --path <relative path>")
                return 2
            body = None
            raw = (args.body or "").strip()
            if raw:
                try:
                    body = json.loads(raw)
                except ValueError:
                    body = raw
            params = {}
            for kv in args.param or []:
                if "=" in kv:
                    k, v = kv.split("=", 1)
                    params[k] = v
            data = C2.request(
                args.method, args.path, cfg=ctf2_cfg,
                base_url=args.base_url or None,
                timeout_s=args.timeout or None,
                max_chars=args.max_chars or None,
                body=body, params=params,
            )
            return _emit({"ok": True, "action": "request",
                         "method": args.method, "path": args.path, "data": data})
        log("[ctf2][error] unknown action %r (me|ping|request)" % action)
        return 2
    except C2.Ctf2Error as e:
        # 脱敏错误：kind + message（已不含 token）；HTTP 错误附截断响应体。
        payload = {"ok": False, "error": e.kind, "message": str(e)}
        if e.status is not None:
            payload["status"] = e.status
        if e.body:
            payload["body"] = e.body
        if as_json:
            log(json.dumps(payload, ensure_ascii=False))
        else:
            log("[ctf2][error] %s: %s" % (e.kind, e.message))
            if e.body:
                log("  body: %s" % e.body[:1000])
        return 0


def do_redrill(args, cfg):
    """k-fold 交叉重刷训练协议入口; 实现全部在 redrill.py。"""
    import redrill
    store = get_stores(cfg)
    a = args.action
    fn = {"plan": redrill.do_plan, "begin": redrill.do_begin,
          "verify": redrill.do_verify, "fast-try": redrill.do_fast_try,
          "hint": redrill.do_hint, "record": redrill.do_record,
          "fold-done": redrill.do_fold_done, "control": redrill.do_control,
          "status": redrill.do_status, "finalize": redrill.do_finalize,
          "abandon": redrill.do_abandon, "audit": redrill.do_audit,
          "diag": redrill.do_diag, "archives": redrill.do_archive_list,
          "archive": redrill.do_archive_get, "selftest": redrill.do_selftest}.get(a)
    if not fn:
        redrill.ops_log(a, "error", {"error": "unknown action"})
        log("[redrill][error] unknown action: %s" % a)
        return 2
    t0 = time.time()
    redrill.ops_log(a, "start", redrill.ops_snapshot_args(args))
    try:
        rc = fn(store, args)
    except SystemExit as e:
        redrill.ops_log(a, "error", {
            "error": "SystemExit", "rc": e.code,
            "ms": round((time.time() - t0) * 1000)})
        raise
    except Exception as e:
        redrill.ops_log(a, "error", {
            "error": "%s: %s" % (type(e).__name__, e),
            "ms": round((time.time() - t0) * 1000)})
        raise
    redrill.ops_log(a, "ok" if rc == 0 else "error",
                    {"rc": rc, "ms": round((time.time() - t0) * 1000)})
    return rc


if __name__ == "__main__":
    main()
