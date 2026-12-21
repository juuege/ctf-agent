"""Evidence-grade experiment records for local, offline CTFPilot runs.

Reference mechanisms (audited source, not copied code):
- TransHarness native/*/construction/session.py: freeze code and input hashes
  before candidate construction, then verify the frozen bytes.
- FlashRSI core/snapshot.py and scripts/run_searchqa_experiment.py: content
  addressed records and same-task paired bootstrap intervals.
- FlashRSI _records.py: redact credential-bearing fields before persistence.

A manifest has TWO identities on purpose:
  benchmark_id  -- fixtures + evaluation configuration; must match before/after
  manifest_id   -- benchmark + candidate code; identifies one concrete run
Changing candidate code therefore does not make the benchmark incomparable,
while silently changing a fixture or evaluation setting does.
"""
import hashlib
import json
import math
import os
import platform
import random
import sys
import time

PROTOCOL_VERSION = 1
DEFAULT_RESAMPLES = 2000
DEFAULT_SEED = 42
_IGNORED_DIRS = {".git", "__pycache__", ".temp", "node_modules"}
_GENERATED_BENCHMARK_DIRS = {"_extracted"}
_GENERATED_BENCHMARK_FILES = {
    "_ctfpilot_result.json", "_ctfpilot_model_result.json",
    "_ctfpilot_step.py", "_ctfpilot_trace.json",
}
_GENERATED_RESULT_PREFIX = "_ctfpilot_result.pre-adjudicate-"
_SECRET_NAMES = {
    "authorization", "proxy_authorization", "cookie", "set_cookie",
}


