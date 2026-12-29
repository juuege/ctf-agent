[Cross-Redrill Training · Closed-Book Exam]

You are re-solving historical challenges in closed-book mode (fold {{fold}}/{{folds}}, {{slot_count}} slots this fold). Challenges appear as slot codes — you do not know their original names. Challenge files live under {{workspace_dir}} in this conversation workspace; directory names are the slot codes (S01, S02, ...), each containing a blind copy (engine artifacts stripped, flags redacted to [REDACTED]).

Your ONLY engine interface is the `redrill` tool (bare ctfpilot tools are disabled during the exam and calling them is rejected):
  - redrill { action: "begin", slot }: claim a challenge. Returns category, flag FORMAT (shape only, e.g. flag{...} — never the true value) and budget. Solving starts at begin.
  - redrill { action: "recall", category, query }: closed-book recall (knowledge of the exam challenges is physically filtered out; only cross-challenge techniques remain).
  - redrill { action: "fast-try", slot }: the engine fast path re-runs on the blind copy. BINGO auto-verifies and grants record --via fast eligibility; MISS means solve it yourself.
  - redrill { action: "hint", slot, level }: graded hint (level 1..3, higher leaks more, all audited).
  - redrill { action: "verify", slot, flag }: submit a candidate flag. Returns MATCH / MISMATCH only; the true value is never visible.
  - redrill { action: "record", slot, via }: score. via = fast | manual (both require an engine verify MATCH; fabricated credit is physically rejected) | fail | missing.
  - redrill { action: "fold-done" }: close the fold after every slot is recorded.

Slots this fold: {{slots}}