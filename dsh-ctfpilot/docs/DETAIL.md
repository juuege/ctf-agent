![CTFPilot dashboard panel and submit-confirmation card](preview.svg)

## Workbench IA

Six fixed tabs: Start Solving / Solving / Tools / Knowledge / Library Refinery / System Evolution. Knowledge merges the old overview, challenge ledger, detectors and lesson cards. Library Refinery (formerly Training) refines library assets only; System Evolution (formerly Self-Evolution) evolves the harness only. Ops: `/ctf-doctor [--json]` and structured `ctfpilot-ops.log` (JSONL).

## Host lifecycle controls

Normal solves and ablation runs have separate per-Agent Host guards. Explicit `ctf-solve-start` / `ctf-continue` injection arms normal solve budgets; ordinary sessions pass through unchanged. Call limits, wall-clock timeouts and consecutive identical tool outcomes use real `agent.cancel({kind:'hook'})` stops. Only physically validated `ctfpilot solve` evidence can disarm a normal solve as solved. Ablation finalization remains a separate physical report path, and denied tool results are no longer treated as successful turn conclusions.

Preset-switch failure in `ctf-solve-start` is fail-closed: the command returns an error and does not inject the challenge into a fallback preset.

See [AGENT-CONTROL.md](AGENT-CONTROL.md) for the state machines, configuration ranges, pinned DSH API basis, red/green evidence and unverified research boundaries.

> AI生成
