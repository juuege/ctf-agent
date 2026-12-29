# -*- coding: utf-8 -*-
"""One-time store split: trajectories.sqlite -> ledger.db + knowledge.db + answers.

Four-layer model (docs/STORES.md). Run from the engine dir. Refuses if the
split DBs already exist.
"""
import json
import os
import shutil
import sqlite3
import time

ENG = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "engine")
SRC = os.path.join(ENG, "memory", "trajectories.sqlite")
LEDGER = os.path.join(ENG, "memory", "ledger.db")
KNOW = os.path.join(ENG, "memory", "knowledge.db")

if os.path.exists(LEDGER) or os.path.exists(KNOW):
    raise SystemExit("ledger.db/knowledge.db already exist — migration already run")
if not os.path.exists(SRC):
    raise SystemExit("trajectories.sqlite missing")

BAK = SRC + ".pre-split-" + time.strftime("%Y%m%d-%H%M%S")
shutil.copyfile(SRC, BAK)
print("backup:", BAK)

src = sqlite3.connect(SRC)
led = sqlite3.connect(LEDGER)
led.execute("PRAGMA journal_mode=WAL")
led.execute("PRAGMA synchronous=NORMAL")
knw = sqlite3.connect(KNOW)
knw.execute("PRAGMA journal_mode=WAL")
led.execute("ATTACH DATABASE ? AS legacy", (SRC,))
knw.execute("ATTACH DATABASE ? AS legacy", (SRC,))

led.executescript("""
CREATE TABLE challenges (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, category TEXT, dir_path TEXT,
  created_at REAL, solved INTEGER DEFAULT 0, mode TEXT, summary TEXT
);
CREATE TABLE attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id INTEGER, ts REAL, phase TEXT,
  detector TEXT, detail TEXT, success INTEGER, flag TEXT, error_class TEXT,
  evidence TEXT, cost_tokens INTEGER DEFAULT 0, trial_tag TEXT DEFAULT ''
);
CREATE TABLE checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id INTEGER,
  source TEXT, step_no INTEGER, description TEXT,
  done INTEGER DEFAULT 0, ts REAL
);
CREATE TABLE answers (
  challenge_id INTEGER PRIMARY KEY, flag TEXT NOT NULL, verified_at REAL,
  source TEXT DEFAULT ''
);
CREATE TABLE ctf2_sessions (
  session_token TEXT PRIMARY KEY, source TEXT, ground_id TEXT, challenge_id TEXT,
  competition_id TEXT, stage_id TEXT, env_access_url TEXT, env_remaining_s REAL,
  env_active INTEGER DEFAULT 0, challenge_name TEXT, challenge_category TEXT,
  challenge_description TEXT, attachments TEXT, created_at REAL, updated_at REAL
);
""")
led.execute("BEGIN")
led.execute("INSERT INTO challenges (id,name,category,dir_path,created_at,solved,mode,summary) "
            "SELECT id,name,category,dir_path,created_at,solved,mode,summary FROM legacy.challenges")
led.execute("INSERT INTO attempts SELECT * FROM legacy.attempts")
led.execute("INSERT INTO ctf2_sessions SELECT * FROM legacy.ctf2_sessions")
led.execute("INSERT INTO checkpoints SELECT * FROM legacy.checkpoints")
led.execute("INSERT OR REPLACE INTO answers(challenge_id, flag, verified_at, source) "
            "SELECT id, flag, created_at, 'legacy-challenges' FROM legacy.challenges "
            "WHERE flag IS NOT NULL AND flag <> ''")
led.execute("COMMIT")
led.execute("CREATE INDEX idx_attempts_challenge ON attempts(challenge_id)")
led.execute("CREATE INDEX idx_challenges_name ON challenges(name)")

knw.executescript("""
CREATE TABLE lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id INTEGER DEFAULT 0, ts REAL,
  category TEXT, technique TEXT, when_to_use TEXT, snippet TEXT DEFAULT '',
  tags TEXT DEFAULT '', hit_count INTEGER DEFAULT 0,
  success_count INTEGER DEFAULT 0, last_used REAL DEFAULT 0
);
CREATE INDEX idx_lessons_cat ON lessons(category);
CREATE INDEX idx_lessons_tech ON lessons(category, technique);
""")
knw.execute("BEGIN")
knw.execute("INSERT INTO lessons SELECT * FROM legacy.lessons")
knw.execute("COMMIT")

led.commit()
knw.commit()


def n(db, t):
    return db.execute("SELECT COUNT(*) FROM " + t).fetchone()[0]


rep = {
    "ledger": {t: n(led, t) for t in ("challenges", "attempts", "ctf2_sessions", "answers")},
    "knowledge": {"lessons": n(knw, "lessons")},
    "legacy": {t: n(src, t) for t in ("challenges", "attempts", "lessons")},
}
print(json.dumps(rep, ensure_ascii=False, indent=1))
assert rep["ledger"]["challenges"] == rep["legacy"]["challenges"]
assert rep["ledger"]["attempts"] == rep["legacy"]["attempts"]
assert rep["knowledge"]["lessons"] == rep["legacy"]["lessons"]
print("counts conserved: OK")