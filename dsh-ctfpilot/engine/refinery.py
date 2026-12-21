# -*- coding: utf-8 -*-
"""题库精炼交付数据面：全库题目目录与产物档案。

目录查询直接基于 metrics.LATEST_CTE，在 SQLite 内筛选/分页，不再复用
 dashboard 的最近 200 题投影。drill 档案保存未解题补解后的解题记录、知识
摘要和 writeup 指针；redrill 档案只是既有 campaign 的历史投影，不改变其
k-fold、闭卷、判分或报告逻辑。
"""
import json
import os
import re
import sqlite3
import time
import uuid

import metrics as M

ENGINE_ROOT = os.path.dirname(os.path.abspath(__file__))
TERMINAL_DRILL = ("solved", "failed", "missing", "skipped")


def _db_path(cfg):
    configured = str((cfg or {}).get("memory", {}).get(
        "db_path", "memory/trajectories.sqlite"))
    if os.path.isabs(configured):
        return configured
    return os.path.normpath(os.path.join(ENGINE_ROOT, configured))


def _memory_dir(cfg=None):
    db_env = os.environ.get("CTFPILOT_DB")
    if db_env:
        return os.path.dirname(os.path.abspath(db_env))
    return os.path.dirname(_db_path(cfg or {}))


def _like(text):
    escaped = str(text or "").replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return "%" + escaped + "%"


def catalog(cfg, query="", category="", status="all", mode="", kind="solve",
            names=None, require_flag=False, sort="recent", limit=50, offset=0,
            names_only=False):
    """全库服务端检索。返回页数据 + 未分页 total；names_only 用于选择全部筛选结果。"""
    db = os.environ.get("CTFPILOT_DB") or _db_path(cfg)
    if not os.path.isfile(db):
        raise ValueError("题库数据库不存在：%s" % db)
    conn = sqlite3.connect(db)
    conn.row_factory = sqlite3.Row
    try:
        base = M.LATEST_CTE + """
            , source AS (
                SELECT ld.id, ld.name, ld.category, ld.solved, ld.flag,
                       ld.mode, ld.summary, ld.created_at, ld.ts_str,
                       k.kind, c.dir_path
                FROM ledger ld JOIN rowkind k ON k.name=ld.name
                JOIN challenges c ON c.id=ld.id
            )
        """
        conds, args = [], []
        if kind and kind != "all":
            conds.append("kind=?")
            args.append(kind)
        if status == "solved":
            conds.append("solved=1")
        elif status == "unsolved":
            conds.append("solved=0")
        elif status != "all":
            raise ValueError("status 必须是 all|solved|unsolved")
        if category:
            conds.append("category=?")
            args.append(category)
        if mode:
            conds.append("COALESCE(mode,'')=?")
            args.append(mode)
        if query:
            conds.append("(name LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\' "
                         "OR COALESCE(mode,'') LIKE ? ESCAPE '\\' "
                         "OR COALESCE(summary,'') LIKE ? ESCAPE '\\')")
            args.extend([_like(query)] * 4)
        clean_names = [str(x or "").strip() for x in (names or []) if str(x or "").strip()]
        if clean_names:
            conds.append("name IN (%s)" % ",".join("?" for _ in clean_names))
            args.extend(clean_names)
        if require_flag:
            conds.append("COALESCE(flag,'')<>''")
        where = (" WHERE " + " AND ".join(conds)) if conds else ""
        total = int(conn.execute(base + "SELECT COUNT(*) FROM source" + where,
                                 tuple(args)).fetchone()[0] or 0)
        cat_rows = conn.execute(M.LATEST_CTE + """
            SELECT ld.category, COUNT(*) AS n
            FROM ledger ld JOIN rowkind k ON k.name=ld.name
            WHERE k.kind='solve' GROUP BY ld.category ORDER BY ld.category
        """).fetchall()
        mode_rows = conn.execute(M.LATEST_CTE + """
            SELECT COALESCE(ld.mode,'') AS mode, COUNT(*) AS n
            FROM ledger ld JOIN rowkind k ON k.name=ld.name
            WHERE k.kind='solve' GROUP BY COALESCE(ld.mode,'') ORDER BY mode
        """).fetchall()
        library_total = int(conn.execute(M.LATEST_CTE + """
            SELECT COUNT(*) FROM ledger ld JOIN rowkind k ON k.name=ld.name
            WHERE k.kind='solve'
        """).fetchone()[0] or 0)
        if names_only:
            rows = conn.execute(base + "SELECT name FROM source" + where +
                                " ORDER BY name COLLATE NOCASE", tuple(args)).fetchall()
            return {"total": total, "library_total": library_total,
                    "names": [r[0] for r in rows], "offset": 0, "limit": 0,
                    "categories": [{"id": r[0] or "misc", "count": r[1]} for r in cat_rows]}
        order = {"recent": "id DESC", "name": "name COLLATE NOCASE ASC",
                 "category": "category COLLATE NOCASE ASC, name COLLATE NOCASE ASC"}.get(sort)
        if not order:
            raise ValueError("sort 必须是 recent|name|category")
        limit = int(limit if limit is not None else 50)
        offset = max(0, int(offset or 0))
        if limit < 0:
            raise ValueError("limit 不能小于 0")
        page_sql = ""
        page_args = list(args)
        if limit:
            page_sql = " LIMIT ? OFFSET ?"
            page_args.extend([min(limit, 200), offset])
        rows = conn.execute(base + """
            SELECT id, name, category, solved, mode, summary, created_at,
                   ts_str, kind, dir_path, (COALESCE(flag,'')<>'') AS has_flag
            FROM source
        """ + where + " ORDER BY " + order + page_sql, tuple(page_args)).fetchall()
        items = [{"id": r["id"], "name": r["name"], "cat": r["category"] or "misc",
                  "mode": r["mode"] or "", "solved": bool(r["solved"]),
                  "time": r["ts_str"] or "", "created_at": r["created_at"] or 0,
                  "kind": r["kind"], "dir_path": r["dir_path"] or "",
                  "has_flag": bool(r["has_flag"])}
                 for r in rows]
        return {"total": total, "library_total": library_total,
                "offset": offset, "limit": min(limit, 200) if limit else 0,
                "items": items,
                "categories": [{"id": r[0] or "misc", "count": r[1]} for r in cat_rows],
                "modes": [{"id": r[0] or "unknown", "count": r[1]} for r in mode_rows]}
    finally:
        conn.close()


