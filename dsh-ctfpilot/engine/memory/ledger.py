"""Ledger store (four-layer model, docs/STORES.md): append-only event source.

Tables: challenges (题名/分类/目录/状态 — no flag column), attempts (解题事件),
answers (flag 受控面), ctf2_sessions. Write authority: engine solve/adjudicate only.
"""
import os
import sqlite3
import time

SCHEMA = """
CREATE TABLE IF NOT EXISTS challenges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT, category TEXT, dir_path TEXT,
    created_at REAL, solved INTEGER DEFAULT 0,
    mode TEXT, summary TEXT
);
CREATE TABLE IF NOT EXISTS attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    challenge_id INTEGER, ts REAL, phase TEXT,
    detector TEXT, detail TEXT, success INTEGER, flag TEXT,
    error_class TEXT, evidence TEXT,
    cost_tokens INTEGER DEFAULT 0, trial_tag TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS checkpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id INTEGER,
    source TEXT, step_no INTEGER, description TEXT,
    done INTEGER DEFAULT 0, ts REAL
);
CREATE TABLE IF NOT EXISTS answers (
    challenge_id INTEGER PRIMARY KEY, flag TEXT NOT NULL,
    verified_at REAL, source TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS ctf2_sessions (
    session_token TEXT PRIMARY KEY, source TEXT,
    ground_id TEXT, challenge_id TEXT,
    competition_id TEXT, stage_id TEXT,
    env_access_url TEXT, env_remaining_s REAL,
    env_active INTEGER DEFAULT 0, challenge_name TEXT, challenge_category TEXT,
    challenge_description TEXT, attachments TEXT,
    created_at REAL, updated_at REAL
);
"""


def attach_knowledge(conn, ledger_path):
    """ATTACH knowledge.db + ensure the legacy `lessons` view resolves.

    The view lives inside ledger.db (persistent); every connection that reads
    lessons must ATTACH the knowledge store for the view to resolve.
    """
    kp = os.path.join(os.path.dirname(os.path.abspath(ledger_path)), "knowledge.db")
    try:
        conn.execute("ATTACH DATABASE ? AS knowledge_db", (kp,))
        conn.execute("CREATE VIEW IF NOT EXISTS lessons AS "
                     "SELECT * FROM knowledge_db.lessons")
    except sqlite3.Error:
        pass


