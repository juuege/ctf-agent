"""Composite store facade (four-layer model, docs/STORES.md).

TrajStore keeps the historical call surface (selftests / old call sites) while
storage is split: LedgerStore (memory/ledger.db: challenges/attempts/answers/
ctf2_sessions) + KnowledgeStore (memory/knowledge.db: lessons). Lessons-side
methods delegate to the knowledge store; ledger-side to the ledger store.
"""
import json
import os
import time

from memory.ledger import LedgerStore
from memory.knowledge_store import KnowledgeStore


class TrajStore:
    def __init__(self, db_path, knowledge_path=None, trial_tag=None):
        ledger_path = db_path
        if knowledge_path is None:
            knowledge_path = os.path.join(os.path.dirname(os.path.abspath(db_path)),
                                         "knowledge.db")
        self.ledger = LedgerStore(ledger_path, trial_tag=trial_tag)
        self.knowledge = KnowledgeStore(knowledge_path)
        self.conn = self.ledger.conn      # legacy alias: ledger connection
        self.kconn = self.knowledge.conn
        self.trial_tag = self.ledger.trial_tag

    # ---------- ledger-side delegation ----------
    def new_challenge(self, *a, **kw):
        return self.ledger.new_challenge(*a, **kw)

    def finish_challenge(self, cid, solved, flag=None, commit=True):
        return self.ledger.finish_challenge(cid, solved, flag, commit=commit)

    def prior_attempt(self, name):
        return self.ledger.prior_attempt(name)

    def answer(self, cid):
        return self.ledger.answer(cid)

    def all_answers(self):
        return self.ledger.all_answers()

    def find_replay_prior(self, name, dir_path, flag, exclude_cid):
        return self.ledger.find_replay_prior(name, dir_path, flag, exclude_cid)

    def log_attempt(self, *a, **kw):
        return self.ledger.log_attempt(*a, **kw)

    def retract_attempts_by_flag(self, cid, flag):
        return self.ledger.retract_attempts_by_flag(cid, flag)

    def add_checkpoints(self, cid, source, descriptions):
        return self.ledger.add_checkpoints(cid, source, descriptions)

    def get_checkpoints(self, cid):
        return self.ledger.get_checkpoints(cid)

    def create_ctf2_session(self, *a, **kw):
        return self.ledger.create_ctf2_session(*a, **kw)

    def get_ctf2_session(self, token):
        return self.ledger.get_ctf2_session(token)

    def update_ctf2_session_env(self, *a, **kw):
        return self.ledger.update_ctf2_session_env(*a, **kw)

    # ---------- knowledge-side delegation ----------
    def add_lesson(self, *a, **kw):
        return self.knowledge.add_lesson(*a, **kw)

    def bump_success(self, *a, **kw):
        return self.knowledge.bump_success(*a, **kw)

    def bump_success_by_ids(self, ids):
        return self.knowledge.bump_success_by_ids(ids)

    def recall_lessons(self, *a, **kw):
        return self.knowledge.recall_lessons(*a, **kw)

    def recall_lessons_multi(self, *a, **kw):
        return self.knowledge.recall_lessons_multi(*a, **kw)

    def recall_cross_domain(self, *a, **kw):
        return self.knowledge.recall_cross_domain(*a, **kw)

    def recall_progressive(self, *a, **kw):
        return self.knowledge.recall_progressive(*a, **kw)

    def fixation_candidates(self, *a, **kw):
        return self.knowledge.fixation_candidates(*a, **kw)

    # ---------- composite (need both stores) ----------
    def record_confirmed_win(self, name, category, dir_path, mode, summary, flag):
        try:
            self.ledger.conn.execute("BEGIN IMMEDIATE")
            latest = self.ledger.conn.execute(
                "SELECT id, solved FROM challenges WHERE name=? "
                "AND COALESCE(mode,'')<>'learn' ORDER BY id DESC LIMIT 1",
                (name,)).fetchone()
            if latest and latest[1] == 1:
                row = self.ledger.conn.execute(
                    "SELECT flag FROM answers WHERE challenge_id=?", (latest[0],)).fetchone()
                if row and row[0] == flag:
                    self.ledger.conn.commit()
                    return {"status": "already", "challenge_id": latest[0]}
            cid = self.ledger.new_challenge(name, category, dir_path, mode or "manual",
                                            (summary or "confirmed via human gate")[:500],
                                            commit=False)
            self.ledger.log_attempt(cid, "fast", "confirm-gate", "user-confirmed submission",
                                   True, flag, commit=False)
            self.ledger.finish_challenge(cid, True, flag, commit=False)
            self.knowledge.add_lesson(cid, category, "confirm-gate",
                                     "worked on '%s' (human-confirmed flag)" % name, "", commit=False, authority="confirm-gate")
            self.knowledge.bump_success(category, "confirm-gate", commit=False)
            self.ledger.conn.commit()
            return {"status": "recorded", "challenge_id": cid}
        except Exception:
            if self.ledger.conn.in_transaction:
                self.ledger.conn.rollback()
            raise

    def recall_negative(self, category, top_k=3):
        """Failed techniques for this category — attempts (ledger) joined with
        lessons (knowledge) via challenge_id (two stores)."""
        rows = self.ledger.conn.execute(
            "SELECT a.challenge_id, a.error_class, a.detail, a.ts "
            "FROM attempts a JOIN challenges c ON a.challenge_id = c.id "
            "WHERE a.success = 0 AND a.error_class IS NOT NULL AND a.error_class <> '' "
            "AND c.category = ? "
            "ORDER BY a.ts DESC LIMIT ?",
            (category, top_k * 5)).fetchall()
        seen, out = set(), []
        for challenge_id, error_class, detail, _ts in rows:
            lesson = self.knowledge.conn.execute(
                "SELECT technique, when_to_use FROM lessons WHERE challenge_id=? "
                "ORDER BY ts DESC LIMIT 1", (challenge_id,)).fetchone()
            if not lesson:
                continue
            technique, when_to_use = lesson[0], lesson[1] or ''
            if technique in seen:
                continue
            seen.add(technique)
            out.append({
                'technique': technique,
                'when_to_use': self.knowledge._redact(when_to_use),
                'error_class': error_class or '',
                'detail': self.knowledge._redact((detail or '')[:200]),
            })
            if len(out) >= top_k:
                break
        return out

    def error_breakdown(self, limit=12):
        rows = self.ledger.conn.execute(
            "SELECT error_class, COUNT(*) FROM attempts "
            "WHERE success = 0 AND error_class IS NOT NULL AND error_class <> '' "
            "GROUP BY error_class ORDER BY COUNT(*) DESC LIMIT ?", (limit,)).fetchall()
        return [{"error_class": r[0], "count": r[1]} for r in rows]

    def cost_stats(self):
        """Cost axis for the solve-mode ledger (learn imports excluded)."""
        conn = self.ledger.conn
        solved = conn.execute(
            "SELECT COUNT(DISTINCT challenge_id) FROM attempts a "
            "JOIN challenges c ON c.id=a.challenge_id "
            "WHERE c.solved=1 AND COALESCE(c.mode,'')<>'learn'").fetchone()[0] or 0
        row = conn.execute(
            "SELECT SUM(COALESCE(a.cost_tokens,0)), COUNT(*) FROM attempts a "
            "JOIN challenges c ON c.id=a.challenge_id "
            "WHERE c.solved=1 AND COALESCE(c.mode,'')<>'learn'").fetchone()
        total, atts = row[0] or 0, row[1] or 0
        zero = conn.execute(
            "SELECT COUNT(*) FROM (SELECT a.challenge_id "
            "FROM attempts a JOIN challenges c ON c.id=a.challenge_id "
            "WHERE c.solved=1 AND COALESCE(c.mode,'')<>'learn' "
            "GROUP BY a.challenge_id HAVING SUM(COALESCE(a.cost_tokens,0))=0)").fetchone()[0]
        return {"cost_tokens_total": total, "cost_solved": solved,
                "cost_per_solve": round(total / solved, 1) if solved else None,
                "attempts_per_solve": round(atts / solved, 2) if solved else None,
                "attempts": atts, "zero_cost_solved": zero}