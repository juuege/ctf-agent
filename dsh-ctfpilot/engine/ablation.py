# -*- coding: utf-8 -*-
"""ablation: 消融测试引擎——题库精炼与系统演进的共用底座 (2026-12-01)。

一个统一的心智模型：**所有精炼/演进都是一次消融实验 (trial)**——
把候选变体放进与现役 (incumbent) 完全相同的运行环境里跑同样的测试集，
只让"要比较的那个因素"变化，物理采集指标后判优。

  refine  (题库精炼): 候选 = 同一题解的多个知识描述变体
                      测试环境 = ctf-quick agent 预设（会话口径）+ 引擎物理复核
  evolve  (系统演进): 候选 = harness/预设/插件自身的文件级变更
                      测试环境 = ctf-quick agent 预设（会话口径）+ 引擎 eval-suite（机器口径）

判优公理（用户口径的直接翻译，权重与阈值都是引擎自有数据，可调）：
  1) 准确率一票否决：correct < incumbent 或未全对（含演进产物功能不达标）
     的变体不可能胜出——"解出的答案不要为错误答案，演进的功能不要为 bug 功能"。
  2) 评价指标：快 > 准确率（在 1) 通过的前提下）。综合分 =
       0.35·归一(端到端耗时) + 0.30·归一(token消耗) + 0.20·归一(步数)
       + 0.15·归一(复杂度评级)
  3) 评价 (ctf-evaluate 预设) 的 verdict=fail 一票否决；score 只做 5% 的并列破平。

指标全部机器采集、agent 不可虚报（机制优先于纪律）：
  - duration_ms : 引擎在 ablate begin 记 dispatch_ts、report 记到账时的墙钟差（每变体每轮）。
  - cost_tokens / steps : solve 全程经 CTFPILOT_TRIAL_TAG 环境变量把轨迹
    attempts 打上 `trial:variant:round` 标记，report 时按标记聚合
    SUM(cost_tokens) 与 COUNT(*)（trajstore.trial_tag 列，evolve-20261201-01）。
  - correct : 引擎取该标记下最新 attempt 的 flag 与台账正解比对，agent 自报值
    一律被物理复核覆盖（伪造在 run 里被拒记为 correct=0 且 note 标注 REJECTED）。

持久化: <memory>/ablation.sqlite (WAL, 四表: trials/variants/runs/evals；
  聚合判优走单条 GROUP BY，无应用层全表扫)。
Staging（refine 的变体检索层 / evolve 的候选文件）: <memory>/ablation/<trial>/
  （引擎私有，agent 只经由工具协议访问）。
备选库: engine/skills/knowledge/alternates.jsonl（思路不同向的落选变体）。

外部协议面（ctfpilot.py 主 CLI 分发，见 do_refine/do_evolve）：
  refine plan|submit|ablate-begin|report|eval-submit|verdict|finalize|status|list|abort
  evolve targets|plan|submit|ablate|eval-submit|verdict|adopt|revert|status|list|abort

设计溯源:
  - A/B 消融与固定执行环境: 同环境配对实验（本文件"相同运行环境"约束）
  - 证据守门物理化: SWE-Bench Pro V2 hardened protocol（判分在 agent 不可及处重做）
  - 快优先标尺: token/步数/复杂度多维归一加权（cost axis 已是引擎一等公民）
  - ADAS (arXiv:2408.08435) / AFlow (arXiv:2410.10762): 候选、固定环境、
    重复评测、验证/测试分离与增长档案；小样本只作探索证据。
  - Darwin Gödel Machine (arXiv:2505.22954): 多分支档案、分阶段评测、沙箱与人审。
  - SWE-rebench (arXiv:2505.20411): 固定 scaffold、重复运行、区间与污染显形。
"""
import copy
import functools
import hashlib
import json
import os
import platform
import random
import re
import shutil
import sqlite3
import sys
import time

MEMORY_DIR = None  # selftest 隔离钩子（redrill 同款）

# ---------------------------------------------------------------------------
# 权重与阈值（引擎自有注册表数据，不进编排代码）：判优全在这组常数上。
# W_* 四轴权重和为 1；COMPLEXITY_SCORE 越小越好（O(1)=1 最优）。
# WIN_MARGIN: champion 相对 incumbent 综合分须低（更好）至少该比例。
# EVAL_FAIL_GATE: 评价预设 fail 一票否决；EVAL_TIE_WEIGHT 仅并列破平。
# ---------------------------------------------------------------------------
W_DURATION, W_TOKENS, W_STEPS, W_COMPLEXITY = 0.35, 0.30, 0.20, 0.15
WIN_MARGIN = 0.03
EVAL_FAIL_GATE = True
EVAL_TIE_WEIGHT = 0.05