def _drill_root(cfg=None):
    return os.path.join(_memory_dir(cfg), "drill-archives")


def _drill_path(aid, cfg=None):
    aid = str(aid or "").strip()
    if not re.match(r"^dr-[A-Za-z0-9-]+$", aid):
        raise ValueError("非法成果档案 ID")
    return os.path.join(_drill_root(cfg), aid + ".json")


def _write_json(path, blob):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".%s.tmp" % os.getpid()
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(blob, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def _read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _drill_counts(a):
    items = a.get("items") or []
    return {"total": len(items),
            "reported": sum(1 for x in items if x.get("status") in TERMINAL_DRILL),
            "solved": sum(1 for x in items if x.get("status") == "solved"),
            "failed": sum(1 for x in items if x.get("status") == "failed"),
            "knowledge": sum(len(x.get("knowledge") or []) for x in items)}


def drill_summary(a):
    counts = _drill_counts(a)
    return {"id": a.get("id"), "kind": "drill", "product": "未解题成果档案",
            "status": a.get("status"), "created": a.get("created"),
            "updated": a.get("updated"), "target": "%d 道未解题" % counts["total"],
            "filters": a.get("filters") or {}, **counts}


def drill_plan(items, filters=None, cfg=None):
    if not isinstance(items, list) or not items:
        raise ValueError("成果档案至少需要一道目标题")
    now = time.time()
    aid = "dr-%s-%s" % (time.strftime("%Y%m%d-%H%M%S", time.localtime(now)),
                        uuid.uuid4().hex[:6])
    clean = []
    seen = set()
    for raw in items:
        if not isinstance(raw, dict):
            raise ValueError("目标题必须是对象")
        name = str(raw.get("name") or "").strip()
        if not name or name in seen:
            continue
        seen.add(name)
        clean.append({"name": name, "category": str(raw.get("cat") or raw.get("category") or "misc"),
                      "mode": str(raw.get("mode") or ""), "dir_path": str(raw.get("dir_path") or ""),
                      "previous_time": str(raw.get("time") or ""), "status": "pending",
                      "solution_records": [], "knowledge": [], "updated": now})
    if not clean:
        raise ValueError("目标题名为空")
    a = {"schema": 1, "id": aid, "kind": "drill", "status": "ready",
         "created": now, "updated": now, "filters": filters or {}, "items": clean,
         "events": [], "notes": ""}
    _write_json(_drill_path(aid, cfg), a)
    return {"archive": aid, **drill_summary(a)}


def drill_get(aid, cfg=None):
    a = _read_json(_drill_path(aid, cfg))
    if not a:
        raise ValueError("成果档案不存在或不可读：%s" % aid)
    return a


def _learning_status_ready(name, writeup, cfg):
    """Reuse the Host engine's four-proof helper without a second CLI process."""
    import importlib
    import sys
    main = sys.modules.get("__main__")
    fn = getattr(main, "learning_status_data", None)
    if not callable(fn):
        fn = importlib.import_module("ctfpilot").learning_status_data
    return fn(name, writeup, cfg)


def _validate_drill_solved(name, writeup, cfg=None):
    """solved 产物门：真实解题账 + 非空结构化 Markdown + 同路径 learn 记录。

    返回本题正解仅供摘要做精确脱敏；档案自身不保存 flag。
    """
    path = os.path.abspath(str(writeup or ""))
    if os.path.splitext(path)[1].lower() not in (".md", ".markdown"):
        raise ValueError("writeup 必须是 .md/.markdown 文件")
    if not os.path.isfile(path) or os.path.islink(path) or os.path.getsize(path) < 80:
        raise ValueError("writeup 必须是真实、非链接且内容足够的 Markdown 文件")
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        text = f.read(1024 * 1024)
    if name not in text:
        raise ValueError("writeup 未包含目标题名，无法建立题目与产物的对应关系")
    groups = (("解法", "方法", "步骤", "技术链", "solution", "method"),
              ("证据", "命令", "输出", "验证", "evidence", "command", "output"),
              ("迁移", "复用", "信号", "transfer", "reuse", "signal"))
    if any(not any(word.lower() in text.lower() for word in group) for group in groups):
        raise ValueError("writeup 缺少解法/证据/可迁移知识中的至少一类内容")
    db = os.environ.get("CTFPILOT_DB") or _db_path(cfg or {})
    if not os.path.isfile(db):
        raise ValueError("无法核对解题账：题库数据库不存在")
    conn = sqlite3.connect(db)
    try:
        row = conn.execute(
            "SELECT solved, flag FROM challenges WHERE name=? AND COALESCE(mode,'')<>'learn' "
            "ORDER BY id DESC LIMIT 1", (name,)).fetchone()
        if not row or int(row[0] or 0) != 1 or not str(row[1] or "").strip():
            raise ValueError("该题没有引擎/人审确认的真实解题记录，拒绝 solved 归档")
        learn_rows = conn.execute(
            "SELECT dir_path FROM challenges WHERE name=? AND COALESCE(mode,'')='learn'",
            ("writeup:" + name,)).fetchall()
    finally:
        conn.close()
    target = os.path.normcase(os.path.normpath(path))
    if not any(os.path.normcase(os.path.normpath(os.path.abspath(r[0] or ""))) == target for r in learn_rows):
        raise ValueError("该 writeup 没有对应的 learn-writeup 成功记录；请先真实入库")
    learning = _learning_status_ready(name, path, cfg)
    if learning.get("next_action") != "ready":
        raise ValueError("知识产物尚未形成完整闭环（%s）；请先完成可见经验与 cases 索引" %
                         learning.get("next_action", "unknown"))
    return path, str(row[1] or "")


def drill_report(aid, name, status, summary="", writeup="", cfg=None):
    if status not in TERMINAL_DRILL:
        raise ValueError("report status 必须是 solved|failed|missing|skipped")
    a = drill_get(aid, cfg)
    if a.get("status") in ("done", "aborted"):
        raise ValueError("成果档案已终态，拒绝继续上报")
    item = next((x for x in a["items"] if x["name"] == name), None)
    if not item:
        raise ValueError("该题不在成果档案目标集中：%s" % name)
    summary = str(summary or "").strip()[:4000]
    writeup = str(writeup or "").strip()
    if status == "solved":
        if not summary:
            raise ValueError("已解题归档必须填写知识与解题摘要")
        writeup, secret = _validate_drill_solved(name, writeup, cfg)
        if secret:
            summary = summary.replace(secret, "[REDACTED-FLAG]")
    elif writeup:
        raise ValueError("failed/missing/skipped 不得附带知识产物，以免伪造成果")
    now = time.time()
    record = {"ts": now, "status": status, "summary": summary}
    item["solution_records"].append(record)
    item["status"] = status
    item["updated"] = now
    if writeup:
        item["knowledge"].append({"ts": now, "summary": summary, "writeup": writeup})
    a["status"] = "running"
    a["updated"] = now
    a["events"].append({"ts": now, "name": name, "status": status,
                        "artifact": bool(writeup)})
    _write_json(_drill_path(aid, cfg), a)
    return {"archive": aid, "name": name, "reported": True, **drill_summary(a)}


def drill_finish(aid, note="", abort=False, cfg=None):
    a = drill_get(aid, cfg)
    now = time.time()
    if abort:
        a["status"] = "aborted"
    else:
        pending = [x["name"] for x in a["items"] if x.get("status") not in TERMINAL_DRILL]
        a["status"] = "incomplete" if pending else "done"
        a["pending"] = pending
    a["notes"] = str(note or "")[:6000]
    a["updated"] = now
    _write_json(_drill_path(aid, cfg), a)
    return {"archive": aid, **drill_summary(a), "pending": a.get("pending", []),
            "notes": a["notes"]}


def drill_list(limit=50, cfg=None):
    root = _drill_root(cfg)
    rows = []
    if os.path.isdir(root):
        for fn in os.listdir(root):
            if not fn.endswith(".json"):
                continue
            a = _read_json(os.path.join(root, fn))
            if a and a.get("id"):
                rows.append(drill_summary(a))
    rows.sort(key=lambda x: x.get("updated") or 0, reverse=True)
    limit = int(limit or 0)
    return {"kind": "drill", "archives": rows[:limit] if limit > 0 else rows,
            "total": len(rows)}


def archive_redrill_state(state, memory_dir):
    """redrill.save_state 调用；完整私有状态留档，公开投影由下方函数脱敏。"""
    cid = str((state or {}).get("campaign_id") or "")
    if not re.match(r"^c[A-Za-z0-9-]+$", cid):
        return
    root = os.path.join(memory_dir, "redrill-archives")
    os.makedirs(root, exist_ok=True)
    _write_json(os.path.join(root, cid + ".json"), state)


def _redrill_public(st, report_path=""):
    slots = []
    for f in st.get("folds") or []:
        for g in f.get("groups") or []:
            slots.append({"fold": f.get("index"), "slot": g.get("slot"),
                          "category": g.get("category"), "state": g.get("state"),
                          "via": g.get("via")})
    return {"id": st.get("campaign_id"), "campaign": st.get("campaign_id"),
            "kind": "redrill", "product": "知识效用报告",
            "created": st.get("created"), "updated": st.get("updated") or st.get("created"),
            "status": st.get("status"), "seed": st.get("seed"),
            "fold": (st.get("active_fold") + 1) if st.get("active_fold") is not None else 0,
            "folds": st.get("fold_count"), "slots": slots,
            "history": st.get("history") or [], "missing_count": len(st.get("missing") or []),
            "report_path": report_path}


def list_redrill_archives(memory_dir, state_path, limit=50):
    found = {}
    root = os.path.join(memory_dir, "redrill-archives")
    if os.path.isdir(root):
        for fn in os.listdir(root):
            if fn.endswith(".json"):
                st = _read_json(os.path.join(root, fn))
                if st and st.get("campaign_id"):
                    cid = st["campaign_id"]
                    rp = os.path.join(memory_dir, "redrill-report-%s.html" % cid)
                    found[cid] = _redrill_public(st, rp if os.path.isfile(rp) else "")
    cur = _read_json(state_path)
    if cur and cur.get("campaign_id") and cur["campaign_id"] not in found:
        cid = cur["campaign_id"]
        rp = os.path.join(memory_dir, "redrill-report-%s.html" % cid)
        found[cid] = _redrill_public(cur, rp if os.path.isfile(rp) else "")
    # 旧版本只有 HTML 报告时也至少能被看见；不伪造 slot 明细。
    for fn in os.listdir(memory_dir) if os.path.isdir(memory_dir) else []:
        m = re.match(r"^redrill-report-(c[A-Za-z0-9-]+)\.html$", fn)
        if m and m.group(1) not in found:
            p = os.path.join(memory_dir, fn)
            found[m.group(1)] = {"id": m.group(1), "campaign": m.group(1),
                                 "kind": "redrill", "product": "知识效用报告",
                                 "status": "done", "created": os.path.getmtime(p),
                                 "updated": os.path.getmtime(p), "fold": 0, "folds": 0,
                                 "slots": [], "history": [], "legacy": True,
                                 "report_path": p}
    rows = list(found.values())
    for a in rows:
        a["target"] = "%d 个盲测 slot" % len(a.get("slots") or [])
        a["pass"] = sum(1 for s in a.get("slots") or [] if s.get("via") in ("fast", "manual"))
    rows.sort(key=lambda x: x.get("updated") or x.get("created") or 0, reverse=True)
    limit = int(limit or 0)
    return {"kind": "redrill", "archives": rows[:limit] if limit > 0 else rows,
            "total": len(rows)}


def get_redrill_archive(memory_dir, state_path, campaign):
    blob = list_redrill_archives(memory_dir, state_path, limit=0)
    hit = next((x for x in blob["archives"] if x.get("id") == campaign), None)
    if not hit:
        raise ValueError("知识效用档案不存在：%s" % campaign)
    return hit


def selftest(root=None):
    """零生产写入：>200 题全库检索、跨页全选、成果产物门与档案脱敏。"""
    import tempfile
    from memory.trajstore import TrajStore
    tmp = os.path.abspath(root or tempfile.mkdtemp(prefix="refinery-selftest-"))
    os.makedirs(tmp, exist_ok=True)
    db = os.path.join(tmp, "trajectories.sqlite")
    old_db = os.environ.get("CTFPILOT_DB")
    os.environ["CTFPILOT_DB"] = db
    results = []

    def check(name, fn):
        try:
            fn()
            results.append((True, name))
        except Exception as e:
            results.append((False, "%s: %s" % (name, e)))

    store = TrajStore(db)
    for i in range(230):
        name = "catalog-%03d" % i
        cid = store.new_challenge(name, "crypto" if i % 2 == 0 else "web",
                                  os.path.join(tmp, name), "auto", "fixture-%03d" % i)
        if i % 3 == 0:
            store.finish_challenge(cid, 1, "flag{secret-%03d}" % i)

    def t_catalog():
        cfg = {"memory": {"db_path": db}}
        first = catalog(cfg, query="catalog-000", status="all", limit=50)
        assert first["total"] == 1 and first["items"][0]["name"] == "catalog-000", \
            "最近 200 条之外的最早题目必须可搜"
        assert "flag" not in first["items"][0] and "secret-000" not in json.dumps(first)
        page1 = catalog(cfg, status="all", limit=200, offset=0)
        page2 = catalog(cfg, status="all", limit=200, offset=200)
        assert len(page1["items"]) == 200 and len(page2["items"]) == 30
        assert page1["library_total"] == 230 and page1["total"] == 230
        solved = catalog(cfg, status="solved", require_flag=True, limit=0)
        unsolved = catalog(cfg, status="unsolved", limit=0)
        assert solved["total"] + unsolved["total"] == 230
        crypto = catalog(cfg, category="crypto", names_only=True)
        assert len(crypto["names"]) == 115
        exact = catalog(cfg, names=["catalog-229", "catalog-001"], limit=0)
        assert exact["total"] == 2
        wild = catalog(cfg, query="catalog_%", names_only=True)
        assert wild["total"] == 0, "LIKE 通配符必须按字面搜索，不得误全选"

    def t_drill_archive():
        source_dir = os.path.join(tmp, "writeups")
        cases_path = os.path.join(tmp, "knowledge", "cases.jsonl")
        cfg = {"memory": {"db_path": db},
               "knowledge": {"source_dir": source_dir, "cases_path": cases_path}}
        os.makedirs(source_dir, exist_ok=True)
        os.makedirs(os.path.dirname(cases_path), exist_ok=True)
        wp = os.path.join(source_dir, "solution.md")
        with open(wp, "w", encoding="utf-8") as f:
            f.write("# a\n\n## 解法与方法\n真实命令与输出构成验证证据。\n\n## 可迁移信号\n记录可复用信号、限制与后续复核。\n")
        solved_id = store.new_challenge("a", "misc", "", "auto", "real local solve")
        store.finish_challenge(solved_id, 1, "flag{drill-a}")
        learn_id = store.new_challenge("writeup:a", "misc", os.path.abspath(wp), "learn", "learned artifact")
        store.add_lesson(learn_id, "misc", "drill-fixture", "recall from writeup 'a'",
                         "verified method and evidence")
        with open(cases_path, "w", encoding="utf-8") as f:
            f.write(json.dumps({"source": "solution.md", "name": "a"}) + "\n")
        store.conn.commit()
        made = drill_plan([{"name": "a", "cat": "misc"}, {"name": "b", "cat": "web"}], cfg=cfg)
        aid = made["archive"]
        for bad in ("", wp + ".missing"):
            try:
                drill_report(aid, "a", "solved", summary="missing artifact", writeup=bad, cfg=cfg)
                raise AssertionError("solved 无真实 writeup 必须拒绝")
            except ValueError:
                pass
        empty = os.path.join(tmp, "empty.md")
        with open(empty, "w", encoding="utf-8") as f:
            f.write("# a\n")
        try:
            drill_report(aid, "a", "solved", summary="empty artifact", writeup=empty, cfg=cfg)
            raise AssertionError("空/无结构 writeup 不得算知识产物")
        except ValueError:
            pass
        drill_report(aid, "a", "solved", summary="方法与证据；flag{drill-a}", writeup=wp, cfg=cfg)
        drill_report(aid, "b", "failed", summary="bounded attempts and blocker", cfg=cfg)
        done = drill_finish(aid, note="complete", cfg=cfg)
        assert done["status"] == "done" and done["solved"] == 1 and done["knowledge"] == 1
        detail = drill_get(aid, cfg)
        assert len(detail["items"][0]["solution_records"]) == 1
        assert detail["items"][0]["knowledge"][0]["writeup"] == wp
        assert "flag{drill-a}" not in json.dumps(detail, ensure_ascii=False)
        assert drill_list(limit=0, cfg=cfg)["total"] == 1

    def t_redrill_archive_redaction():
        st = {"campaign_id": "c20990101-010101", "created": time.time(),
              "status": "done", "active_fold": 0, "fold_count": 1,
              "folds": [{"index": 1, "groups": [{"slot": "S01", "names": ["secret-name"],
                         "flag": "flag{never-public}", "category": "misc",
                         "state": "recorded", "via": "manual"}]}], "history": []}
        archive_redrill_state(st, tmp)
        state_path = os.path.join(tmp, "redrill-state.json")
        blob = list_redrill_archives(tmp, state_path, limit=0)
        public = json.dumps(blob, ensure_ascii=False)
        assert "never-public" not in public and "secret-name" not in public
        hit = get_redrill_archive(tmp, state_path, "c20990101-010101")
        assert hit["pass"] == 1 and hit["slots"][0]["slot"] == "S01"

    try:
        check("catalog->200全库搜索/筛选/分页/全选且零flag", t_catalog)
        check("drill-解题记录+知识产物门+持久档案", t_drill_archive)
        check("redrill-历史投影不含题名/flag", t_redrill_archive_redaction)
    finally:
        if old_db is None:
            os.environ.pop("CTFPILOT_DB", None)
        else:
            os.environ["CTFPILOT_DB"] = old_db
    for ok, msg in results:
        print("  [%s] %s" % ("SELFTEST-OK" if ok else "SELFTEST-BAD", msg), flush=True)
    passed = sum(1 for ok, _ in results if ok)
    failed = len(results) - passed
    print("[refinery selftest] %d passed, %d failed" % (passed, failed), flush=True)
    return passed, failed, results