class LedgerStore:
    def __init__(self, db_path, trial_tag=None):
        os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        self.conn = sqlite3.connect(db_path)
        if trial_tag is None:
            trial_tag = os.environ.get("CTFPILOT_TRIAL_TAG", "") or ""
        self.trial_tag = str(trial_tag or "")
        try:
            self.conn.execute("PRAGMA journal_mode=WAL")
            self.conn.execute("PRAGMA synchronous=NORMAL")
        except sqlite3.Error:
            pass
        self.conn.executescript(SCHEMA)
        self._ensure_columns()
        attach_knowledge(self.conn, db_path)
        self.conn.commit()

    def _ensure_columns(self):
        acols = {r[1] for r in self.conn.execute("PRAGMA table_info(attempts)").fetchall()}
        for col, ddl in (("cost_tokens", "INTEGER DEFAULT 0"), ("trial_tag", "TEXT DEFAULT ''")):
            if col not in acols:
                self.conn.execute("ALTER TABLE attempts ADD COLUMN %s %s" % (col, ddl))

    # ---------- challenges ----------
    def new_challenge(self, name, category, dir_path, mode, summary, commit=True):
        cur = self.conn.execute(
            "INSERT INTO challenges(name, category, dir_path, created_at, solved, mode, summary) "
            "VALUES(?,?,?,?,0,?,?)",
            (name, category, dir_path, time.time(), mode, summary))
        if commit:
            self.conn.commit()
        return cur.lastrowid

    def finish_challenge(self, cid, solved, flag, commit=True):
        """Solved flips the ledger status; the flag itself lands in the controlled
        answers table (four-layer model), never in challenges."""
        self.conn.execute("UPDATE challenges SET solved=? WHERE id=?", (1 if solved else 0, cid))
        if flag:
            self.conn.execute(
                "INSERT OR REPLACE INTO answers(challenge_id, flag, verified_at, source) "
                "VALUES(?,?,?,?)",
                (cid, flag, time.time(), "solve"))
        if commit:
            self.conn.commit()

    def prior_attempt(self, name):
        row = self.conn.execute(
            "SELECT c.id, c.mode, c.solved, ans.flag, c.created_at "
            "FROM challenges c LEFT JOIN answers ans ON ans.challenge_id=c.id "
            "WHERE c.name=? ORDER BY c.id DESC LIMIT 1", (name,)).fetchone()
        if row is None:
            return None
        return {"id": row[0], "mode": row[1], "solved": row[2],
                "flag": row[3] or "", "when": row[4]}

    def answer(self, cid):
        """Controlled answer read (callers redact at display boundaries)."""
        row = self.conn.execute(
            "SELECT flag FROM answers WHERE challenge_id=?", (cid,)).fetchone()
        return row[0] if row else ""

    def all_answers(self):
        return {r[0]: r[1] for r in self.conn.execute(
            "SELECT challenge_id, flag FROM answers")}

    def find_replay_prior(self, name, dir_path, flag, exclude_cid):
        """Earliest already-credited row with the same (name, dir_path, flag)."""
        if not flag:
            return None
        row = self.conn.execute(
            "SELECT id FROM challenges "
            "WHERE name=? AND dir_path=? AND solved=1 AND id<>? "
            "AND (id IN (SELECT challenge_id FROM answers WHERE flag=?) "
            "OR EXISTS (SELECT 1 FROM attempts WHERE challenge_id=challenges.id "
            "AND flag=? AND success=1)) "
            "ORDER BY id LIMIT 1",
            (name, dir_path, exclude_cid, flag, flag)).fetchone()
        return row[0] if row else None

    # ---------- attempts ----------
    def log_attempt(self, cid, phase, detector, detail, success, flag=None,
                    error_class=None, evidence=None, cost_tokens=0,
                    trial_tag=None, commit=True):
        tag = trial_tag if trial_tag is not None else self.trial_tag
        self.conn.execute(
            "INSERT INTO attempts(challenge_id, ts, phase, detector, detail, success, flag, "
            "error_class, evidence, cost_tokens, trial_tag) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (cid, time.time(), phase, detector, str(detail)[:2000],
             1 if success else 0, flag or "", error_class or "",
             (evidence or "")[:8000], int(cost_tokens or 0),
             str(tag or "")[:60]))
        if commit:
            self.conn.commit()

    def retract_attempts_by_flag(self, cid, flag):
        if not flag:
            return 0
        cur = self.conn.execute(
            "UPDATE attempts SET success=0, flag='', error_class='semantic:raw-echo', "
            "detail=detail||' [retracted:raw-echo]' "
            "WHERE challenge_id=? AND flag=? AND success=1", (cid, flag))
        self.conn.commit()
        return cur.rowcount

    # ---------- ctf2 sessions ----------
    def create_ctf2_session(self, source="practice", ground_id="", challenge_id="",
                            competition_id="", stage_id=""):
        import uuid
        token = uuid.uuid4().hex
        self.conn.execute(
            "INSERT INTO ctf2_sessions(session_token, source, ground_id, challenge_id, "
            "competition_id, stage_id, created_at) VALUES(?,?,?,?,?,?,?)",
            (token, source, ground_id, challenge_id, competition_id, stage_id, time.time()))
        self.conn.commit()
        return token

    def get_ctf2_session(self, token):
        row = self.conn.execute(
            "SELECT source, ground_id, challenge_id, competition_id, stage_id, "
            "env_access_url, env_remaining_s, env_active FROM ctf2_sessions "
            "WHERE session_token=?", (token,)).fetchone()
        if not row:
            return None
        keys = ["source", "ground_id", "challenge_id", "competition_id", "stage_id",
                "env_access_url", "env_remaining_s", "env_active"]
        d = dict(zip(keys, row))
        d["access_url"] = d.pop("env_access_url", "")
        d["remaining_s"] = d.pop("env_remaining_s", 0)
        return d

    def update_ctf2_session_env(self, token, access_url="", remaining_s=0, env_active=True):
        self.conn.execute(
            "UPDATE ctf2_sessions SET env_access_url=?, env_remaining_s=?, env_active=?, "
            "updated_at=? WHERE session_token=?",
            (access_url, remaining_s, 1 if env_active else 0, time.time(), token))
        self.conn.commit()