def canonical_bytes(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def digest(value):
    return hashlib.sha256(canonical_bytes(value)).hexdigest()


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _secret_key(key):
    name = str(key).upper().replace("-", "_")
    return (name.endswith(("API_KEY", "TOKEN", "SECRET", "PASSWORD"))
            or name.lower() in _SECRET_NAMES)


def redact(value):
    """Detach JSON-safe data and remove credential values recursively."""
    if isinstance(value, dict):
        return {str(k): ("[REDACTED]" if _secret_key(k) else redact(v))
                for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact(v) for v in value]
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def _inside(root, path):
    root_real = os.path.realpath(root)
    real = os.path.realpath(path)
    try:
        if os.path.commonpath((root_real, real)) != root_real:
            raise ValueError("manifest path escapes root: %s" % path)
    except ValueError as e:
        if "escapes root" in str(e):
            raise
        raise ValueError("manifest path is on another drive: %s" % path)
    return real


def fingerprint_files(root, paths, benchmark_inputs=False):
    """Hash an explicit file/directory scope; added and missing files matter.

    Benchmark inputs exclude CTFPilot's documented runtime artifacts. Candidate
    code scopes keep the default unfiltered behaviour.
    """
    root = os.path.abspath(root)
    found = {}

    def add_file(path):
        real = _inside(root, path)
        if not os.path.isfile(real):
            raise ValueError("manifest input is not a file: %s" % path)
        rel = os.path.relpath(real, os.path.realpath(root)).replace(os.sep, "/")
        if rel.startswith("../") or rel == "..":
            raise ValueError("manifest path escapes root: %s" % path)
        name = rel.rsplit("/", 1)[-1]
        if benchmark_inputs and (
                name in _GENERATED_BENCHMARK_FILES
                or (name.startswith(_GENERATED_RESULT_PREFIX)
                    and name.endswith(".json"))):
            return
        found[rel] = file_sha256(real)

    for item in paths:
        path = item if os.path.isabs(item) else os.path.join(root, item)
        real = _inside(root, path)
        if os.path.isfile(real):
            add_file(real)
            continue
        if not os.path.isdir(real):
            raise ValueError("manifest input does not exist: %s" % path)
        for base, dirs, files in os.walk(real):
            ignored_dirs = (_IGNORED_DIRS | _GENERATED_BENCHMARK_DIRS
                            if benchmark_inputs else _IGNORED_DIRS)
            dirs[:] = sorted(d for d in dirs if d not in ignored_dirs)
            for name in sorted(files):
                if name.endswith((".pyc", ".pyo")):
                    continue
                add_file(os.path.join(base, name))
    if not found:
        raise ValueError("manifest scope contains no files")
    return {k: found[k] for k in sorted(found)}


def _scope_paths(root, paths):
    root_real = os.path.realpath(root)
    return sorted(os.path.relpath(_inside(root, p if os.path.isabs(p)
                                         else os.path.join(root, p)),
                                  root_real).replace(os.sep, "/")
                  for p in paths)


def build_manifest(root, benchmark_paths, code_paths, config,
                   benchmark_name="ctfpilot-smoke"):
    """Freeze benchmark and code identities without writing any files."""
    benchmark_scope = _scope_paths(root, benchmark_paths)
    code_scope = _scope_paths(root, code_paths)
    benchmark_files = fingerprint_files(root, benchmark_scope,
                                        benchmark_inputs=True)
    code_files = fingerprint_files(root, code_scope)
    clean_config = redact(config)
    benchmark_payload = {
        "protocol": PROTOCOL_VERSION,
        "name": str(benchmark_name),
        "scope": benchmark_scope,
        "files": benchmark_files,
        "config": clean_config,
    }
    payload = {
        "protocol": PROTOCOL_VERSION,
        "benchmark_name": str(benchmark_name),
        "benchmark_scope": benchmark_scope,
        "benchmark_files": benchmark_files,
        "code_scope": code_scope,
        "code_files": code_files,
        "config": clean_config,
        "runtime": {
            "python": "%d.%d" % sys.version_info[:2],
            "platform": platform.system().lower(),
        },
    }
    manifest = dict(payload)
    manifest["benchmark_id"] = digest(benchmark_payload)
    manifest["manifest_id"] = digest(payload)
    return manifest


def verify_manifest(root, manifest, check_code=True):
    """Return a list of integrity errors; empty means exact reproduction."""
    errors = []
    try:
        if int(manifest.get("protocol")) != PROTOCOL_VERSION:
            errors.append("unsupported evidence protocol")
        # Rebuild from the original directory/file scopes so added, removed
        # and modified files all invalidate the manifest.
        bench_scope = manifest.get("benchmark_scope") or []
        code_scope = manifest.get("code_scope") or []
        if not bench_scope or not code_scope:
            raise ValueError("manifest file scopes are empty")
        actual_bench = fingerprint_files(root, bench_scope,
                                         benchmark_inputs=True)
        if actual_bench != manifest.get("benchmark_files"):
            errors.append("benchmark file hashes differ")
        benchmark_payload = {
            "protocol": PROTOCOL_VERSION,
            "name": manifest.get("benchmark_name"),
            "scope": bench_scope,
            "files": manifest.get("benchmark_files"),
            "config": manifest.get("config"),
        }
        if digest(benchmark_payload) != manifest.get("benchmark_id"):
            errors.append("benchmark_id does not match its payload")
        if check_code:
            actual_code = fingerprint_files(root, code_scope)
            if actual_code != manifest.get("code_files"):
                errors.append("candidate code hashes differ")
        payload = {k: manifest.get(k) for k in (
            "protocol", "benchmark_name", "benchmark_scope",
            "benchmark_files", "code_scope", "code_files", "config",
            "runtime")}
        if digest(payload) != manifest.get("manifest_id"):
            errors.append("manifest_id does not match its payload")
    except (OSError, TypeError, ValueError) as e:
        errors.append(str(e))
    return errors


def write_run_record(path, manifest, snapshot, verdict):
    """Create an immutable run record; never overwrite an existing record."""
    payload = {
        "protocol": PROTOCOL_VERSION,
        "created_ts": time.time(),
        "manifest": redact(manifest),
        "snapshot": redact(snapshot),
        "verdict": redact(verdict),
    }
    record = dict(payload)
    record["record_id"] = digest(payload)
    path = os.path.abspath(path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "x", encoding="utf-8") as f:
        json.dump(record, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write("\n")
    return record


def load_run_record(path, require_pass=False):
    with open(path, "r", encoding="utf-8") as f:
        record = json.load(f)
    if not isinstance(record, dict) or int(record.get("protocol", 0)) != PROTOCOL_VERSION:
        raise ValueError("invalid or unsupported run record")
    payload = {k: record.get(k) for k in (
        "protocol", "created_ts", "manifest", "snapshot", "verdict")}
    if digest(payload) != record.get("record_id"):
        raise ValueError("run record hash mismatch")
    manifest = record.get("manifest") or {}
    # Hash-only verification here; filesystem verification is explicit because
    # a historical record must remain readable after the candidate changes.
    bench_payload = {
        "protocol": PROTOCOL_VERSION,
        "name": manifest.get("benchmark_name"),
        "scope": manifest.get("benchmark_scope"),
        "files": manifest.get("benchmark_files"),
        "config": manifest.get("config"),
    }
    if digest(bench_payload) != manifest.get("benchmark_id"):
        raise ValueError("run record benchmark hash mismatch")
    manifest_payload = {k: manifest.get(k) for k in (
        "protocol", "benchmark_name", "benchmark_scope", "benchmark_files",
        "code_scope", "code_files", "config", "runtime")}
    if digest(manifest_payload) != manifest.get("manifest_id"):
        raise ValueError("run record manifest hash mismatch")
    if require_pass and not (record.get("verdict") or {}).get("passed"):
        raise ValueError("run record did not pass its regression gate")
    return record


def paired_comparison(before, after, resamples=DEFAULT_RESAMPLES,
                      seed=DEFAULT_SEED):
    """Compare identical task IDs with deterministic paired bootstrap + exact
    McNemar binomial p-value. Scores may be booleans or finite numbers.

    `before`/`after` are [{'task_id': ..., 'score': 0..1}, ...]. The caller
    must not substitute aggregate rates: pairing is the evidence mechanism.
    """
    if not isinstance(resamples, int) or isinstance(resamples, bool) or resamples < 100:
        raise ValueError("resamples must be an integer >= 100")
    if not before or not after:
        raise ValueError("paired comparison needs non-empty runs")

    def rows(values):
        out = {}
        for row in values:
            tid = str(row.get("task_id") or "")
            if not tid or tid in out:
                raise ValueError("task IDs must be non-empty and unique")
            score = row.get("score", row.get("solved"))
            if isinstance(score, bool):
                score = 1.0 if score else 0.0
            if not isinstance(score, (int, float)) or not math.isfinite(score):
                raise ValueError("task scores must be finite numbers")
            out[tid] = float(score)
        return out

    b = rows(before)
    a = rows(after)
    if list(b) != list(a):
        if set(b) != set(a):
            raise ValueError("before/after task IDs differ")
        raise ValueError("before/after task order differs")
    ids = list(b)
    differences = [a[tid] - b[tid] for tid in ids]
    rng = random.Random(seed)
    n = len(differences)
    samples = sorted(sum(rng.choices(differences, k=n)) / n
                     for _ in range(resamples))
    lo_i = max(0, int(resamples * 0.025) - 1)
    hi_i = min(resamples - 1, int(resamples * 0.975) - 1)
    improved = sum(1 for d in differences if d > 0)
    regressed = sum(1 for d in differences if d < 0)
    discordant = improved + regressed
    if discordant:
        tail = sum(math.comb(discordant, k)
                   for k in range(0, min(improved, regressed) + 1)) / (2 ** discordant)
        p_value = min(1.0, 2.0 * tail)
    else:
        p_value = 1.0
    return {
        "tasks": n,
        "delta_percentage_points": round(100 * sum(differences) / n, 6),
        "improved_tasks": improved,
        "regressed_tasks": regressed,
        "unchanged_tasks": n - discordant,
        "paired_bootstrap_95pct_pp": [
            round(samples[lo_i] * 100, 6), round(samples[hi_i] * 100, 6)],
        "mcnemar_exact_p": round(p_value, 8),
        "discordant_tasks": discordant,
        "resamples": resamples,
        "seed": seed,
        "interpretation": ("limited-discordance" if discordant < 5 else
                           "interval-and-exact-test-reported"),
        "causal": False,
    }
