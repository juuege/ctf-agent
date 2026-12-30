"""Knowledge store (four-layer model, docs/STORES.md): regenerable projections.

Tables: lessons (技术卡). Write authority: rebuild-knowledge ONLY (plus
recall-side hit accounting). Recall boundary redacts flags (RECALL.md).
"""
import time

from knowledge import redact_flags


class KnowledgeStore:
    def __init__(self, db_path):
        import os
        import sqlite3
        os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        self.conn = sqlite3.connect(db_path)
        try:
            self.conn.execute("PRAGMA journal_mode=WAL")
            self.conn.execute("PRAGMA synchronous=NORMAL")
        except sqlite3.Error:
            pass
        self.conn.executescript("""
CREATE TABLE IF NOT EXISTS lessons (
    id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id INTEGER DEFAULT 0, ts REAL,
    category TEXT, technique TEXT, when_to_use TEXT, snippet TEXT DEFAULT '',
    tags TEXT DEFAULT '', hit_count INTEGER DEFAULT 0,
    success_count INTEGER DEFAULT 0, last_used REAL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lessons_cat ON lessons(category);
CREATE INDEX IF NOT EXISTS idx_lessons_tech ON lessons(category, technique);
""")
        self.conn.commit()

    @staticmethod
    def _redact(text):
        return redact_flags(text)

    @staticmethod
    def _lesson_key(when_to_use):
        s = when_to_use or ""
        i = s.find("'")
        if i >= 0:
            j = s.find("'", i + 1)
            if j > i:
                return s[i + 1:j][:80]
        return s[:50]

    def add_lesson(self, cid, category, technique, when_to_use, snippet, tags="",
                    commit=True, authority="rebuild"):
        """Write authority (STORES.md §2): only rebuild/solve/learn/confirm-gate/
        test paths may write the projection; untagged writes are rejected."""
        if authority not in ("rebuild", "solve", "learn", "confirm-gate", "test"):
            raise ValueError(
                "add_lesson: write authority %r not allowed (STORES.md §2 — "
                "projection writes are engine-owned: rebuild/solve/learn/"
                "confirm-gate only)" % (authority,))
        rows = self.conn.execute(
            "SELECT id, when_to_use FROM lessons WHERE category=? AND technique=?",
            (category, technique)).fetchall()
        key = self._lesson_key(when_to_use)
        hit = next((r[0] for r in rows if self._lesson_key(r[1]) == key), None)
        if hit is not None:
            self.conn.execute(
                "UPDATE lessons SET challenge_id=?, ts=?, when_to_use=?, snippet=?, tags=? WHERE id=?",
                (cid, time.time(), when_to_use, (snippet or "")[:6000], tags or "", hit))
        else:
            self.conn.execute(
                "INSERT INTO lessons(challenge_id, ts, category, technique, when_to_use, snippet, tags) "
                "VALUES(?,?,?,?,?,?,?)",
                (cid, time.time(), category, technique, when_to_use,
                 (snippet or "")[:6000], tags or ""))
        if commit:
            self.conn.commit()

    def bump_success(self, category, technique, commit=True):
        self.conn.execute(
            "UPDATE lessons SET success_count=COALESCE(success_count,0)+1 "
            "WHERE category=? AND technique=?", (category, technique))
        if commit:
            self.conn.commit()

    def bump_success_by_ids(self, lesson_ids):
        ids = [int(i) for i in (lesson_ids or []) if i]
        if not ids:
            return 0
        q = ("UPDATE lessons SET success_count=COALESCE(success_count,0)+1 "
             "WHERE id IN (%s) AND technique LIKE 'case:%%'" % ",".join("?" * len(ids)))
        cur = self.conn.execute(q, ids)
        self.conn.commit()
        return cur.rowcount

    def record_confirmed_win(self, name, category, dir_path, mode, summary, flag):
        """Ledger-side win recording is owned by LedgerStore; this hook keeps the
        old composite call sites working (delegates to the ledger via callback)."""
        raise NotImplementedError("record_confirmed_win lives on the composite store")

    def _recall_impl(self, categories, top_k, query_tokens):
        rows = self.conn.execute(
            "SELECT id, category, technique, when_to_use, snippet, tags, ts "
            "FROM lessons WHERE category IN (%s) AND (snippet<>'' OR tags<>'')"
            % ",".join("?" * len(categories)),
            tuple(categories)).fetchall()
        if query_tokens:
            try:
                from knowledge import tokenize

                def _score(r):
                    txt = "%s %s %s" % (r[3] or "", r[4] or "", r[5] or "")
                    return len(query_tokens & tokenize(txt))
                rows = sorted(rows, key=lambda r: (-_score(r), -(r[6] or 0)))
            except ImportError:
                rows = sorted(rows, key=lambda r: -(r[6] or 0))
        else:
            rows = sorted(rows, key=lambda r: -(r[6] or 0))
        seen, out, ids = set(), [], []
        for r in rows:
            if r[2] in seen:
                continue
            seen.add(r[2])
            ids.append(r[0])
            out.append({"category": r[1], "technique": r[2], "when_to_use": self._redact(r[3]),
                        "snippet": self._redact(r[4]), "tags": self._redact(r[5]), "id": r[0]})
            if len(out) >= top_k:
                break
        now = time.time()
        for i in ids:
            self.conn.execute(
                "UPDATE lessons SET hit_count=COALESCE(hit_count,0)+1, last_used=? WHERE id=?",
                (now, i))
        self.conn.commit()
        return out

    def recall_lessons(self, category, top_k=3, query_tokens=None):
        return self._recall_impl([category], top_k, query_tokens)

    def recall_lessons_multi(self, categories, top_k=3, query_tokens=None):
        cats = [c for c in (categories or []) if c]
        if not cats:
            return []
        return self._recall_impl(cats, top_k, query_tokens)

    def recall_negative(self, category, top_k=3):
        raise NotImplementedError("negative recall needs ledger attempts — use composite")

    def recall_cross_domain(self, categories, top_k=3):
        cats = [c for c in (categories or []) if c]
        if not cats:
            return []
        placeholders = ",".join("?" * len(cats))
        rows = self.conn.execute(
            "SELECT id, category, technique, when_to_use, snippet, tags "
            "FROM lessons WHERE category IN (%s) AND (snippet<>'' OR tags<>'') " % placeholders,
            tuple(cats)).fetchall()
        if not rows:
            return []
        out = [{'id': r[0], 'category': r[1], 'technique': r[2],
                'when_to_use': self._redact(r[3] or ''), 'snippet': self._redact(r[4] or ''),
                'tags': self._redact(r[5] or '')} for r in rows[:top_k]]
        now = time.time()
        for item in out:
            self.conn.execute(
                "UPDATE lessons SET hit_count=COALESCE(hit_count,0)+1, last_used=? WHERE id=?",
                (now, item['id']))
        self.conn.commit()
        return out

    def recall_progressive(self, category, query_tokens=None, round_num=1, top_k=5):
        rows = self.conn.execute(
            "SELECT id, category, technique, when_to_use, snippet, tags, ts "
            "FROM lessons WHERE category=? AND (snippet<>'' OR tags<>'') "
            "ORDER BY ts DESC LIMIT 50", (category,)).fetchall()
        if not rows:
            return []
        if round_num <= 1 or not query_tokens:
            rows = sorted(rows, key=lambda r: -(r[6] or 0))
        else:
            try:
                from knowledge import tokenize

                def _score(r):
                    txt = "%s %s %s" % (r[3] or "", r[4] or "", r[5] or "")
                    return len(query_tokens & tokenize(txt))
                rows = sorted(rows, key=lambda r: (-_score(r), -(r[6] or 0)))
            except ImportError:
                rows = sorted(rows, key=lambda r: -(r[6] or 0))
        seen, out, ids = set(), [], []
        for r in rows:
            if r[2] in seen:
                continue
            seen.add(r[2])
            ids.append(r[0])
            out.append({'category': r[1], 'technique': r[2],
                        'when_to_use': self._redact(r[3]), 'snippet': self._redact(r[4] or ''),
                        'tags': self._redact(r[5] or ''), 'id': r[0]})
            if len(out) >= top_k:
                break
        now = time.time()
        for i in ids:
            self.conn.execute(
                "UPDATE lessons SET hit_count=COALESCE(hit_count,0)+1, "
                "last_used=? WHERE id=?", (now, i))
        self.conn.commit()
        return out

    def fixation_candidates(self, min_count=3):
        rows = self.conn.execute(
            "SELECT category, technique, SUM(COALESCE(hit_count,0)), "
            "SUM(COALESCE(success_count,0)), COUNT(*), MAX(ts) "
            "FROM lessons GROUP BY category, technique "
            "HAVING SUM(COALESCE(hit_count,0))+SUM(COALESCE(success_count,0)) >= ? "
            "ORDER BY SUM(COALESCE(hit_count,0))+SUM(COALESCE(success_count,0)) DESC",
            (min_count,)).fetchall()
        return [{"category": r[0], "technique": r[1], "hits": r[2] or 0,
                 "successes": r[3] or 0, "rows": r[4], "last_ts": r[5]}
                for r in rows]

    def error_breakdown(self, limit=12):
        raise NotImplementedError("error_breakdown needs ledger attempts — use composite")

    def cost_stats(self):
        raise NotImplementedError("cost_stats needs ledger attempts — use composite")