COMPLEXITY_SCORE = {
    "O(1)": 1, "O(log n)": 2, "O(n)": 3, "O(n log n)": 4,
    "O(n^2)": 5, "O(n^3)": 6, "O(2^n)": 7, "O(n!)": 8,
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS trials (
    id TEXT PRIMARY KEY,            -- ab-0001 (refine) / ev-0001 (evolve)
    kind TEXT NOT NULL,             -- refine | evolve
    target TEXT NOT NULL,           -- refine: 题名; evolve: EVOLVE_TARGETS key
    status TEXT NOT NULL,           -- drafting|generated|ablate|adjudicating|done|aborted
    rounds INTEGER DEFAULT 2,
    round_done INTEGER DEFAULT 0,
    user_prompt TEXT DEFAULT '',
    scope TEXT DEFAULT '',          -- JSON: refine {names, category}; evolve {files,...}
    created REAL, updated REAL
);
CREATE INDEX IF NOT EXISTS idx_trials_status ON trials(status, updated DESC);
CREATE TABLE IF NOT EXISTS variants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trial_id TEXT NOT NULL,
    vid TEXT NOT NULL,              -- v0 = incumbent, v1.. = candidates
    name TEXT DEFAULT '',
    role TEXT DEFAULT 'candidate',  -- incumbent | candidate
    origin TEXT DEFAULT 'gen',      -- current | gen | manual
    direction TEXT DEFAULT '',      -- 生成时自标的思路方向（同向纯表达→删，异向→备选）
    payload TEXT NOT NULL,          -- JSON（refine: case 字段集; evolve: 变更清单）
    verdict TEXT DEFAULT 'pending', -- pending|champion|alternate|dropped|rejected
    verdict_reason TEXT DEFAULT '',
    complexity TEXT DEFAULT '',
    created REAL,
    UNIQUE(trial_id, vid)
);
CREATE INDEX IF NOT EXISTS idx_variants_trial ON variants(trial_id);
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trial_id TEXT NOT NULL, variant_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    item TEXT NOT NULL,             -- refine: 题名; evolve: eval-suite|smoke:<name>|session:<name>
    preset TEXT NOT NULL,           -- ctf-quick | engine (自动)
    duration_ms INTEGER DEFAULT 0,
    cost_tokens INTEGER DEFAULT 0,
    steps INTEGER DEFAULT 0,
    correct INTEGER DEFAULT 0,
    complexity TEXT DEFAULT '',
    note TEXT DEFAULT '',
    ts REAL,
    UNIQUE(trial_id, variant_id, round, item)
);
CREATE INDEX IF NOT EXISTS idx_runs_trial ON runs(trial_id, variant_id, round);
CREATE TABLE IF NOT EXISTS evals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trial_id TEXT NOT NULL, variant_id TEXT NOT NULL,
    verdict TEXT NOT NULL,          -- pass | fail | concern
    score REAL DEFAULT 0,           -- 0..1 质量分
    defects TEXT DEFAULT '[]',      -- JSON 数组（缺陷定位）
    complexity_note TEXT DEFAULT '',
    note TEXT DEFAULT '',
    ts REAL,
    UNIQUE(trial_id, variant_id)
);
"""

# refine 变体 payload 的合法字段（case 卡 curation 子集——精炼的直接对象）
REFINE_FIELDS = ("signals", "chain", "pitfalls", "transferable", "variants",
                 "failure", "gain", "limits", "carrier", "attempts")

# ---------------------------------------------------------------------------
# 演进目标注册表（万物皆可演进的数据面）。
#   files: 变更面白名单（生产位的严格匹配路径，应用/快照只允许命中它）。
#   warm  : True = 变更落盘后需重启 DSH 才对宿主生效（cordis/UI 层）；
#           False = hot，引擎侧，下一次 spawn 即生效。
#   bench : 消融机器口径的评测面（'eval-suite' 六维门禁；'retrieval' 检索回归）。
# ---------------------------------------------------------------------------
PLUGIN_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENGINE_ROOT = os.path.dirname(os.path.abspath(__file__))


def _e(rel):
    return os.path.normpath(os.path.join(ENGINE_ROOT, rel))


def _p(rel):
    return os.path.normpath(os.path.join(PLUGIN_ROOT, rel))


EVOLVE_TARGETS = {
    "solve-harness": {
        "label": "解题主引擎 harness",
        "desc": "solve 编排/路由/沙箱/快通道（engine core + fastpath）",
        "files": [_e("core/router.py"), _e("core/sandbox.py"),
                  _e("core/flagcheck.py"), _e("core/config.py"),
                  _e("fastpath/detectors.py")],
        "warm": False, "bench": "eval-suite",
    },
    "solve-detectors": {
        "label": "快通道探测器集",
        "desc": "确定性探测器（秒解能力的直接载体）",
        "files": [_e("fastpath/detectors.py")],
        "warm": False, "bench": "eval-suite",
    },
    "skill-cards": {
        "label": "七类技能卡",
        "desc": "skills/<cat>.md 专家打法卡（deep 通道的路由知识）",
        "files": [_e("skills/crypto.md"), _e("skills/web.md"), _e("skills/reverse.md"),
                  _e("skills/pwn.md"), _e("skills/misc.md"), _e("skills/forensics.md"),
                  _e("skills/osint.md")],
        "warm": False, "bench": "eval-suite",
    },
    "session-preset-quick": {
        "label": "会话预设 · CTF快解",
        "desc": "ctf-quick 的 persona 与插件组合（cordis.patch.yml，重启生效）",
        "files": [_p("cordis.patch.yml")],
        "warm": True, "bench": "eval-suite",
    },
    "session-preset-deep": {
        "label": "会话预设 · CTF深度解析",
        "desc": "ctf-deep 的 persona 与委派组合（cordis.patch.yml，重启生效）",
        "files": [_p("cordis.patch.yml")],
        "warm": True, "bench": "eval-suite",
    },
    "refine-harness": {
        "label": "题库精炼 harness",
        "desc": "消融引擎 refine 编排自身（engine/ablation.py，万物皆可演进的自指面）",
        "files": [_e("ablation.py"), _e("memory/trajstore.py")],
        "warm": False, "bench": "eval-suite",
    },
    "plugin-uiux": {
        "label": "插件自身 · UI/UX",
        "desc": "面板界面 client.js（六标签工作台，重启生效）",
        "files": [_p("client.js")],
        "warm": True, "bench": "none",
    },
    "plugin-host": {
        "label": "插件自身 · 数据架构/harness",
        "desc": "宿主桥接 lib/index.js（命令/工具/网关，重启生效）",
        "files": [_p("lib/index.js")],
        "warm": True, "bench": "none",
    },
}

VALID_KINDS = ("refine", "evolve")


def log(msg):
    print(msg, flush=True)


def _ws_root():
    return PLUGIN_ROOT


def _memory_dir():
    global MEMORY_DIR
    if MEMORY_DIR is None:
        db_env = os.environ.get("CTFPILOT_DB")
        base = os.path.dirname(db_env) if db_env else os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "memory")
        MEMORY_DIR = base
    return MEMORY_DIR


def _db_path():
    return os.path.join(_memory_dir(), "ablation.sqlite")


def _stage_root(tid):
    return os.path.join(_memory_dir(), "ablation", str(tid))


def _kb_path(tid, vid):
    """变体检索影子库路径（sqlite，非 jsonl）：recall 的检索面是 lessons 表
    而非 cases.jsonl，影子库与生产同一 schema 同一行格式，do_recall --db
    直接消费——打分与生产完全同构，不引入第二套排序代码。"""
    return os.path.join(_stage_root(tid), "kb-%s.sqlite" % vid)


def _alternates_path():
    return os.path.join(ENGINE_ROOT, "skills", "knowledge", "alternates.jsonl")


def _tag(tid, vid, rnd):
    return "%s:%s:r%d" % (tid, vid, int(rnd))


_TAG_RE = re.compile(r"^(\S+):(\S+):r(\d+)$")



def _production_lock_path():
    return os.path.join(_memory_dir(), "evolve-production.lock")


def _acquire_production_lock(tid):
    path = _production_lock_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        owner = "unknown"
        try:
            with open(path, "r", encoding="utf-8") as f:
                owner = json.load(f).get("trial") or owner
        except (OSError, ValueError):
            pass
        raise ValueError("生产演进位正被 trial %s 占用；请先 release/revert，禁止并行污染" % owner)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump({"trial": tid, "ts": time.time(), "pid": os.getpid()}, f)


def _release_production_lock(tid):
    path = _production_lock_path()
    if not os.path.isfile(path):
        return
    try:
        with open(path, "r", encoding="utf-8") as f:
            owner = json.load(f).get("trial")
    except (OSError, ValueError):
        owner = None
    if owner == tid:
        os.remove(path)


def _production_exclusive(fn):
    @functools.wraps(fn)
    def wrapped(*args, **kwargs):
        tid = kwargs.get("tid") or ""
        if not tid:
            raise ValueError("生产互斥操作需要 tid")
        _acquire_production_lock(tid)
        try:
            return fn(*args, **kwargs)
        finally:
            _release_production_lock(tid)
    return wrapped

# ---------------------------------------------------------------------------
# store
# ---------------------------------------------------------------------------

class AblationStore(object):
    """ablation.sqlite 的全部读写。WAL + 唯一约束 upsert；判优聚合在 SQL。"""

    def __init__(self, db_path=None):
        p = db_path or _db_path()
        os.makedirs(os.path.dirname(os.path.abspath(p)), exist_ok=True)
        # Parallel workers share this database. Wait for short SQLite writer
        # transactions instead of failing a whole dispatch on a transient lock.
        self.conn = sqlite3.connect(p, timeout=30.0)
        try:
            self.conn.execute("PRAGMA busy_timeout=30000")
            self.conn.execute("PRAGMA journal_mode=WAL")
            self.conn.execute("PRAGMA synchronous=NORMAL")
        except sqlite3.Error:
            pass
        self.conn.executescript(SCHEMA)
        self.conn.commit()

    # ---------- trials ----------
    def trial_new(self, tid, kind, target, rounds, user_prompt, scope):
        self.conn.execute(
            "INSERT INTO trials(id, kind, target, status, rounds, round_done,"
            " user_prompt, scope, created, updated) VALUES(?,?,?,?,?,0,?,?,?,?)",
            (tid, kind, target, "drafting", int(rounds),
             str(user_prompt or ""), json.dumps(scope or {}, ensure_ascii=False),
             time.time(), time.time()))
        self.conn.commit()
        return tid

    def trial_get(self, tid):
        r = self.conn.execute(
            "SELECT id, kind, target, status, rounds, round_done, user_prompt,"
            " scope, created, updated FROM trials WHERE id=?", (tid,)).fetchone()
        if not r:
            return None
        return {"id": r[0], "kind": r[1], "target": r[2], "status": r[3],
                "rounds": r[4], "round_done": r[5], "user_prompt": r[6],
                "scope": json.loads(r[7] or "{}"),
                "created": r[8], "updated": r[9]}

    def trial_set_status(self, tid, status):
        self.conn.execute(
            "UPDATE trials SET status=?, updated=? WHERE id=?",
            (status, time.time(), tid))
        self.conn.commit()

    def trial_set_round_done(self, tid, round_done):
        self.conn.execute(
            "UPDATE trials SET round_done=?, updated=? WHERE id=?",
            (int(round_done), time.time(), tid))
        self.conn.commit()

    def trials_list(self, kind=None, status=None, limit=50):
        q = ("SELECT id, kind, target, status, rounds, round_done, created, "
             "updated FROM trials")
        conds, args = [], []
        if kind:
            conds.append("kind=?"); args.append(kind)
        if status:
            conds.append("status=?"); args.append(status)
        if conds:
            q += " WHERE " + " AND ".join(conds)
        q += " ORDER BY updated DESC LIMIT ?"
        args.append(int(limit))
        return [{"id": r[0], "kind": r[1], "target": r[2], "status": r[3],
                 "rounds": r[4], "round_done": r[5], "created": r[6],
                 "updated": r[7]}
                for r in self.conn.execute(q, tuple(args)).fetchall()]

    def next_trial_id(self, kind):
        prefix = "ab" if kind == "refine" else "ev"
        n = self.conn.execute(
            "SELECT COUNT(*) FROM trials WHERE kind=?", (kind,)).fetchone()[0] + 1
        while True:
            tid = "%s-%04d" % (prefix, n)
            if not self.trial_get(tid):
                return tid
            n += 1

    # ---------- variants ----------
    def variant_add(self, tid, vid, name, role, origin, direction, payload):
        self.conn.execute(
            "INSERT OR REPLACE INTO variants(trial_id, vid, name, role, origin,"
            " direction, payload, verdict, verdict_reason, complexity, created)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (tid, vid, str(name or vid), role, origin, str(direction or ""),
             json.dumps(payload, ensure_ascii=False), "pending", "", "",
             time.time()))
        self.conn.commit()

    def variants_of(self, tid):
        rows = self.conn.execute(
            "SELECT vid, name, role, origin, direction, payload, verdict,"
            " verdict_reason, complexity FROM variants WHERE trial_id=?"
            " ORDER BY CAST(SUBSTR(vid, 2) AS INTEGER)", (tid,)).fetchall()
        return [{"vid": r[0], "name": r[1], "role": r[2], "origin": r[3],
                 "direction": r[4], "payload": json.loads(r[5] or "{}"),
                 "verdict": r[6], "verdict_reason": r[7],
                 "complexity": r[8]} for r in rows]

    def variant_set_verdict(self, tid, vid, verdict, reason, complexity=""):
        self.conn.execute(
            "UPDATE variants SET verdict=?, verdict_reason=?, complexity=?"
            " WHERE trial_id=? AND vid=?",
            (verdict, str(reason or ""), str(complexity or ""), tid, vid))
        self.conn.commit()

    def max_variant_no(self, tid):
        r = self.conn.execute(
            "SELECT MAX(CAST(SUBSTR(vid, 2) AS INTEGER)) FROM variants"
            " WHERE trial_id=?", (tid,)).fetchone()
        return int(r[0] or 0)

    # ---------- runs ----------
    def run_record(self, tid, vid, rnd, item, preset, duration_ms,
                   cost_tokens, steps, correct, complexity="", note=""):
        self.conn.execute(
            "INSERT INTO runs(trial_id, variant_id, round, item, preset,"
            " duration_ms, cost_tokens, steps, correct, complexity, note, ts)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
            " ON CONFLICT(trial_id, variant_id, round, item) DO UPDATE SET"
            " preset=excluded.preset, duration_ms=excluded.duration_ms,"
            " cost_tokens=excluded.cost_tokens, steps=excluded.steps,"
            " correct=excluded.correct, complexity=excluded.complexity,"
            " note=excluded.note, ts=excluded.ts",
            (tid, vid, int(rnd), str(item), preset, int(duration_ms or 0),
             int(cost_tokens or 0), int(steps or 0), 1 if correct else 0,
             str(complexity or ""), str(note or "")[:600], time.time()))
        self.conn.commit()

    def runs_of(self, tid):
        rows = self.conn.execute(
            "SELECT variant_id, round, item, preset, duration_ms, cost_tokens,"
            " steps, correct, complexity, note, ts FROM runs"
            " WHERE trial_id=? ORDER BY round, variant_id", (tid,)).fetchall()
        return [{"vid": r[0], "round": r[1], "item": r[2], "preset": r[3],
                 "duration_ms": r[4], "cost_tokens": r[5], "steps": r[6],
                 "correct": bool(r[7]), "complexity": r[8], "note": r[9],
                 "ts": r[10]} for r in rows]

    def run_items_done(self, tid, vid, rnd):
        r = self.conn.execute(
            "SELECT COUNT(*) FROM runs WHERE trial_id=? AND variant_id=?"
            " AND round=?", (tid, vid, int(rnd))).fetchone()
        return int(r[0] or 0)

    # ---------- evals ----------
    def eval_record(self, tid, vid, verdict, score, defects, complexity_note, note=""):
        self.conn.execute(
            "INSERT INTO evals(trial_id, variant_id, verdict, score, defects,"
            " complexity_note, note, ts) VALUES(?,?,?,?,?,?,?,?)"
            " ON CONFLICT(trial_id, variant_id) DO UPDATE SET"
            " verdict=excluded.verdict, score=excluded.score,"
            " defects=excluded.defects, complexity_note=excluded.complexity_note,"
            " note=excluded.note, ts=excluded.ts",
            (tid, vid, str(verdict or "concern"), float(score or 0),
             json.dumps(defects or [], ensure_ascii=False),
             str(complexity_note or "")[:600], str(note or "")[:600], time.time()))
        self.conn.commit()

    def evals_of(self, tid):
        rows = self.conn.execute(
            "SELECT variant_id, verdict, score, defects, complexity_note,"
            " note, ts FROM evals WHERE trial_id=?", (tid,)).fetchall()
        return {r[0]: {"vid": r[0], "verdict": r[1], "score": r[2] or 0,
                       "defects": json.loads(r[3] or "[]"),
                       "complexity_note": r[4], "note": r[5], "ts": r[6]}
                for r in rows}



def _run_db_path(tid, vid, rnd):
    return os.path.join(_stage_root(tid), "runs", "%s-r%d.sqlite" % (vid, int(rnd)))


def _knowledge_snapshot_path(tid):
    return os.path.join(_stage_root(tid), "knowledge-frozen.sqlite")


def _manifest_path(tid):
    return os.path.join(_stage_root(tid), "environment.json")


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _write_environment_manifest(tid, kind, knowledge_path="", extra=None):
    files = {}
    for p in (os.path.join(ENGINE_ROOT, "ablation.py"),
              os.path.join(ENGINE_ROOT, "ctfpilot.py"),
              os.path.join(ENGINE_ROOT, "memory", "trajstore.py"),
              _p("cordis.patch.yml")):
        if os.path.isfile(p):
            files[os.path.relpath(p, PLUGIN_ROOT)] = _sha256_file(p)
    blob = {"schema": 1, "trial": tid, "kind": kind, "created": time.time(),
            "python": sys.version.split()[0], "platform": platform.platform(),
            "preset": "ctf-quick", "engine_files": files,
            "knowledge_sha256": _sha256_file(knowledge_path) if knowledge_path and os.path.isfile(knowledge_path) else "",
            "isolation": {"knowledge": "frozen-per-trial",
                          "trajectory": "fresh-sqlite-per-variant-round",
                          "challenge": "clean-copy-per-run",
                          "production_promotion": "human-confirmed-only"},
            "search_policy": "bounded multi-variant archive; retain alternate lineages; no automatic production adoption",
            "evidence_policy": "paired by round+item; report sample size and bootstrap interval; fewer than 5 pairs is exploratory",
            **(extra or {})}
    os.makedirs(_stage_root(tid), exist_ok=True)
    with open(_manifest_path(tid), "w", encoding="utf-8") as f:
        json.dump(blob, f, ensure_ascii=False, indent=1)
    return blob


def _assert_environment_unchanged(tid):
    """新实验 fail closed；旧档案无 manifest 时才允许显式 legacy 兼容。"""
    path = _manifest_path(tid)
    if not os.path.isfile(path):
        return False
    with open(path, "r", encoding="utf-8") as f:
        manifest = json.load(f)
    for rel, expected in (manifest.get("engine_files") or {}).items():
        current = os.path.join(PLUGIN_ROOT, rel)
        if not os.path.isfile(current) or _sha256_file(current) != expected:
            raise ValueError("trial %s 执行环境已漂移：%s；请新建 trial" % (tid, rel))
    knowledge = manifest.get("knowledge_sha256") or ""
    frozen = _knowledge_snapshot_path(tid)
    if knowledge and (not os.path.isfile(frozen) or _sha256_file(frozen) != knowledge):
        raise ValueError("trial %s 冻结知识快照缺失或哈希变化；已拒绝消融" % tid)
    return True


def _public_environment(tid):
    try:
        with open(_manifest_path(tid), "r", encoding="utf-8") as f:
            m = json.load(f)
        return {"schema": m.get("schema"), "python": m.get("python"),
                "platform": m.get("platform"), "preset": m.get("preset"),
                "knowledge_sha256": m.get("knowledge_sha256"),
                "isolation": m.get("isolation"), "evidence_policy": m.get("evidence_policy")}
    except (OSError, ValueError):
        return None


def _freeze_knowledge_snapshot(tid, traj):
    path = _knowledge_snapshot_path(tid)
    stat = _build_shadow_db(path, traj, exclude_case_name="", inject_card=None)
    _write_environment_manifest(tid, "refine", knowledge_path=path,
                                extra={"knowledge_rows": stat["kept"]})
    return path

# ---------------------------------------------------------------------------
# 判优：指标聚合 + 综合分 + 三路判定（champion / alternate / dropped / rejected）
# ---------------------------------------------------------------------------

def _complexity_score(label):
    s = COMPLEXITY_SCORE.get(str(label or "").strip())
    if s is not None:
        return s
    # 未知名（如 "O(n+m)" / "常数" / 混合段）：保守取最优差值的中档 4，
    # 不因未知而得最好分。
    return 4 if label else 4


def _norm_minmax(vals, better_low=True):
    """min-max 归一到 0..1（better_low=True 时值越小分越好→返回值本身即惩罚）。"""
    if not vals:
        return {}
    lo, hi = min(vals.values()), max(vals.values())
    out = {}
    for k, v in vals.items():
        if hi <= lo:
            out[k] = 0.0
            continue
        x = (v - lo) / float(hi - lo)
        out[k] = x if better_low else (1.0 - x)
    return out


def metrics_of(trial, variants, runs, evals):
    """每变体聚合一维指标行（纯函数：同输入同输出）。item='__dispatch__' 是
    引擎计时基准行，不属于任何消融运行，聚合前剔除。"""
    out = {}
    for v in variants:
        vid = v["vid"]
        vr = [r for r in runs if r["vid"] == vid
              and r["item"] != "__dispatch__"]
        ok = [r for r in vr if r["correct"]]
        n = len(vr)
        ev = evals.get(vid)
        out[vid] = {
            "vid": vid, "role": v["role"], "name": v["name"],
            "direction": v["direction"],
            "runs": n,
            "correct_rate": round(len(ok) / float(n), 4) if n else 0.0,
            "correct_n": len(ok),
            "duration_ms_avg": (sum(r["duration_ms"] for r in vr) // n) if n else 0,
            "cost_tokens_avg": (sum(r["cost_tokens"] for r in vr) // n) if n else 0,
            "steps_avg": (sum(r["steps"] for r in vr) // n) if n else 0,
            "complexity": (ev or {}).get("complexity_note") or (
                vr[0]["complexity"] if vr else ""),
            "complexity_score": None,
            "eval_verdict": (ev or {}).get("verdict", ""),
            "eval_score": (ev or {}).get("score", 0.0),
            "eval_defects": (ev or {}).get("defects", []),
            "verdict": v["verdict"], "verdict_reason": v["verdict_reason"],
        }
    for m in out.values():
        # complexity 形如 "O(1)" 或 "O(n); O(n^2) 检索"——取第一段评级。
        first = re.split(r"[;，,]", str(m["complexity"] or ""))[0].strip()
        m["complexity_first"] = first if first in COMPLEXITY_SCORE else (
            first if first.startswith("O(") else "")
        m["complexity_score"] = _complexity_score(first if first else None)
    return out


def score_variants(metrics, inc_vid):
    """综合分（以 incumbent 为基准的比率归一，越低越好；1 = 与现役持平）。
    准确率/评价门在 verdict_trial 做否决，这里只算快轴。
    【为何不用 min-max】：组内 min-max 会把 9900ms vs 10000ms 的 1% 真实
    差异归一成 0 vs 1（放大 100 倍），“优势门限”就变成假门。比率归一下
    WIN_MARGIN=3% 即真实综合成本下降 3%，语义可直接验收。"""
    inc = metrics.get(inc_vid) or {}
    out = {}
    for k, m in metrics.items():
        parts = []
        for field, w in (("duration_ms_avg", W_DURATION),
                         ("cost_tokens_avg", W_TOKENS),
                         ("steps_avg", W_STEPS),
                         ("complexity_score", W_COMPLEXITY)):
            iv = float(inc.get(field) or 0)
            mv = float(m.get(field) or 0)
            if iv <= 0 and mv <= 0:
                ratio = 1.0                 # 两轴都空：持平，不入势
            elif iv <= 0:
                ratio = 2.0                 # incumbent 零成本而候选>0：显著变差
            else:
                ratio = max(mv / iv, 0.0)   # 越低越好
            parts.append(w * ratio)
        s = sum(parts)
        if m["eval_score"]:
            # 评价质量分只做并列破平（EVAL_TIE_WEIGHT），不参与主排序。
            s += EVAL_TIE_WEIGHT * (1.0 - min(max(m["eval_score"], 0), 1))
        out[k] = round(s, 6)
    return out



def _bootstrap_ci(values, seed=42, iterations=1000):
    vals = [float(x) for x in values]
    n = len(vals)
    if n < 2:
        return None
    rng = random.Random(seed)
    means = []
    for _ in range(iterations):
        means.append(sum(vals[rng.randrange(n)] for _ in range(n)) / n)
    means.sort()
    return [round(means[int(0.025 * (iterations - 1))], 6),
            round(means[int(0.975 * (iterations - 1))], 6)]


def paired_evidence(variants, runs, inc_vid):
    real = [r for r in runs if r.get("item") != "__dispatch__"]
    out = {}
    for v in variants:
        vid = v["vid"]
        if vid == inc_vid:
            continue
        pairs = []
        for cand in real:
            if cand["vid"] != vid:
                continue
            base = next((r for r in real if r["vid"] == inc_vid and
                         r["round"] == cand["round"] and r["item"] == cand["item"]), None)
            if base:
                pairs.append((base, cand))
        cd = [int(c["correct"]) - int(b["correct"]) for b, c in pairs]
        dd = [c["duration_ms"] - b["duration_ms"] for b, c in pairs]
        td = [c["cost_tokens"] - b["cost_tokens"] for b, c in pairs]
        sd = [c["steps"] - b["steps"] for b, c in pairs]
        n = len(pairs)
        out[vid] = {"paired_n": n,
                    "correct_delta": (sum(cd) / float(n)) if n else None,
                    "duration_delta_ms": (sum(dd) / float(n)) if n else None,
                    "tokens_delta": (sum(td) / float(n)) if n else None,
                    "steps_delta": (sum(sd) / float(n)) if n else None,
                    "correct_delta_ci95": _bootstrap_ci(cd, 42) if n else None,
                    "duration_delta_ci95": _bootstrap_ci(dd, 43) if n else None,
                    "evidence_level": "insufficient" if n < 5 else "exploratory" if n < 20 else "multi-run",
                    "interpretation": "少于 5 个配对只能作探索信号，不能据此声称稳定提升" if n < 5 else "配对结果仍需在未参与搜索的留出题上复核"}
    return out

def verdict_trial(store, tid, save=True):
    """汇总判优。失败显形：任何变体 0 runs 抛 ValueError（消融未跑不能判）。

    判定规则（严格顺序）：
      1. 准确率门: correct_rate < 1.0 → rejected（错误答案/bug 功能物理出局）。
      2. 评价门: eval_verdict == 'fail' → rejected（评审官否决）。
      3. incumbent (v0) 自身必须全对——否则基线失效，trial 整体 rejected_baseline。
      4. 候选中 score 最低且比 incumbent 低 ≥ WIN_MARGIN → champion；
         其余候选按 direction 与 champion 分组：
           direction 不同 → alternate（备选库价值：另一条思路）；
           direction 相同（纯表达差异，且已输给 champion）→ dropped（删除）。
      5. 无候选过 margin → 全部 hold（champion_missing），finalize 不入库。"""
    trial = store.trial_get(tid)
    if not trial:
        raise ValueError("no such trial: %s" % tid)
    variants = store.variants_of(tid)
    runs = store.runs_of(tid)
    evals = store.evals_of(tid)
    metrics = metrics_of(trial, variants, runs, evals)
    if not variants:
        raise ValueError("trial %s has no variants" % tid)
    missing = [k for k, m in metrics.items() if m["runs"] == 0]
    if missing:
        raise ValueError("ablation incomplete: %s has no run rows (need "
                         "report for every round/item)" % ",".join(missing))
    if os.path.isfile(_manifest_path(tid)):
        incomplete = []
        for v in variants:
            for rnd in range(1, int(trial["rounds"] or 1) + 1):
                rows = [r for r in runs if r["vid"] == v["vid"] and
                        r["round"] == rnd and r["item"] != "__dispatch__"]
                if not rows or (trial["kind"] == "refine" and
                                not any(r["item"] == trial["target"] for r in rows)):
                    incomplete.append("%s:r%d" % (v["vid"], rnd))
        if incomplete:
            raise ValueError("ablation incomplete: missing pairs %s" % ",".join(incomplete))
        missing_eval = [v["vid"] for v in variants if v["role"] == "candidate"
                        and v["vid"] not in evals]
        if missing_eval:
            raise ValueError("evaluation incomplete: %s（每个候选都需要独立评价）" % ",".join(missing_eval))
        if any("observation_mode=legacy-live" in (r.get("note") or "") for r in runs):
            raise ValueError("legacy-live 运行不能进入新档案判优；请隔离重跑")
    inc_vid = next((v["vid"] for v in variants if v["role"] == "incumbent"), "v0")
    inc = metrics.get(inc_vid) or {}
    scores = score_variants(metrics, inc_vid)

    results = []
    evidence = paired_evidence(variants, runs, inc_vid)
    for vid, m in metrics.items():
        row = dict(m)
        row["score"] = scores.get(vid)
        row.update(evidence.get(vid) or {"paired_n": m["runs"], "evidence_level": "baseline"})
        results.append(row)

    # —— 门 1/2：逐变体否决 ——
    for row in results:
        row["final"] = "hold"
        row["reason"] = ""
        if row["vid"] == inc_vid:
            row["final"] = "incumbent"
            continue
        reasons = []
        if row["correct_rate"] < 1.0:
            reasons.append("correct_rate %.2f < 1.0（含错误答案/未达标，一票否决）"
                           % row["correct_rate"])
        if EVAL_FAIL_GATE and row["eval_verdict"] == "fail":
            reasons.append("evaluate preset verdict=fail（bug 功能/违反目标，一票否决）")
        if reasons:
            row["final"] = "rejected"
            row["reason"] = "；".join(reasons)
        else:
            row["final"] = "hold"
            row["reason"] = ""

    # —— 门 3：incumbent 基线自洽 ——
    base_ok = inc.get("correct_rate", 0) >= 1.0
    champion = None
    if base_ok:
        cands = [r for r in results if r["vid"] != inc_vid and r["final"] == "hold"]
        if cands:
            best = min(cands, key=lambda r: (r["score"], r["vid"]))
            inc_score = scores.get(inc_vid)
            delta = (inc_score - best["score"]) / inc_score if inc_score else 0.0
            best["gain_vs_incumbent"] = round(delta, 4)
            if delta >= WIN_MARGIN:
                champion = best
                best["final"] = "champion"
                best["reason"] = ("综合分 %.4f → %.4f（优 %.1f%%，≥ %.0f%% 门限）；"
                                  "逐轮全对、评价无 fail" %
                                  (inc_score, best["score"], delta * 100,
                                   WIN_MARGIN * 100))
                for r in cands:
                    if r is best:
                        continue
                    if r["direction"] and champion["direction"] and \
                       r["direction"] != champion["direction"]:
                        r["final"] = "alternate"
                        r["reason"] = "思路方向不同（%s vs %s）——转备选库" % (
                            r["direction"], champion["direction"])
                    else:
                        r["final"] = "dropped"
                        r["reason"] = "同思路纯表达差异且不敌 champion——直接删除"

    for row in results:
        if row["final"] == "hold":
            best_score = min((r["score"] for r in results
                              if r["vid"] != inc_vid
                              and r["final"] in ("hold", "champion",
                                                 "alternate", "dropped")),
                             default=None)
            row["final"] = "champion_missing"
            row["reason"] = ("无候选达到 %.0f%% 优势门限（best score %s vs "
                             "incumbent %.4f）" %
                             (WIN_MARGIN * 100,
                              ("%.4f" % best_score) if best_score is not None else "n/a",
                              scores.get(inc_vid)))

    if save:
        final_map = {"champion": "champion", "alternate": "alternate",
                     "dropped": "dropped", "rejected": "rejected",
                     "champion_missing": "pending", "hold": "pending"}
        for row in results:
            store.variant_set_verdict(
                tid, row["vid"], final_map.get(row["final"], "pending"),
                row.get("reason", ""), row.get("complexity_first", ""))
    results.sort(key=lambda r: ({"champion": 0, "alternate": 1, "dropped": 2,
                                 "champion_missing": 3, "rejected": 4,
                                 "incumbent": 5}.get(r["final"], 6), r["vid"]))
    blob = {
        "trial": tid, "kind": trial["kind"], "target": trial["target"],
        "rounds": trial["rounds"], "status": trial["status"],
        "baseline_ok": base_ok,
        "weights": {"duration": W_DURATION, "tokens": W_TOKENS,
                    "steps": W_STEPS, "complexity": W_COMPLEXITY},
        "win_margin": WIN_MARGIN,
        "evidence_policy": "按 round+item 配对并报告 bootstrap 区间；少于 5 个配对仅为探索信号，生产采纳仍需人审与留出复核。",
        "environment": _public_environment(tid),
        "champion": champion["vid"] if champion else None,
        "rows": [{k: r.get(k) for k in (
            "vid", "name", "role", "direction", "runs", "correct_n", "correct_rate",
            "duration_ms_avg", "cost_tokens_avg", "steps_avg", "complexity",
            "complexity_first", "eval_verdict", "eval_score", "score",
            "paired_n", "correct_delta", "duration_delta_ms", "tokens_delta",
            "steps_delta", "correct_delta_ci95", "duration_delta_ci95",
            "evidence_level", "interpretation", "final", "reason")} for r in results],
    }
    return blob


# ---------------------------------------------------------------------------
# 变体检索影子库：生产 lessons（剔除目标题原卡）+ 变体描述卡，
# 与 knowledge.rebuild_lessons 的影子行格式字节同构——检索打分零差异。
# ---------------------------------------------------------------------------

def _shadow_lesson_rows(name, category, payload, created=None):
    """与 knowledge.rebuild_lessons 完全同构的 case 影子行（wtu/evidence/
    tags 三段），变体描述即一张临时 case 卡。"""
    wtu = "case 'ablation-%s': %s" % (name, (payload.get("signals") or name)[:160])
    evidence = " | ".join(filter(None, [
        ("链: " + payload["chain"])[:200] if payload.get("chain") else "",
        ("坑: " + payload["pitfalls"])[:150] if payload.get("pitfalls") else "",
        ("迁移: " + payload["transferable"])[:150] if payload.get("transferable") else "",
        ("失败: " + payload["failure"])[:150] if payload.get("failure") else "",
        ("尝试: " + payload.get("attempts", ""))[:150] if payload.get("attempts") else "",
        ("一得: " + payload["gain"])[:150] if payload.get("gain") else "",
    ]))
    tags = json.dumps({"识别信号": payload.get("signals", ""),
                       "陷阱类型": payload.get("pitfalls", ""),
                       "可迁移模式": payload.get("transferable", ""),
                       "变体预测": payload.get("variants", "")},
                      ensure_ascii=False)
    return {"challenge_id": 0, "category": category,
            "technique": ("case:" + name)[:80], "when_to_use": wtu,
            "snippet": evidence, "tags": tags,
            "ts": created or time.time()}


def _build_shadow_db(db_path, traj, exclude_case_name, inject_card):
    """建影子检索库：空 schema + 生产 lessons 全量（剔目标题原卡）+ 变体卡。
    生产库只读；影子库 hit_count 的 bump 不回写生产（零污染）。"""
    from memory.trajstore import TrajStore
    if os.path.exists(db_path):
        os.remove(db_path)
    sh = TrajStore(db_path)
    rows = traj.conn.execute(
        "SELECT category, technique, when_to_use, snippet, tags, ts,"
        " hit_count, success_count, last_used FROM lessons").fetchall()
    excluded, kept = 0, 0
    for r in rows:
        if exclude_case_name and (
                (r[1] or "").endswith(exclude_case_name) or
                (r[2] or "").startswith("case '" + exclude_case_name + "'")):
            excluded += 1
            continue
        sh.conn.execute(
            "INSERT INTO lessons(challenge_id, ts, category, technique,"
            " when_to_use, snippet, tags, hit_count, success_count,"
            " last_used) VALUES(0,?,?,?,?,?,?,COALESCE(?,0),COALESCE(?,0),?)",
            (r[5] or time.time(), r[0], r[1], r[2], r[3] or "", r[4] or "",
             r[6], r[7], r[8] or 0))
        kept += 1
    if inject_card:
        sh.conn.execute(
            "INSERT INTO lessons(challenge_id, ts, category, technique,"
            " when_to_use, snippet, tags, hit_count, success_count,"
            " last_used) VALUES(?,?,?,?,?,?,?,0,0,0)",
            (inject_card["challenge_id"], inject_card["ts"],
             inject_card["category"], inject_card["technique"],
             inject_card["when_to_use"], inject_card["snippet"],
             inject_card["tags"]))
    sh.conn.commit()
    return {"kept": kept, "excluded": excluded,
            "injected": 1 if inject_card else 0}

# ---------------------------------------------------------------------------
# refine：题库精炼编排
# ---------------------------------------------------------------------------

def _load_traj(cfg=None, db_path=None):
    """生产轨迹库（只读用途 + trial_tag 聚合）。"""
    from memory.trajstore import TrajStore
    if db_path:
        return TrajStore(db_path)
    db = os.environ.get("CTFPILOT_DB") or os.path.join(
        ENGINE_ROOT, str((cfg or {}).get("memory", {}).get(
            "db_path", "memory/trajectories.sqlite")))
    return TrajStore(db)


def _challenge_row(store, name):
    r = store.conn.execute(
        "SELECT id, name, category, solved, flag, summary, dir_path"
        " FROM challenges WHERE name=? AND COALESCE(mode,'')<>'learn'"
        " ORDER BY id DESC LIMIT 1", (name,)).fetchone()
    if not r:
        return None
    return {"id": r[0], "name": r[1], "category": r[2] or "misc",
            "solved": bool(r[3]), "flag": r[4] or "",
            "summary": r[5] or "", "dir_path": r[6] or ""}


def _safe_material_summary(text, flag):
    """生成材料只给技术摘要；若台账摘要误含本题正解，按已知值精确脱敏。"""
    summary = str(text or "").strip()
    secret = str(flag or "").strip()
    return summary.replace(secret, "[REDACTED-FLAG]") if secret else summary


def _case_of(cases, name):
    for c in cases or []:
        if c.get("name") == name:
            return c
    return None


def _fallback_incumbent_payload(store, ch):
    """题没有 case 卡时退到最近一条 lesson（保证 incumbent 有内容可比）。"""
    r = store.conn.execute(
        "SELECT when_to_use, snippet FROM lessons WHERE category=?"
        " ORDER BY ts DESC LIMIT 1", (ch["category"],)).fetchone()
    payload = {k: "" for k in REFINE_FIELDS}
    payload["signals"] = ch["summary"] or (r[0] or "" if r else "")[:200]
    if r and r[1]:
        payload["chain"] = (r[1] or "")[:200]
    return payload


def refine_plan(cfg=None, store=None, name="", rounds=2, user_prompt=""):
    name = str(name or "").strip()
    if not name:
        raise ValueError("refine plan 需要 --name <已解题名>（消融以台账正解为物理裁判）")
    traj = store or _load_traj(cfg)
    ch = _challenge_row(traj, name)
    if not ch:
        raise ValueError("台账中没有该题：%s（refine 只精炼台账里的已解题）" % name)
    if not ch["solved"] or not ch["flag"]:
        raise ValueError("该题未解出/无正解 flag，不能作精炼对象（无物理裁判）：%s" % name)
    from knowledge import load_cases
    cases = load_cases(os.path.join(ENGINE_ROOT, "skills")) or []
    case = _case_of(cases, name)
    if case:
        payload = {k: str(case.get(k) or "") for k in REFINE_FIELDS}
        origin = "current"
    else:
        payload = _fallback_incumbent_payload(traj, ch)
        origin = "fallback"
    ab = AblationStore()
    tid = ab.next_trial_id("refine")
    ab.trial_new(tid, "refine", name, rounds, user_prompt,
                 {"names": [name], "category": ch["category"],
                  "challenge_id": ch["id"], "flag": ch["flag"],
                  "summary": _safe_material_summary(ch["summary"], ch["flag"]),
                  "dir_path": ch["dir_path"],
                  "writeup": (case or {}).get("source", "")})
    ab.variant_add(tid, "v0", "%s（现役描述）" % name, "incumbent", origin, "", payload)
    try:
        frozen = _freeze_knowledge_snapshot(tid, traj)
    except Exception:
        ab.trial_set_status(tid, "aborted")
        raise
    log("[refine] trial %s 建档：题 %s（%s），轮数 %d，incumbent=%s，知识快照=%s"
        % (tid, name, ch["category"], rounds, origin, _sha256_file(frozen)[:12]))
    return tid



def refine_material(cfg=None, traj=None, store=None, tid=""):
    """给 Host 的只读生成材料面：不含正解、题目录、历史尝试或其他题数据。

    旧 trial 没有 scope.summary 时从目标题的当前台账摘要补取；没有任何可靠
    材料就失败，绝不靠生成 agent 搜索生产知识库或借用其他题内容。
    """
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "refine":
        raise ValueError("no such refine trial: %s" % tid)
    scope = trial.get("scope", {}) or {}
    summary = _safe_material_summary(scope.get("summary"), scope.get("flag"))
    ch = None
    if not summary:
        ch = _challenge_row(traj or _load_traj(cfg), trial["target"])
        if ch:
            summary = _safe_material_summary(ch["summary"], ch["flag"])
    writeup = str(scope.get("writeup") or "").strip()
    writeup_path = ""
    if writeup:
        root = os.path.abspath(os.path.join(ENGINE_ROOT, "writeups"))
        candidate = os.path.abspath(os.path.join(root, writeup))
        try:
            inside = os.path.commonpath([root, candidate]) == root
        except ValueError:
            inside = False
        if not inside or not os.path.isfile(candidate):
            raise ValueError("目标题 writeup 不存在或越出 writeups 目录：%s" % writeup)
        writeup_path = candidate
    if not summary and not writeup_path:
        raise ValueError("没有可用材料：目标题台账摘要与有效 writeup 均为空；"
                         "已拒绝派发，禁止猜测或借用其他题内容")
    return {"trial": tid, "target": trial["target"],
            "category": scope.get("category") or (ch or {}).get("category") or "misc",
            "summary": summary, "writeup_path": writeup_path,
            "user_prompt": trial.get("user_prompt") or ""}


def refine_submit(store=None, tid="", payload_json=""):
    """gen 预设 agent 的候选提交入口。schema 强校验：payload 每字段非空 +
    direction 必填（判优时区分“思路不同/表达不同”的依据）。"""
    try:
        cands = json.loads(payload_json)
    except ValueError:
        raise ValueError("--json 不是合法 JSON")
    if isinstance(cands, dict):
        cands = cands.get("candidates")
    if not isinstance(cands, list) or not cands:
        raise ValueError("候选必须是非空数组：[{direction, payload:{...}}, ...]")
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "refine":
        raise ValueError("no such refine trial: %s" % tid)
    if trial["status"] not in ("drafting", "generated"):
        raise ValueError("trial %s 状态 %s 不接受新候选（仅在 drafting/generated 期提交）"
                         % (tid, trial["status"]))
    n0 = ab.max_variant_no(tid)
    added = []
    for i, c in enumerate(cands):
        if not isinstance(c, dict):
            raise ValueError("候选 %d 不是对象" % i)
        direction = str(c.get("direction") or "").strip()
        pl = c.get("payload")
        if not isinstance(pl, dict):
            raise ValueError("候选 %d 缺 payload 对象" % i)
        clean = {}
        for k in REFINE_FIELDS:
            v = pl.get(k)
            if not isinstance(v, str) or not v.strip():
                raise ValueError("候选 %d payload.%s 必须是非空字符串（字段集 %s）"
                                 % (i, k, "/".join(REFINE_FIELDS)))
            clean[k] = v.strip()
        if not direction:
            raise ValueError("候选 %d 缺 direction（思路方向标签，备选/删除分流的依据）" % i)
        vid = "v%d" % (n0 + i + 1)
        ab.variant_add(tid, vid, str(c.get("name") or ("候选%s" % vid)),
                       "candidate", "gen", direction, clean)
        added.append({"vid": vid, "direction": direction})
    ab.trial_set_status(tid, "generated")
    log("[refine] trial %s 收到 %d 个候选：%s" %
        (tid, len(added), "、".join("%s(%s)" % (a["vid"], a["direction"])
                                    for a in added)))
    return added


def refine_ablate_begin(cfg=None, traj=None, store=None, tid="", rnd=1, vid=""):
    """每变体共用 trial 冻结知识；每轮独立空白轨迹库。旧档案才可 legacy。"""
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "refine":
        raise ValueError("no such refine trial: %s" % tid)
    if trial["status"] == "done":
        raise ValueError("trial %s 已结算" % tid)
    variants = ab.variants_of(tid)
    if not [v for v in variants if v["role"] == "candidate"]:
        raise ValueError("trial %s 尚无候选（先生成/提交）" % tid)
    if vid:
        variants = [v for v in variants if v["vid"] == vid]
        if not variants:
            raise ValueError("trial %s 无变体 %s" % (tid, vid))
    name = trial["target"]
    cat = trial["scope"].get("category", "misc")
    production_traj = traj or _load_traj(cfg)
    modern = _assert_environment_unchanged(tid)
    frozen = _knowledge_snapshot_path(tid)
    if os.path.isfile(frozen):
        from memory.trajstore import TrajStore
        tr = TrajStore(frozen)
        knowledge_mode = "frozen"
    else:
        if modern:
            raise ValueError("trial %s 缺少冻结知识快照；新实验不得回退生产库" % tid)
        tr = production_traj
        knowledge_mode = "legacy-live"
    jobs = []
    env_public = _public_environment(tid) or {}
    os.makedirs(_stage_root(tid), exist_ok=True)
    for v in variants:
        vid = v["vid"]
        card = _shadow_lesson_rows(name, cat, v["payload"])
        kb = _kb_path(tid, vid)
        stat = _build_shadow_db(kb, tr, exclude_case_name=name, inject_card=card)
        run_db = _run_db_path(tid, vid, rnd)
        os.makedirs(os.path.dirname(run_db), exist_ok=True)
        for suffix in ("", "-wal", "-shm"):
            p = run_db + suffix
            if os.path.isfile(p):
                os.remove(p)
        ab.run_record(tid, vid, rnd, "__dispatch__", "ctf-quick",
                      0, 0, 0, 0, note="dispatch_ts=%d" % int(time.time() * 1000))
        jobs.append({"vid": vid, "role": v["role"], "name": v["name"],
                     "kb": kb, "tag": _tag(tid, vid, rnd),
                     "item": name, "category": cat, "kb_stat": stat,
                     "trajectory_db": run_db, "knowledge_mode": knowledge_mode,
                     "knowledge_sha256": env_public.get("knowledge_sha256") or "",
                     "variant_kb_sha256": _sha256_file(kb),
                     "environment_sha256": (_sha256_file(_manifest_path(tid))
                                            if os.path.isfile(_manifest_path(tid)) else "")})
    ab.trial_set_status(tid, "ablate")
    return {"trial": tid, "round": rnd, "rounds": trial["rounds"],
            "kind": "refine", "jobs": jobs, "knowledge_mode": knowledge_mode,
            "note": "冻结知识 + 独立轨迹；旧档案无快照时标为 legacy-live。"}



def _dispatch_ts(traj_ab, tid, vid, rnd):
    r = traj_ab.conn.execute(
        "SELECT note FROM runs WHERE trial_id=? AND variant_id=? AND round=?"
        " AND item='__dispatch__'", (tid, vid, int(rnd))).fetchone()
    if not r:
        return None
    m = re.search(r"dispatch_ts=(\d+)", str(r[0] or ""))
    return int(m.group(1)) if m else None


def refine_report(cfg=None, traj=None, store=None, tid="", vid="", rnd=1,
                  item="", correct=None, note=""):
    """物理复核：冻结正解 + success=1 + 独立轨迹；新实验缺证据 fail closed。"""
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "refine":
        raise ValueError("no such refine trial: %s" % tid)
    if vid not in [v["vid"] for v in ab.variants_of(tid)]:
        raise ValueError("trial %s 无变体 %s" % (tid, vid))
    name = str(item or trial["target"]).strip()
    tr = traj or _load_traj(cfg)
    ch = _challenge_row(tr, name)
    frozen_flag = str((trial.get("scope") or {}).get("flag") or "")
    modern = _assert_environment_unchanged(tid)
    if not ch and not frozen_flag:
        raise ValueError("题 %s 不在台账且 trial 无冻结正解（无法物理裁判）" % name)
    tag = _tag(tid, vid, rnd)
    run_db = _run_db_path(tid, vid, rnd)
    if os.path.isfile(run_db):
        obs = _load_traj(cfg, db_path=run_db)
        observation_mode = "isolated"
    else:
        if modern:
            raise ValueError("trial %s/%s r%s 缺少独立轨迹库；新实验不得回退生产账本" % (tid, vid, rnd))
        obs = tr
        observation_mode = "legacy-live"
    row = obs.conn.execute(
        "SELECT a.flag, a.success FROM attempts a JOIN challenges c"
        " ON a.challenge_id=c.id WHERE c.name=? AND a.trial_tag=?"
        " ORDER BY a.id DESC LIMIT 1", (name, tag)).fetchone()
    tokens = obs.conn.execute(
        "SELECT COALESCE(SUM(cost_tokens),0), COUNT(*) FROM attempts"
        " WHERE trial_tag=?", (tag,)).fetchone()
    d_ts = _dispatch_ts(ab, tid, vid, rnd)
    dur = (int(time.time() * 1000) - d_ts) if d_ts else 0
    claimed = 1 if correct else 0
    if row is None:
        physics_correct = 0
    else:
        got = (row[0] or "").strip()
        want = frozen_flag or ((ch or {}).get("flag") or "").strip()
        physics_correct = 1 if (want and got and got == want and int(row[1] or 0) == 1) else 0
    reject_note = "" if physics_correct == claimed else \
        "（agent 自报 correct=%d 被物理复核覆盖为 %d）" % (claimed, physics_correct)
    ab.run_record(tid, vid, rnd, name, "ctf-quick", dur, int(tokens[0] or 0),
                  int(tokens[1] or 0), physics_correct, "",
                  (str(note or "") + " " + reject_note +
                   " observation_mode=" + observation_mode).strip())
    log("[refine] report %s/%s r%s %s → correct=%d dur=%dms tokens=%s steps=%s%s"
        % (tid, vid, rnd, name, physics_correct, dur, tokens[0], tokens[1],
           " — 物理复核拒绝" if physics_correct != claimed else ""))
    return {"trial": tid, "vid": vid, "round": rnd, "item": name,
            "preset": "ctf-quick", "duration_ms": dur,
            "cost_tokens": int(tokens[0] or 0), "steps": int(tokens[1] or 0),
            "correct": physics_correct, "claimed_correct": claimed,
            "physical_check": True, "observation_mode": observation_mode,
            "trajectory_db": run_db if observation_mode == "isolated" else "",
            "rejected": physics_correct != claimed}



def refine_eval_submit(store=None, tid="", vid="", payload_json=""):
    try:
        ev = json.loads(payload_json)
    except ValueError:
        raise ValueError("--json 不是合法 JSON")
    if not isinstance(ev, dict):
        raise ValueError("evaluation 必须是 {verdict, score, defects, complexity_note} 对象")
    verdict = str(ev.get("verdict") or "").strip().lower()
    if verdict not in ("pass", "fail", "concern"):
        raise ValueError("verdict 必须是 pass|fail|concern（得到 %r）" % verdict)
    score = ev.get("score", 0)
    try:
        score = float(score)
    except (TypeError, ValueError):
        score = 0.0
    defects = ev.get("defects")
    if not isinstance(defects, list):
        raise ValueError("defects 必须是数组（每条含定位与理由）")
    ab = store or AblationStore()
    if not ab.trial_get(tid):
        raise ValueError("no such trial: %s" % tid)
    ab.eval_record(tid, vid, verdict, max(0.0, min(1.0, score)), defects,
                   str(ev.get("complexity_note") or ""),
                   str(ev.get("note") or ""))
    log("[ablation] eval %s/%s → %s (score %.2f, %d defects)"
        % (tid, vid, verdict, score, len(defects)))
    return {"trial": tid, "vid": vid, "verdict": verdict}


def refine_finalize(cfg=None, store=None, tid="", confirm=False):
    """结算：champion 覆盖生产 case 行（curation overlay 同字段集）并重建
    lessons 影子；alternate → skills/knowledge/alternates.jsonl；dropped 仅留档。
    不 confirm 只出预览（diff 文本），零写入。"""
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "refine":
        raise ValueError("no such refine trial: %s" % tid)
    rows = ab.variants_of(tid)
    pending = [v for v in rows if v["verdict"] == "pending"]
    if pending:
        # 尚未判优：就地跑一次（verdict_trial 幂等）。
        verdict_trial(ab, tid)
        rows = ab.variants_of(tid)
    champ = [v for v in rows if v["verdict"] == "champion"]
    name = trial["target"]
    preview = []
    apply_lines = []
    if not champ:
        ab.trial_set_status(tid, "done")
        return {"trial": tid, "applied": False, "reason":
                "无 champion（%s）——生产知识不动，备选/删除分流照常执行"
                % "；".join("%s:%s" % (v["vid"], v["verdict_reason"][:60])
                            for v in rows if v["role"] == "candidate"),
                "champion": None}
    v = champ[0]
    from knowledge import load_cases
    cases_path = os.path.join(ENGINE_ROOT, "skills", "knowledge", "cases.jsonl")
    cases = load_cases(os.path.join(ENGINE_ROOT, "skills")) or []
    old = _case_of(cases, name)
    for k in REFINE_FIELDS:
        preview.append("- %s:\n  旧: %s\n  新: %s" %
                       (k, (old or {}).get(k, "（无卡）")[:120],
                        v["payload"].get(k, "")[:120]))
    if not confirm:
        return {"trial": tid, "applied": False, "confirm_required": True,
                "champion": v["vid"], "preview": preview}
    # —— 写入 champion ——
    hit = False
    for c in cases:
        if c.get("name") == name:
            for k in REFINE_FIELDS:
                c[k] = v["payload"].get(k, c.get(k, ""))
            hit = True
            break
    if hit:
        with open(cases_path, "w", encoding="utf-8") as f:
            for c in cases:
                f.write(json.dumps(c, ensure_ascii=False) + "\n")
        apply_lines.append("champion %s 描述已写入 cases.jsonl（%s）" % (v["vid"], name))
    else:
        # 无既有卡（writeup 不存在或未导入）：以 alternates-入knowledge 方式
        # 直接落一张精炼卡（solved=True，source 指向 ablation trial）。
        card = {"id": "case-abl-%s" % tid, "name": name,
                "category": trial["scope"].get("category", "misc"),
                "solved": True, "source": "ablation/%s" % tid,
                "created": int(time.time())}
        card.update(v["payload"])
        cases.append(card)
        with open(cases_path, "w", encoding="utf-8") as f:
            for c in cases:
                f.write(json.dumps(c, ensure_ascii=False) + "\n")
        apply_lines.append("题 %s 无既有卡，champion %s 生成新精炼卡" % (name, v["vid"]))
    # —— 重建 lessons 影子（含自清理）——
    from knowledge import rebuild_lessons
    tr = _load_traj(cfg)
    n, dead, twins = rebuild_lessons(tr, cases)
    apply_lines.append("lessons 影子重建: %d upsert / %d dead / %d twins"
                       % (n, dead, twins))
    # —— 备选库 ——
    alts = [x for x in rows if x["verdict"] == "alternate"]
    if alts:
        with open(_alternates_path(), "a", encoding="utf-8") as f:
            for x in alts:
                f.write(json.dumps({"trial": tid, "name": name,
                                    "direction": x["direction"],
                                    "vid": x["vid"], "payload": x["payload"],
                                    "metrics_note": x["verdict_reason"],
                                    "ts": time.strftime("%Y-%m-%d %H:%M:%S")},
                                   ensure_ascii=False) + "\n")
        apply_lines.append("备选库 +%d（不同思路方向：%s）"
                           % (len(alts), "、".join(a["direction"] for a in alts)))
    drops = [x for x in rows if x["verdict"] == "dropped"]
    if drops:
        apply_lines.append("纯表达重复删除 %d（%s，trial 内留档可查）"
                           % (len(drops), "、".join(x["vid"] for x in drops)))
    ab.trial_set_status(tid, "done")
    # 可再生副本清理，但保留 environment.json 与冻结知识快照供复现。
    stage = _stage_root(tid)
    for sub in ("clean", "runs"):
        _rmtree_safe(os.path.join(stage, sub))
    if os.path.isdir(stage):
        for fn in os.listdir(stage):
            if fn.startswith("kb-") and fn.endswith(".sqlite"):
                try:
                    os.remove(os.path.join(stage, fn))
                except OSError:
                    pass
    log("[refine] finalize %s: %s" % (tid, "; ".join(apply_lines)))
    return {"trial": tid, "applied": True, "champion": v["vid"],
            "lines": apply_lines, "champion_preview": preview}


def _rmtree_safe(p):
    shutil.rmtree(p, ignore_errors=True)


# ---------------------------------------------------------------------------
# evolve：系统演进编排（万物皆可演进）
# ---------------------------------------------------------------------------

def evolve_plan(cfg=None, store=None, target="", rounds=1, user_prompt="",
                freeze=None):
    key = str(target or "").strip()
    if key not in EVOLVE_TARGETS:
        raise ValueError("unknown evolve target %r（engine evolve targets 列表可查）" % key)
    t = EVOLVE_TARGETS[key]
    missing = [f for f in t["files"] if not os.path.isfile(f)]
    if missing:
        raise ValueError("目标 %s 的文件面缺文件：%s" % (key, ", ".join(missing)))
    # 会话口径冻结题集：只收台账已解且有 flag 的题（report 物理复核需要）。
    freeze_names = []
    for n in (freeze or []):
        n = str(n or "").strip()
        if not n:
            continue
        ch = _challenge_row(_load_traj(cfg), n)
        if not ch or not ch["solved"] or not ch["flag"]:
            raise ValueError("冻结题 %r 不在台账已解题（会话复测需正解复核）：跳过或换题" % n)
        freeze_names.append(n)
    ab = store or AblationStore()
    tid = ab.next_trial_id("evolve")
    ab.trial_new(tid, "evolve", key, rounds, user_prompt,
                 {"files": [os.path.relpath(f, PLUGIN_ROOT) for f in t["files"]],
                  "warm": t["warm"], "bench": t["bench"],
                  "freeze": freeze_names})
    # incumbent：文件面快照（byte-faithful，判优与回滚的对照面）
    stage = _stage_root(tid)
    os.makedirs(stage, exist_ok=True)
    snap_dir = os.path.join(stage, "incumbent")
    os.makedirs(snap_dir, exist_ok=True)
    for f in t["files"]:
        dst = os.path.join(snap_dir, os.path.basename(f))
        shutil.copy2(f, dst)
    payload = {"files": [{"rel": os.path.relpath(f, PLUGIN_ROOT),
                          "bytes": os.path.getsize(f)} for f in t["files"]],
               "intent": "incumbent snapshot"}
    ab.variant_add(tid, "v0", "%s（现役）" % t["label"], "incumbent",
                   "current", "current", payload)
    _write_environment_manifest(tid, "evolve", extra={
        "target": key, "incumbent_files": payload["files"],
        "isolation": {"code": "snapshot-apply-bench-rollback",
                      "knowledge": "unchanged", "trajectory": "trial-tagged",
                      "production_promotion": "human-confirmed-only"}})
    log("[evolve] trial %s 建档：目标 %s（%s），%d 个文件已快照于 %s"
        % (tid, key, t["label"], len(t["files"]), snap_dir))
    return tid


def evolve_submit(store=None, tid="", payload_json=""):
    """创造预设 agent 的候选登记。payload: {intent, expected_gain,
    files:[{rel, staging, summary}]}。staging 文件必须位于本 trial staging 区。"""
    try:
        c = json.loads(payload_json)
    except ValueError:
        raise ValueError("--json 不是合法 JSON")
    if not isinstance(c, dict):
        raise ValueError("候选必须是 {intent, files:[...]} 对象")
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "evolve":
        raise ValueError("no such evolve trial: %s" % tid)
    if trial["status"] not in ("drafting", "generated"):
        raise ValueError("trial %s 状态 %s 不接受候选" % (tid, trial["status"]))
    t = EVOLVE_TARGETS.get(trial["target"]) or {}
    stage = _stage_root(tid)
    intent = str(c.get("intent") or "").strip()
    files = c.get("files")
    if not intent:
        raise ValueError("候选缺 intent（这次演进想达成什么）")
    if not isinstance(files, list) or not files:
        raise ValueError("候选缺 files 数组（至少一个变更文件）")
    stage_abs = os.path.abspath(stage)
    plan = []
    for i, f in enumerate(files):
        if not isinstance(f, dict):
            raise ValueError("files[%d] 不是对象" % i)
        rel = str(f.get("rel") or "").strip().replace("\\", "/")
        st = str(f.get("staging") or "").strip()
        st_abs = os.path.abspath(st)
        target_abs = os.path.abspath(os.path.join(PLUGIN_ROOT, rel))
        if not target_abs in [os.path.abspath(x) for x in t.get("files", [])]:
            raise ValueError("files[%d].rel=%r 不在目标 %s 的变更白名单内"
                             % (i, rel, trial["target"]))
        if not os.path.isfile(st_abs):
            raise ValueError("files[%d].staging=%r 不存在（先写进 %s）"
                             % (i, st, stage_abs))
        if not _under(st_abs, stage_abs):
            raise ValueError("files[%d].staging 必须在 staging 区内：%s" % (i, stage_abs))
        plan.append({"rel": rel, "staging": st_abs,
                     "summary": str(f.get("summary") or "")[:300],
                     "target": target_abs})
    payload = {"intent": intent,
               "expected_gain": str(c.get("expected_gain") or "")[:400],
               "files": plan,
               "complexity_note": str(c.get("complexity_note") or "")[:400]}
    n0 = ab.max_variant_no(tid)
    vid = "v%d" % (n0 + 1)
    ab.variant_add(tid, vid, "候选%s：%s" % (vid, intent[:40]), "candidate",
                   "create", intent[:60], payload)
    ab.trial_set_status(tid, "generated")
    log("[evolve] trial %s 收到候选 %s：%s（%d 文件）"
        % (tid, vid, intent[:80], len(plan)))
    return {"vid": vid}


def _under(path, root):
    """path 是否位于 root 目录之下（realpath 判定，防前缀混淆）。"""
    try:
        rp = os.path.realpath(path)
        rr = os.path.realpath(root)
        return os.path.commonpath([rp, rr]) == rr
    except ValueError:
        return False


def _apply_variant_to_production(trial, variant):
    """把候选 staging 文件复制到生产位；返回 rollback 计划（原字节备份于
    trial 区）。任何复制失败 → 已复制部分先还原再抛错（不留半套状态）。"""
    stage = _stage_root(trial["id"])
    os.makedirs(stage, exist_ok=True)
    rb = []
    try:
        seen_targets = set()
        for i, f in enumerate(variant["payload"]["files"]):
            tgt = f["target"]
            if tgt in seen_targets:
                raise ValueError("变体内重复 target：%s（同一生产文件只能有一条变更）" % tgt)
            seen_targets.add(tgt)
            # backup 带序号：同 basename 不同目录的生产文件（或被恶意构造的
            # 重复名）不会互相覆盖备份——自愈用例实锤过的坑。
            rb_path = os.path.join(stage, "prod-backup-%s-%02d-%s"
                                   % (variant["vid"], i, os.path.basename(tgt)))
            existed = os.path.isfile(tgt)
            if existed:
                shutil.copy2(tgt, rb_path)
            rb.append({"target": tgt, "backup": rb_path if existed else None})
            shutil.copy2(f["staging"], tgt)
        return rb
    except Exception:
        for r in rb:
            if r["backup"] and os.path.isfile(r["backup"]):
                shutil.copy2(r["backup"], r["target"])
            elif not r["backup"] and os.path.isfile(r["target"]):
                os.remove(r["target"])
        raise


def _rollback_production(rb):
    for r in rb or []:
        if r.get("backup") and os.path.isfile(r["backup"]):
            shutil.copy2(r["backup"], r["target"])
        elif not r.get("backup") and os.path.isfile(r["target"]):
            os.remove(r["target"])


@_production_exclusive
def evolve_ablate(cfg=None, store=None, tid="", rnd=1):
    """evolve 的机器口径消融：逐候选 apply → bench → 记 run → rollback。
    bench='eval-suite' 跑引擎六维门禁（self 类目标）；'none' 只做语法/结构
    冒烟（py_compile / node --check，物理可运行门）。全部指标引擎自采。"""
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "evolve":
        raise ValueError("no such evolve trial: %s" % tid)
    _assert_environment_unchanged(tid)
    if trial["status"] in ("done", "aborted"):
        raise ValueError("trial %s 已终态" % tid)
    variants = ab.variants_of(tid)
    cands = [v for v in variants if v["role"] == "candidate"]
    if not cands:
        raise ValueError("trial %s 尚无候选" % tid)
    t = EVOLVE_TARGETS.get(trial["target"]) or {}
    bench = t.get("bench", "eval-suite")
    out = []
    for v in cands + [next(x for x in variants if x["role"] == "incumbent")]:
        vid = v["vid"]
        if v["role"] == "incumbent":
            rb = []  # incumbent 本来就在生产位
        else:
            rb = _apply_variant_to_production(trial, v)
        try:
            t0 = time.time()
            if bench == "eval-suite":
                rc, summary = _run_eval_suite(cfg)
                correct = 1 if rc == 0 else 0
                item = "eval-suite"
            else:
                rc, summary = _smoke_check(trial, v)
                correct = 1 if rc == 0 else 0
                item = "smoke-check"
            dur = int((time.time() - t0) * 1000)
            steps = 1
            tokens = 0
            cx = str(v["payload"].get("complexity_note") or "")[:120]
            ab.run_record(tid, vid, rnd, item, "engine", dur, tokens,
                          steps, correct, cx, summary[:300])
            out.append({"vid": vid, "item": item, "correct": correct,
                        "duration_ms": dur, "summary": summary[:200]})
        finally:
            _rollback_production(rb)
    # 会话口径（ctf-quick 冻结题集）由 Host 派发，agent 经 refine_report 同款
    # 通道上报 —— 但 evolve 的物理裁判是 eval-suite 本身，会话口径只采集
    # 快轴。此处不派发（见 lib/index.js ctf-evolve-ablate）。
    ab.trial_set_status(tid, "ablate")
    return {"trial": tid, "round": rnd, "machine": out,
            "note": "机器口径完成（apply→bench→rollback 全自动）；"
                    "会话口径需 Host 派发 ctf-quick 测试"}


def _run_eval_suite(cfg=None):
    """子进程跑引擎 eval-suite（六维门禁 = “演进功能不能是 bug 功能”的机器裁判）。
    返回 (rc, summary)。"""
    import subprocess
    env = dict(os.environ)
    env.pop("CTFPILOT_TRIAL_TAG", None)
    proc = subprocess.run(
        [sys.executable, "-X", "utf8", os.path.join(ENGINE_ROOT, "ctfpilot.py"),
         "eval-suite"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        cwd=ENGINE_ROOT, env=env, timeout=1200)
    out = (proc.stdout or "") + (proc.stderr or "")
    m = re.search(r"RESULT\s*:\s*(PASS|FAIL)", out)
    summary = (m.group(0) if m else "RESULT: ?") + \
        " | " + " / ".join(l.strip() for l in out.splitlines()
                           if "RESULT" in l or "gate" in l.lower())[:400]
    return proc.returncode if m else 1, summary


def _smoke_check(trial, variant):
    """bench='none' 的物理可运行门：py_compile / node --check。

    incumbent 的历史 payload 只有 rel/bytes；从注册目标反解生产路径。
    candidate 必须带显式 target。两种角色都重新核对注册表白名单，且
    Python 与 Node 一样以子进程 returncode 判定，缺文件/缺路径均失败。
    """
    import subprocess
    bad = []
    spec = EVOLVE_TARGETS.get(trial.get("target")) or {}
    allowed = {os.path.normcase(os.path.realpath(os.path.abspath(p))): p
               for p in (spec.get("files") or [])}
    role = variant.get("role") or "candidate"
    for i, f in enumerate(variant["payload"]["files"]):
        label = str(f.get("rel") or ("files[%d]" % i))
        raw_target = str(f.get("target") or "").strip()
        if not raw_target:
            if role != "incumbent":
                bad.append("%s(missing target)" % label)
                continue
            rel = str(f.get("rel") or "").strip()
            if not rel:
                bad.append("%s(missing rel/target)" % label)
                continue
            raw_target = os.path.join(PLUGIN_ROOT, rel)
        tgt = os.path.abspath(raw_target)
        key = os.path.normcase(os.path.realpath(tgt))
        if key not in allowed:
            bad.append("%s(target outside registered files)" % label)
            continue
        tgt = allowed[key]
        label = os.path.basename(tgt) or label
        if not os.path.isfile(tgt):
            bad.append("%s(missing file)" % label)
            continue
        try:
            if tgt.endswith(".py"):
                r = subprocess.run([sys.executable, "-m", "py_compile", tgt],
                                   capture_output=True, timeout=60, text=True,
                                   encoding="utf-8", errors="replace")
                if r.returncode != 0:
                    lines = (r.stderr or r.stdout or "").strip().splitlines()
                    detail = (": " + lines[-1][:120]) if lines else ""
                    bad.append("%s(py_compile rc=%d%s)" %
                               (label, r.returncode, detail))
            elif tgt.endswith((".js", ".mjs")):
                r = subprocess.run(["node", "--check", tgt],
                                   capture_output=True, timeout=60, text=True,
                                   encoding="utf-8", errors="replace")
                if r.returncode != 0:
                    lines = (r.stderr or r.stdout or "").strip().splitlines()
                    detail = (": " + lines[-1][:120]) if lines else ""
                    bad.append("%s(node --check rc=%d%s)" %
                               (label, r.returncode, detail))
            elif tgt.endswith(".yml") and os.path.getsize(tgt) == 0:
                bad.append("%s(empty file)" % label)
        except Exception as e:
            bad.append("%s(%s)" % (label, str(e)[:120]))
    if bad:
        return 1, "smoke FAIL: " + ", ".join(bad)
    return 0, "smoke PASS: py_compile/node check ok"


@_production_exclusive
def evolve_adopt(cfg=None, store=None, tid="", confirm=False):
    """采纳 champion：重新应用生产位 + 走 RSI version-chain（复用 rsi.py 的
    双写快照机制）。无 champion → 仅返回原因，不动生产。"""
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "evolve":
        raise ValueError("no such evolve trial: %s" % tid)
    _assert_environment_unchanged(tid)
    rows = ab.variants_of(tid)
    if any(v["verdict"] == "pending" for v in rows):
        verdict_trial(ab, tid)
        rows = ab.variants_of(tid)
    champ = [v for v in rows if v["verdict"] == "champion"]
    if not champ:
        return {"trial": tid, "adopted": False, "reason":
                "无 champion，生产面未动。" +
                "；".join("%s: %s" % (v["vid"], v["verdict"]) for v in rows)}
    v = champ[0]
    t = EVOLVE_TARGETS.get(trial["target"]) or {}
    if not confirm:
        return {"trial": tid, "adopted": False, "confirm_required": True,
                "champion": v["vid"], "intent": v["payload"].get("intent"),
                "files": [f["rel"] for f in v["payload"]["files"]],
                "warm_note": "需重启 DSH 生效" if t.get("warm") else "下一次 spawn 即生效"}
    rb = _apply_variant_to_production(trial, v)
    # —— RSI 采纳（提案 + version-chain，快照物理落 skills/rsi/）——
    import rsi as R
    pid = "rsi-%s-%s" % (trial["target"], tid.split("-", 2)[-1])
    rec = {"type": "evolve", "target": trial["target"],
           "vid": v["vid"], "intent": v["payload"].get("intent", ""),
           "trial": tid,
           "why": "[evolve] %s trial %s champion %s: %s"
                  % (trial["target"], tid, v["vid"],
                     v["payload"].get("intent", "")),
           "gate": "ablation eval-suite + evaluate preset"}
    paths = R.ledger_paths()
    with open(paths["proposals"], "a", encoding="utf-8") as f:
        rec2 = dict(rec)
        rec2.update({"id": pid, "status": "proposed",
                     "ts": time.strftime("%Y-%m-%d %H:%M:%S")})
        f.write(json.dumps(rec2, ensure_ascii=False) + "\n")
    cand = [f["target"] for f in v["payload"]["files"]]
    inc = [os.path.join(_stage_root(tid), "incumbent", os.path.basename(f))
           for f in t.get("files", [])]
    try:
        hit = R.transition(pid, "adopted", note="evolve trial %s" % tid,
                           chain_fields={
                               "winner": "%s %s" % (trial["target"], v["vid"]),
                               "change": [f["summary"] for f in
                                          v["payload"]["files"]]
                               + ["intent: " + str(v["payload"].get("intent"))],
                               "rollback": "incumbent snapshots: %s" %
                                           os.path.join(_stage_root(tid), "incumbent"),
                               "evidence": {"trial": tid,
                                            "preset_env": "ctf-quick+engine"}},
                           candidate_files=cand, incumbent_files=inc)
    except Exception as e:
        _rollback_production(rb)
        return {"trial": tid, "adopted": False, "reason":
                "RSI 采纳异常，生产已回滚：%s" % e}
    ab.trial_set_status(tid, "done")
    log("[evolve] %s champion %s 已采纳为 %s（chain_entry %s）"
        % (tid, v["vid"], pid, hit.get("chain_entry")))
    return {"trial": tid, "adopted": True, "champion": v["vid"],
            "pid": pid, "chain_entry": hit.get("chain_entry"),
            "files": [f["rel"] for f in v["payload"]["files"]],
            "warm_note": "需重启 DSH 生效" if t.get("warm") else
            "下一次引擎调用即生效，adoption 后立即跑 eval-suite 复核"}


def evolve_apply_hold(cfg=None, store=None, tid="", vid="", rnd=1):
    """候选保持用于会话复测；元数据失败也必须回滚，终态不得再次 apply。"""
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "evolve":
        raise ValueError("no such evolve trial: %s" % tid)
    if trial["status"] in ("done", "aborted"):
        raise ValueError("trial %s 已终态，拒绝再次 apply" % tid)
    _assert_environment_unchanged(tid)
    hold_path = os.path.join(_stage_root(tid), "hold.json")
    if os.path.isfile(hold_path):
        with open(hold_path, "r", encoding="utf-8") as f:
            cur = json.load(f)
        raise ValueError("trial %s 已有 hold 中的变体 %s（r%s）——先 release 再 apply"
                         % (tid, cur.get("vid"), cur.get("rnd")))
    variants = ab.variants_of(tid)
    v = next((x for x in variants if x["vid"] == vid and x["role"] == "candidate"), None)
    if not v:
        raise ValueError("trial %s 无候选变体 %s" % (tid, vid))
    _acquire_production_lock(tid)
    rb = []
    try:
        rb = _apply_variant_to_production(trial, v)
        with open(hold_path, "w", encoding="utf-8") as f:
            json.dump({"vid": vid, "rnd": int(rnd), "ts": time.time(), "rollback": rb}, f, ensure_ascii=False)
    except Exception:
        _rollback_production(rb)
        if os.path.isfile(hold_path):
            os.remove(hold_path)
        _release_production_lock(tid)
        raise
    ab.run_record(tid, vid, rnd, "__dispatch__", "ctf-quick",
                  0, 0, 0, 0, note="dispatch_ts=%d" % int(time.time() * 1000))
    freeze_info = []
    for n in (trial["scope"].get("freeze") or []):
        ch = _challenge_row(_load_traj(cfg), n)
        if ch and ch["solved"] and ch["flag"]:
            freeze_info.append({"name": n, "category": ch["category"], "dir_path": ch["dir_path"]})
    log("[evolve] trial %s 变体 %s 已应用并保持；完成后必须 release" % (tid, vid))
    return {"trial": tid, "vid": vid, "round": int(rnd),
            "applied": [f["rel"] for f in v["payload"]["files"]],
            "tag": _tag(tid, vid, rnd), "freeze": freeze_info,
            "hint": "变体已生效；结束后 evolve release 还原"}



def evolve_release(cfg=None, store=None, tid=""):
    """会话口径消融锚点②：还原 hold 中的变体（无 hold = no-op 报告）。"""
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "evolve":
        raise ValueError("no such evolve trial: %s" % tid)
    hold_path = os.path.join(_stage_root(tid), "hold.json")
    if not os.path.isfile(hold_path):
        _release_production_lock(tid)
        return {"trial": tid, "released": 0, "note": "无 hold 中的变体"}
    with open(hold_path, "r", encoding="utf-8") as f:
        cur = json.load(f)
    _rollback_production(cur.get("rollback"))
    os.remove(hold_path)
    _release_production_lock(tid)
    log("[evolve] trial %s 变体 %s 已还原 incumbent（生产面回滚）"
        % (tid, cur.get("vid")))
    return {"trial": tid, "released": 1, "vid": cur.get("vid")}


def evolve_revert(store=None, tid=""):
    """强制还原 incumbent；不得回滚其他 trial 正在占用的生产位。"""
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial or trial["kind"] != "evolve":
        raise ValueError("no such evolve trial: %s" % tid)
    lock_path = _production_lock_path()
    if os.path.isfile(lock_path):
        try:
            with open(lock_path, "r", encoding="utf-8") as f:
                lock_owner = json.load(f).get("trial")
        except (OSError, ValueError):
            lock_owner = "unknown"
        if lock_owner != tid:
            raise ValueError("不能回滚 %s：生产演进位正被 %s 占用" % (tid, lock_owner))
    t = EVOLVE_TARGETS.get(trial["target"]) or {}
    snap_dir = os.path.join(_stage_root(tid), "incumbent")
    n = 0
    for f in t.get("files", []):
        src = os.path.join(snap_dir, os.path.basename(f))
        if os.path.isfile(src):
            shutil.copy2(src, f)
            n += 1
    ab.trial_set_status(tid, "aborted")
    _release_production_lock(tid)
    log("[evolve] %s 生产面已还原 incumbent（%d 文件）" % (tid, n))
    return {"trial": tid, "reverted": n}



# ---------------------------------------------------------------------------
# 状态/列表/中止
# ---------------------------------------------------------------------------

def eval_brief(store=None, tid=""):
    """评价预设会话的原料包：全变体 payload 全文 + incumbent 识别，
    面向 Host 注入用（payload 大小可控：字段均为凝练文本）。"""
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial:
        raise ValueError("no such trial: %s" % tid)
    variants = ab.variants_of(tid)
    t = (EVOLVE_TARGETS.get(trial["target"], {})
         if trial["kind"] == "evolve" else {})
    return {
        "trial": tid, "kind": trial["kind"], "target": trial["target"],
        "user_prompt": trial.get("user_prompt", ""),
        "rounds": trial["rounds"], "status": trial["status"],
        "plugins_root": _ws_root() if trial["kind"] == "evolve" else "",
        "target_files": [os.path.relpath(f, _ws_root())
                         for f in (t.get("files") or [])],
        "variants": [{"vid": v["vid"], "name": v["name"],
                      "role": v["role"], "direction": v["direction"],
                      "origin": v["origin"], "payload": v["payload"]}
                     for v in variants],
    }


def _hold_snapshot(tid):
    """读 hold 标记（无/坏文件 → None；面板据提示 release）。"""
    hp = os.path.join(_stage_root(tid), "hold.json")
    if not os.path.isfile(hp):
        return None
    try:
        with open(hp, "r", encoding="utf-8") as f:
            cur = json.load(f)
        return {"vid": cur.get("vid"), "rnd": cur.get("rnd")}
    except (OSError, ValueError):
        return None


def trial_status(store=None, tid=""):
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial:
        raise ValueError("no such trial: %s" % tid)
    variants = ab.variants_of(tid)
    runs = ab.runs_of(tid)
    evals = ab.evals_of(tid)
    items_real = [r for r in runs if r["item"] != "__dispatch__"]
    # 每变体的运行中指标（判优前的实况进度；全量判优看 verdict）。
    vstats = {}
    for v in variants:
        vr = [r for r in items_real if r["vid"] == vid_of(v)]
        n = len(vr)
        vstats[v["vid"]] = {
            "runs": n,
            "correct": sum(1 for r in vr if r["correct"]),
            "duration_ms_avg": (sum(r["duration_ms"] for r in vr) // n) if n else 0,
            "cost_tokens_avg": (sum(r["cost_tokens"] for r in vr) // n) if n else 0,
            "steps_avg": (sum(r["steps"] for r in vr) // n) if n else 0,
        }
    rounds_planned = int(trial["rounds"] or 1)
    want_runs = rounds_planned * max(len(variants), 1)
    # 对外状态只是只读投影：正解仍留在 trial_get() 的内部 scope 供物理裁判，
    # 但不随 ablation status 暴露给生成/评价会话；摘要若误含同值也一并脱敏。
    public_scope = dict(trial.get("scope", {}) or {})
    secret = public_scope.pop("flag", "")
    if "summary" in public_scope:
        public_scope["summary"] = _safe_material_summary(public_scope["summary"], secret)
    t = {"trial": trial["id"], "kind": trial["kind"],
         "target": trial["target"],
         "target_label": (EVOLVE_TARGETS.get(trial["target"], {})
                          .get("label", trial["target"])),
         "status": trial["status"], "rounds": trial["rounds"],
         "round_done": trial["round_done"], "user_prompt": trial["user_prompt"],
         "scope": public_scope,
         "runs": [{"vid": r["vid"], "round": r["round"], "item": r["item"],
                   "correct": r["correct"], "duration_ms": r["duration_ms"],
                   "cost_tokens": r["cost_tokens"], "steps": r["steps"],
                   "note": r["note"], "ts": r["ts"]} for r in items_real],
          "runs_planned": want_runs,
          # evolve 会话口径复测中（变体临时应用未 release）：面板高亮提醒。
          "hold": _hold_snapshot(tid) if trial["kind"] == "evolve" else None,
         "variants": [{"vid": v["vid"], "name": v["name"], "role": v["role"],
                       "direction": v["direction"], "verdict": v["verdict"],
                       "stats": vstats.get(v["vid"], {"runs": 0}),
                       "payload_keys": sorted(v["payload"].keys())}
                      for v in variants],
         "runs_total": len(items_real),
         "evals_done": len(evals),
         "environment": _public_environment(tid),
         "updated": trial["updated"],
         "hint": _phase_hint(trial, variants, items_real, evals)}
    if trial["status"] in ("adjudicating", "done"):
        t["verdict"] = verdict_trial(ab, tid, save=False)
    return t


def vid_of(v):
    return v["vid"]


def _phase_hint(trial, variants, runs, evals):
    cands = [v for v in variants if v["role"] == "candidate"]
    if not cands:
        return "drafting：尚未生成候选（派发生成预设会话）"
    if trial["status"] == "generated":
        return "generated：候选已就绪，可发起消融（ctf-quick 测试环境）"
    if trial["status"] == "ablate":
        want = trial["rounds"] * len(variants)
        if len(runs) < want:
            return "ablate：消融运行 %d/%d（报告未齐：每变体每轮一条）" % (len(runs), want)
        if len(evals) < len(cands):
            return "adjudicating：消融已齐，评价 %d/%d（派发评价预设会话）" % (len(evals), len(cands))
        return "ready：可判优入库（verdict/finalize|adopt）"
    if trial["status"] == "adjudicating":
        return "adjudicating：判定中/待结算"
    return "done"


def trials_status(kind=None, limit=20):
    ab = AblationStore()
    rows = ab.trials_list(kind=kind, limit=limit)
    for r in rows:
        t = r["trial"] = r["id"]
        vs = ab.variants_of(r["id"])
        runs = [x for x in ab.runs_of(r["id"]) if x["item"] != "__dispatch__"]
        r["variants"] = len(vs)
        r["candidates"] = len([v for v in vs if v["role"] == "candidate"])
        r["runs"] = len(runs)
        r["champion"] = next((v["vid"] for v in vs
                              if v["verdict"] == "champion"), None)
    return {"kind": kind or "all", "trials": rows}


def trial_abort(store=None, tid=""):
    ab = store or AblationStore()
    trial = ab.trial_get(tid)
    if not trial:
        raise ValueError("no such trial: %s" % tid)
    if trial["kind"] == "evolve":
        evolve_revert(store=ab, tid=tid)
    else:
        ab.trial_set_status(tid, "aborted")
    log("[ablation] trial %s aborted" % tid)
    return {"trial": tid, "aborted": True}


# ---------------------------------------------------------------------------
# selftest（全隔离：MEMORY_DIR 钩子 + 引擎副本检查面只读）
# ---------------------------------------------------------------------------

def selftest(root=None):
    """返回 (passed, failed, messages)。零生产写入。"""
    import tempfile
    msgs = []

    def check(name, fn):
        try:
            fn()
            msgs.append(("ok", name))
        except Exception as e:
            msgs.append(("bad", "%s: %s" % (name, e)))

    tmp = root or tempfile.mkdtemp(prefix="abl-selftest-")
    global MEMORY_DIR
    saved = MEMORY_DIR
    os.makedirs(tmp, exist_ok=True)
    MEMORY_DIR = tmp

    def t_store_cycle():
        store = AblationStore(os.path.join(tmp, "ab-0001.sqlite"))
        store.trial_new("ab-0001", "refine", "demo-chall", 2, "p", {"names": ["demo-chall"]})
        store.variant_add("ab-0001", "v0", "inc", "incumbent", "current", "", {"signals": "x"})
        store.variant_add("ab-0001", "v1", "c1", "candidate", "gen", "方向A", {"signals": "y"})
        store.run_record("ab-0001", "v0", 1, "demo-chall", "ctf-quick", 10000, 50, 8, 1)
        store.run_record("ab-0001", "v1", 1, "demo-chall", "ctf-quick", 6000, 30, 5, 1)
        # 幂等 upsert：同 key 再记 = 覆盖
        store.run_record("ab-0001", "v1", 1, "demo-chall", "ctf-quick", 5500, 28, 4, 1)
        runs = store.runs_of("ab-0001")
        assert len([r for r in runs if r["item"] == "demo-chall"]) == 2
        v1 = [r for r in runs if r["vid"] == "v1"][0]
        assert v1["duration_ms"] == 5500, "upsert 覆盖失败"
        ev = store.evals_of("ab-0001")
        assert ev == {}
        store.eval_record("ab-0001", "v1", "pass", 0.9, ["- 无"], "O(n) 词典扫描")
        ev = store.evals_of("ab-0001")
        assert ev["v1"]["verdict"] == "pass" and abs(ev["v1"]["score"] - 0.9) < 1e-6

    def t_verdict_gates():
        st = AblationStore(os.path.join(tmp, "ab-0002.sqlite"))
        st.trial_new("ab-0002", "refine", "x", 1, "", {"names": ["x"]})
        st.variant_add("ab-0002", "v0", "inc", "incumbent", "current", "", {})
        st.variant_add("ab-0002", "v1", "wrong", "candidate", "gen", "方向A", {})
        st.variant_add("ab-0002", "v2", "slow", "candidate", "gen", "方向A", {})
        st.variant_add("ab-0002", "v3", "fast", "candidate", "gen", "方向B", {})
        # v1 一次错误答案；v2 慢但全对；v3 快全对但评价 fail
        st.run_record("ab-0002", "v0", 1, "x", "ctf-quick", 10000, 100, 10, 1)
        st.run_record("ab-0002", "v1", 1, "x", "ctf-quick", 3000, 20, 2, 0)
        st.run_record("ab-0002", "v2", 1, "x", "ctf-quick", 20000, 300, 22, 1)
        st.run_record("ab-0002", "v3", 1, "x", "ctf-quick", 4000, 30, 3, 1)
        st.eval_record("ab-0002", "v3", "fail", 0.1, ["- 伪信号"], "O(n^2)")
        blob = verdict_trial(st, "ab-0002")
        fin = {r["vid"]: r["final"] for r in blob["rows"]}
        assert fin["v1"] == "rejected", "错误答案必须被否决: %s" % fin
        assert fin["v3"] == "rejected", "评价 fail 必须被否决: %s" % fin
        # 唯一全对的候选 v2 其实比 incumbent 慢：不应加冕，但也不该被否决
        assert fin["v2"] == "champion_missing", "慢于 incumbent 的幸存者不得加冕: %s" % fin
        assert blob["champion"] is None

    def t_verdict_alternates():
        st = AblationStore(os.path.join(tmp, "ab-0003.sqlite"))
        st.trial_new("ab-0003", "refine", "y", 1, "", {})
        st.variant_add("ab-0003", "v0", "inc", "incumbent", "current", "", {})
        st.variant_add("ab-0003", "v1", "champ", "candidate", "gen", "编码链速攻", {})
        st.variant_add("ab-0003", "v2", "alt", "candidate", "gen", "流量侧写", {})
        st.variant_add("ab-0003", "v3", "expr", "candidate", "gen", "编码链速攻", {})
        for vid, dur in (("v0", 12000), ("v1", 5000), ("v2", 7000), ("v3", 8000)):
            ok = 1
            st.run_record("ab-0003", vid, 1, "y", "ctf-quick", dur, 100, 10, ok)
        blob = verdict_trial(st, "ab-0003")
        fin = {r["vid"]: r["final"] for r in blob["rows"]}
        assert blob["champion"] == "v1"
        assert fin["v2"] == "alternate", "异思路→备选: %s" % fin
        assert fin["v3"] == "dropped", "同思路纯表达→删除: %s" % fin

    def t_verdict_no_margin():
        st = AblationStore(os.path.join(tmp, "ab-0004.sqlite"))
        st.trial_new("ab-0004", "refine", "z", 1, "", {})
        st.variant_add("ab-0004", "v0", "inc", "incumbent", "current", "", {})
        st.variant_add("ab-0004", "v1", "tiny", "candidate", "gen", "A", {})
        st.run_record("ab-0004", "v0", 1, "z", "ctf-quick", 10000, 100, 10, 1)
        st.run_record("ab-0004", "v1", 1, "z", "ctf-quick", 9900, 99, 10, 1)
        blob = verdict_trial(st, "ab-0004")
        assert blob["champion"] is None, "不达 3% 门限不得加冕"

    def t_verdict_incomplete():
        st = AblationStore(os.path.join(tmp, "ab-0005.sqlite"))
        st.trial_new("ab-0005", "refine", "w", 1, "", {})
        st.variant_add("ab-0005", "v0", "inc", "incumbent", "current", "", {})
        st.variant_add("ab-0005", "v1", "c", "candidate", "gen", "A", {})
        st.run_record("ab-0005", "v0", 1, "w", "ctf-quick", 1000, 1, 1, 1)
        try:
            verdict_trial(st, "ab-0005")
            raise AssertionError("消融未齐不应可判优")
        except ValueError:
            pass

    def t_refine_schema_guard():
        st = AblationStore(os.path.join(tmp, "ab-0006.sqlite"))
        st.trial_new("ab-0006", "refine", "s", 1, "", {})
        st.variant_add("ab-0006", "v0", "inc", "incumbent", "current", "", {"signals": "旧"})
        bad_cases = ["[]", {"x": 1},
                     [{"payload": {"signals": "无 direction"}}],
                     [{"direction": "A", "payload": {"signals": "只填了一半"}}]]
        for js in bad_cases:
            try:
                refine_submit(store=st, tid="ab-0006",
                              payload_json=js if isinstance(js, str) else json.dumps(js))
                raise AssertionError("非法候选应被拒：%r" % (js,))
            except ValueError:
                pass
        rows = st.variants_of("ab-0006")
        assert len(rows) == 1, "非法候选不应混入（schema 守门失败）: %d" % len(rows)
        assert st.trial_get("ab-0006")["status"] == "drafting"
        good = [{"direction": "A", "name": "g1",
                 "payload": {k: "x" for k in REFINE_FIELDS}}]
        added = refine_submit(store=st, tid="ab-0006", payload_json=json.dumps(good))
        assert len(added) == 1 and added[0]["vid"] == "v1"

    def t_refine_default_store_binding():
        # 生产 CLI（ctfpilot.do_refine）按关键字只传 tid/payload_json；
        # 默认 AblationStore 必须可用，且本用例由 selftest 的 MEMORY_DIR 隔离。
        st = AblationStore()
        st.trial_new("ab-default-store", "refine", "s", 1, "", {})
        st.variant_add("ab-default-store", "v0", "inc", "incumbent", "current", "", {})
        good = [{"direction": "A", "name": "default-store",
                 "payload": {k: "x" for k in REFINE_FIELDS}}]
        added = refine_submit(tid="ab-default-store", payload_json=json.dumps(good))
        assert len(added) == 1 and added[0]["vid"] == "v1"
        assert st.trial_get("ab-default-store")["status"] == "generated"

    def t_refine_material_safe():
        # 旧 trial 的 scope 没有摘要；安全材料接口应从台账补取，且不透传正解。
        from memory.trajstore import TrajStore
        ts = TrajStore(os.path.join(tmp, "material-traj.sqlite"))
        cid = ts.new_challenge("material-safe", "crypto", "", "auto",
                               "safe-ledger-summary")
        ts.finish_challenge(cid, 1, "flag{synthetic-material-secret}")
        st = AblationStore(os.path.join(tmp, "ab-material.sqlite"))
        st.trial_new("ab-material", "refine", "material-safe", 1, "",
                     {"category": "crypto", "flag": "flag{synthetic-material-secret}"})
        out = refine_material(traj=ts, store=st, tid="ab-material")
        assert out["summary"] == "safe-ledger-summary"
        assert "flag" not in out
        assert "synthetic-material-secret" not in json.dumps(out)
        st.trial_new("ab-no-material", "refine", "not-in-ledger", 1, "", {})
        try:
            refine_material(traj=ts, store=st, tid="ab-no-material")
            raise AssertionError("无摘要且无 writeup 时必须拒绝生成")
        except ValueError as e:
            assert "没有可用材料" in str(e)

    def t_trial_status_redacts_flag():
        st = AblationStore(os.path.join(tmp, "ab-status.sqlite"))
        st.trial_new("ab-status", "refine", "status-safe", 1, "",
                     {"category": "misc", "summary": "safe-summary",
                      "flag": "flag{synthetic-status-secret}"})
        st.variant_add("ab-status", "v0", "inc", "incumbent", "current", "", {})
        out = trial_status(store=st, tid="ab-status")
        assert "flag" not in out["scope"]
        assert "synthetic-status-secret" not in json.dumps(out)
        assert out["scope"]["summary"] == "safe-summary"
        # 仅净化输出副本；内部 trial_get 仍须拿到正解供物理复核。
        assert st.trial_get("ab-status")["scope"]["flag"] == "flag{synthetic-status-secret}"

    def t_kb_isolation():
        st = AblationStore(os.path.join(tmp, "ab-0007.sqlite"))
        tdb = os.path.join(tmp, "traj-0007.sqlite")
        from memory.trajstore import TrajStore
        prod = TrajStore(tdb)
        prod.add_lesson(0, "misc", "case:k", "case 'k': 原卡", "链: 原链")
        prod.add_lesson(0, "web", "case:other", "case 'other': 他卡", "")
        st.trial_new("ab-0007", "refine", "k", 1, "",
                     {"names": ["k"], "category": "misc"})
        st.variant_add("ab-0007", "v0", "inc", "incumbent", "current", "",
                       {k: "旧描述" for k in REFINE_FIELDS})
        st.variant_add("ab-0007", "v1", "c", "candidate", "gen", "D",
                       {k: "新描述" for k in REFINE_FIELDS})
        blob = refine_ablate_begin(traj=prod, store=st, tid="ab-0007", rnd=1)
        jobs = blob["jobs"]
        assert len(jobs) == 2, "incumbent+候选都要有影子库"
        for job in jobs:
            kb = job["kb"]
            assert kb.endswith(".sqlite") and os.path.isfile(kb), "影子库未生成"
            sh = TrajStore(kb)
            rows = sh.conn.execute(
                "SELECT technique, when_to_use FROM lessons ORDER BY id").fetchall()
            techs = [r[0] for r in rows]
            assert "case:k" in techs, "变体卡必须注入"
            assert "case:other" in techs, "生产其他卡保留（同构检索面）"
            # 原生产库零污染
        prows = prod.conn.execute(
            "SELECT technique FROM lessons ORDER BY id").fetchall()
        assert [r[0] for r in prows] == ["case:k", "case:other"], \
            "生产库被污染：" + str(prows)
        # v0/v1 注入的是各自变体描述
        def _read_sig(job):
            sh = TrajStore(job["kb"])
            r = sh.conn.execute(
                "SELECT snippet FROM lessons WHERE technique='case:k'").fetchone()
            return r[0] if r else ""
        assert "旧描述" in _read_sig(jobs[0])
        assert "新描述" in _read_sig(jobs[1])

    def t_report_physical_check():
        # 假轨迹库：两题，一正解 flag{a}，一正解 flag{b}；v1 送错 flag
        tdb = os.path.join(tmp, "traj.sqlite")
        from memory.trajstore import TrajStore
        ts = TrajStore(tdb)
        os.environ.pop("CTFPILOT_TRIAL_TAG", None)
        c1 = ts.new_challenge("ph-1", "misc", "d", "auto", "s")
        ts.finish_challenge(c1, 1, "flag{a}")
        ts.log_attempt(c1, "probe", "", "found", 1, flag="flag{wrong}",
                       trial_tag="ab-0500:v1:r1")
        ts.log_attempt(c1, "probe", "", "step", 0, flag="", cost_tokens=17,
                       trial_tag="ab-0500:v1:r1")
        st = AblationStore(os.path.join(tmp, "ab-0500.sqlite"))
        st.trial_new("ab-0500", "refine", "ph-1", 1, "",
                     {"names": ["ph-1"], "flag": "flag{a}"})
        st.variant_add("ab-0500", "v1", "c", "candidate", "gen", "D", {})
        st.run_record("ab-0500", "v1", 1, "__dispatch__", "ctf-quick",
                      0, 0, 0, 0, note="dispatch_ts=%d" % (int(time.time() * 1000) - 500))
        out = refine_report(traj=ts, store=st, tid="ab-0500", vid="v1",
                            rnd=1, item="ph-1", correct=1)
        assert out["correct"] == 0, "物理复核应拒绝错误 flag"
        assert out["cost_tokens"] == 17 and out["steps"] == 2
        assert 400 <= out["duration_ms"] <= 5000, "引擎计时异常"

    def t_evolve_targets_guard():
        for k, t2 in EVOLVE_TARGETS.items():
            assert t2["files"] and t2["label"]
            assert isinstance(t2["warm"], bool)
        assert len({tuple(t2["files"]) for t2 in EVOLVE_TARGETS.values()}) > 1

    def t_evolve_apply_rollback():
        # 自造目标：插件根下临时目标文件（模拟生产位）
        prod = os.path.join(tmp, "ev-target.py")
        with open(prod, "w", encoding="utf-8") as f:
            f.write("# incumbent\n")
        stage = os.path.join(tmp, "stage-0008")
        os.makedirs(os.path.join(stage, "cand-v1"), exist_ok=True)
        cand = os.path.join(stage, "cand-v1", "ev-target.py")
        with open(cand, "w", encoding="utf-8") as f:
            f.write("# candidate\n")
        trial = {"id": "ev-0008", "target": "x"}
        var = {"vid": "v1", "payload": {"files": [
            {"rel": "anything/ev-target.py", "staging": cand,
             "summary": "s", "target": prod}]}}
        rb = _apply_variant_to_production(trial, var)
        assert open(prod, encoding="utf-8").read() == "# candidate\n"
        _rollback_production(rb)
        assert open(prod, encoding="utf-8").read() == "# incumbent\n", "生产回滚失败"
        # 中断自愈：apply 中途抛错的还原
        var["payload"]["files"].append(
            {"rel": "x", "staging": os.path.join(stage, "missing.py"),
             "summary": "s", "target": prod})
        try:
            _apply_variant_to_production(trial, var)
            raise AssertionError("缺文件应抛")
        except Exception:
            pass
        assert open(prod, encoding="utf-8").read() == "# incumbent\n", "半套状态未自愈"

    def t_alternates_append():
        # 备选库是追加型 jsonl（一行一备选）；在自隔离路径上验证形状与幂等性。
        p = os.path.join(tmp, "alternates.jsonl")
        import ablation as _self
        _self_backup = _self._alternates_path
        try:
            _self._alternates_path = lambda: p
            with open(p, "a", encoding="utf-8") as f:
                f.write(json.dumps({"trial": "t", "direction": "D"},
                                   ensure_ascii=False) + "\n")
            with open(p, "a", encoding="utf-8") as f:
                f.write(json.dumps({"trial": "t2", "direction": "E"},
                                   ensure_ascii=False) + "\n")
            rows = [json.loads(x) for x in
                    open(p, encoding="utf-8").read().splitlines() if x.strip()]
            assert len(rows) == 2 and rows[0]["direction"] == "D"
        finally:
            _self._alternates_path = _self_backup

    def t_complexity_scores():
        assert _complexity_score("O(1)") < _complexity_score("O(n)")
        assert _complexity_score("O(n^2)") < _complexity_score("O(2^n)")
        assert _complexity_score("") == _complexity_score("未知记法")
        s = score_variants({
            "inc": {"duration_ms_avg": 100, "cost_tokens_avg": 10,
                    "steps_avg": 2, "complexity_score": 1, "eval_score": 1.0},
            "b": {"duration_ms_avg": 200, "cost_tokens_avg": 20,
                  "steps_avg": 4, "complexity_score": 3, "eval_score": 0.0},
        }, "inc")
        assert s["inc"] < s["b"], "全轴占优者综合分必须更低: %s" % s
        # 比率归一不受 min-max 放大效应影响：1% 真实差异 = 1% 分差。
        tiny = score_variants({
            "inc": {"duration_ms_avg": 10000, "cost_tokens_avg": 100,
                    "steps_avg": 10, "complexity_score": 4, "eval_score": 0.0},
            "t": {"duration_ms_avg": 9900, "cost_tokens_avg": 99,
                  "steps_avg": 10, "complexity_score": 4, "eval_score": 0.0},
        }, "inc")
        assert 0.99 <= tiny["t"] / tiny["inc"] <= 1.0, "1% 差异应得 1% 分差: %s" % tiny


    def t_frozen_snapshot_and_isolated_report():
        from memory.trajstore import TrajStore
        prod = TrajStore(os.path.join(tmp, "frozen-prod.sqlite"))
        prod.add_lesson(0, "misc", "case:old", "case 'old': 原卡", "旧链")
        cid = prod.new_challenge("frozen-ch", "misc", "d", "auto", "s")
        prod.finish_challenge(cid, 1, "flag{frozen}")
        st = AblationStore(os.path.join(tmp, "frozen-ab.sqlite"))
        st.trial_new("ab-frozen", "refine", "frozen-ch", 1, "", {"category": "misc", "flag": "flag{frozen}"})
        st.variant_add("ab-frozen", "v0", "inc", "incumbent", "current", "", {k: "old" for k in REFINE_FIELDS})
        st.variant_add("ab-frozen", "v1", "cand", "candidate", "gen", "D", {k: "new" for k in REFINE_FIELDS})
        _freeze_knowledge_snapshot("ab-frozen", prod)
        prod.add_lesson(0, "misc", "case:late", "case 'late': 后改卡", "不应混入")
        blob = refine_ablate_begin(traj=prod, store=st, tid="ab-frozen", rnd=1, vid="v1")
        job = blob["jobs"][0]
        assert blob["knowledge_mode"] == "frozen" and len(job["variant_kb_sha256"]) == 64
        sh = TrajStore(job["kb"])
        assert sh.conn.execute("SELECT COUNT(*) FROM lessons WHERE technique='case:late'").fetchone()[0] == 0
        obs = TrajStore(job["trajectory_db"])
        ocid = obs.new_challenge("frozen-ch", "misc", "clean", "auto", "s")
        obs.log_attempt(ocid, "probe", "test", "found", 1, flag="flag{frozen}", cost_tokens=7, trial_tag="ab-frozen:v1:r1")
        out = refine_report(traj=prod, store=st, tid="ab-frozen", vid="v1", rnd=1, item="frozen-ch", correct=1)
        assert out["correct"] == 1 and out["observation_mode"] == "isolated"
        assert prod.conn.execute("SELECT COUNT(*) FROM attempts").fetchone()[0] == 0
        obs.log_attempt(ocid, "probe", "test", "retracted", 0, flag="flag{frozen}", trial_tag="ab-frozen:v1:r1")
        rejected = refine_report(traj=prod, store=st, tid="ab-frozen", vid="v1", rnd=1, item="frozen-ch", correct=0)
        assert rejected["correct"] == 0, "正解字符串相同但 success=0 必须判负"
        obs.conn.close(); sh.conn.close()
        # Windows 下已打开 SQLite 不能可靠删除；改用从未创建运行库的 r2，
        # 同样覆盖“新档案缺独立轨迹即 fail closed”的产品路径。
        try:
            refine_report(traj=prod, store=st, tid="ab-frozen", vid="v1", rnd=2, item="frozen-ch", correct=0)
            raise AssertionError("新档案缺独立轨迹库必须 fail closed")
        except ValueError as e:
            assert "不得回退生产账本" in str(e)
        st.trial_new("ab-no-snapshot", "refine", "frozen-ch", 1, "", {"category": "misc", "flag": "flag{frozen}"})
        st.variant_add("ab-no-snapshot", "v1", "cand", "candidate", "gen", "D", {k: "x" for k in REFINE_FIELDS})
        _write_environment_manifest("ab-no-snapshot", "refine")
        try:
            refine_ablate_begin(traj=prod, store=st, tid="ab-no-snapshot", rnd=1, vid="v1")
            raise AssertionError("新档案缺知识快照必须 fail closed")
        except ValueError as e:
            assert "快照" in str(e)
        # 不触碰真实引擎文件：只把本 trial 清单指向一个已变化的夹具路径，
        # 验证运行前会拒绝代码面漂移，而不是沿用旧哈希继续出分。
        manifest_path = _manifest_path("ab-frozen")
        with open(manifest_path, "r", encoding="utf-8") as f:
            original_manifest = f.read()
        try:
            manifest = json.loads(original_manifest)
            manifest["engine_files"] = {"__selftest_drift__.py": "0" * 64}
            with open(manifest_path, "w", encoding="utf-8") as f:
                json.dump(manifest, f)
            try:
                _assert_environment_unchanged("ab-frozen")
                raise AssertionError("执行文件漂移必须被拒绝")
            except ValueError as e:
                assert "漂移" in str(e)
        finally:
            with open(manifest_path, "w", encoding="utf-8") as f:
                f.write(original_manifest)

    def t_paired_evidence_and_mutex():
        variants = [{"vid": "v0", "role": "incumbent"}, {"vid": "v1", "role": "candidate"}]
        runs = []
        for rnd in range(1, 6):
            runs.append({"vid": "v0", "round": rnd, "item": "x", "correct": True, "duration_ms": 100 + rnd, "cost_tokens": 10, "steps": 4})
            runs.append({"vid": "v1", "round": rnd, "item": "x", "correct": True, "duration_ms": 90 + rnd, "cost_tokens": 9, "steps": 3})
        ev = paired_evidence(variants, runs, "v0")["v1"]
        assert ev["paired_n"] == 5 and ev["evidence_level"] == "exploratory" and ev["duration_delta_ci95"] is not None
        _acquire_production_lock("ev-lock-a")
        try:
            try:
                _acquire_production_lock("ev-lock-b")
                raise AssertionError("并行生产 apply 必须被拒绝")
            except ValueError:
                pass
        finally:
            _release_production_lock("ev-lock-a")
        _acquire_production_lock("ev-lock-b")
        _release_production_lock("ev-lock-b")

    def t_modern_completion_gates():
        st = AblationStore(os.path.join(tmp, "modern-gates.sqlite"))
        st.trial_new("ab-modern", "refine", "x", 2, "", {})
        st.variant_add("ab-modern", "v0", "inc", "incumbent", "current", "", {})
        st.variant_add("ab-modern", "v1", "cand", "candidate", "gen", "D", {})
        _write_environment_manifest("ab-modern", "refine")
        for vid in ("v0", "v1"):
            st.run_record("ab-modern", vid, 1, "x", "ctf-quick", 100, 1, 1, 1)
        try:
            verdict_trial(st, "ab-modern")
            raise AssertionError("缺第二轮不得判优")
        except ValueError as e:
            assert "missing pairs" in str(e)
        for vid in ("v0", "v1"):
            st.run_record("ab-modern", vid, 2, "x", "ctf-quick", 100, 1, 1, 1)
        try:
            verdict_trial(st, "ab-modern")
            raise AssertionError("缺独立评价不得判优")
        except ValueError as e:
            assert "evaluation incomplete" in str(e)
        st.eval_record("ab-modern", "v1", "pass", 1, [], "O(1)")
        assert verdict_trial(st, "ab-modern")["rows"]

    def t_evolve_hold_failure_rollback():
        prod = os.path.join(tmp, "hold-target.py")
        cand = os.path.join(tmp, "hold-candidate.py")
        with open(prod, "w", encoding="utf-8") as f: f.write("# incumbent\n")
        with open(cand, "w", encoding="utf-8") as f: f.write("# candidate\n")
        key = "__selftest_hold_failure__"
        EVOLVE_TARGETS[key] = {"label": "hold", "files": [prod], "warm": False, "bench": "none"}
        st = AblationStore(os.path.join(tmp, "hold.sqlite"))
        st.trial_new("ev-hold", "evolve", key, 1, "", {"files": [], "freeze": []})
        st.variant_add("ev-hold", "v1", "cand", "candidate", "gen", "D", {"files": [{"rel": "hold-target.py", "staging": cand, "target": prod}]})
        os.makedirs(os.path.join(_stage_root("ev-hold"), "hold.json"))
        try:
            evolve_apply_hold(store=st, tid="ev-hold", vid="v1")
            raise AssertionError("hold.json 为目录时必须失败")
        except (OSError, ValueError):
            pass
        assert open(prod, encoding="utf-8").read() == "# incumbent\n", "hold 写失败未回滚"
        assert not os.path.isfile(_production_lock_path()), "失败后锁必须释放"
        st.trial_set_status("ev-hold", "aborted")
        try:
            evolve_apply_hold(store=st, tid="ev-hold", vid="v1")
            raise AssertionError("终态不得再次 apply")
        except ValueError as e:
            assert "终态" in str(e)
        EVOLVE_TARGETS.pop(key, None)

    def t_smoke_check_contract():
        # P0 physical gate: legacy incumbent rows have rel/bytes but no target;
        # candidates must carry target, and Python syntax failures must fail.
        key = "__selftest_smoke_contract__"
        had_key = key in EVOLVE_TARGETS
        old_target = EVOLVE_TARGETS.get(key)
        good = os.path.join(tmp, "smoke-good.py")
        bad = os.path.join(tmp, "smoke-bad.py")
        with open(good, "w", encoding="utf-8") as f:
            f.write("VALUE = 1\n")
        with open(bad, "w", encoding="utf-8") as f:
            f.write("def broken(:\n")
        trial = {"id": "ev-smoke-p0", "target": key}
        problems = []

        def _variant(role, path, with_target):
            item = {"rel": os.path.relpath(path, PLUGIN_ROOT), "bytes": 1}
            if with_target:
                item["target"] = path
            return {"vid": "v0" if role == "incumbent" else "v1",
                    "role": role, "payload": {"files": [item]}}

        try:
            EVOLVE_TARGETS[key] = {"label": "selftest", "files": [good, bad],
                                   "warm": False, "bench": "none"}
            try:
                rc, summary = _smoke_check(
                    trial, _variant("incumbent", good, False))
                if rc != 0:
                    problems.append("legacy incumbent: " + summary)
            except Exception as e:
                problems.append("legacy incumbent raised: %s" % e)
            try:
                rc, summary = _smoke_check(
                    trial, _variant("candidate", good, False))
                if rc != 1 or "target" not in summary:
                    problems.append("candidate without target: %r %s" %
                                    (rc, summary))
            except Exception as e:
                problems.append("candidate without target raised: %s" % e)
            try:
                rc, summary = _smoke_check(
                    trial, _variant("candidate", bad, True))
                if rc != 1 or "smoke-bad.py" not in summary:
                    problems.append("bad Python passed: %r %s" % (rc, summary))
            except Exception as e:
                problems.append("bad Python raised instead of FAIL: %s" % e)
        finally:
            if had_key:
                EVOLVE_TARGETS[key] = old_target
            else:
                EVOLVE_TARGETS.pop(key, None)
        assert not problems, "; ".join(problems)

    try:
        for name, fn in [
            ("store-crud+upsert幂等", t_store_cycle),
            ("verdict-否决门(错答案/评价fail)", t_verdict_gates),
            ("verdict-备选/删除分流", t_verdict_alternates),
            ("verdict-优势门限", t_verdict_no_margin),
            ("verdict-消融未齐拒绝", t_verdict_incomplete),
            ("refine-候选schema守门", t_refine_schema_guard),
            ("refine-生产CLI默认store绑定", t_refine_default_store_binding),
            ("refine-安全材料补取与零flag", t_refine_material_safe),
            ("status-输出脱敏且保留内部正解", t_trial_status_redacts_flag),
            ("kb-影子隔离零污染", t_kb_isolation),
            ("report-物理复核(flag/token/steps/耗时)", t_report_physical_check),
            ("evolve-目标注册表完整性", t_evolve_targets_guard),
            ("evolve-apply/rollback/中断自愈", t_evolve_apply_rollback),
            ("备选库追加", t_alternates_append),
            ("复杂度评分单调", t_complexity_scores),
            ("evolve-smoke物理门(legacy/target/语法)", t_smoke_check_contract),
            ("环境-冻结知识+独立轨迹+失败flag判负", t_frozen_snapshot_and_isolated_report),
            ("证据-配对bootstrap+生产互斥", t_paired_evidence_and_mutex),
            ("新档案-缺轮/缺评价硬门", t_modern_completion_gates),
            ("evolve-hold失败回滚+终态拒绝", t_evolve_hold_failure_rollback),
        ]:
            check(name, fn)
    finally:
        MEMORY_DIR = saved
    passed = sum(1 for k, _ in msgs if k == "ok")
    failed = len(msgs) - passed
    for k, m in msgs:
        log("  [%s] %s" % ("SELFTEST-OK" if k == "ok" else "SELFTEST-BAD", m))
    log("[ablation selftest] %d passed, %d failed" % (passed, failed))
    return passed, failed, msgs
