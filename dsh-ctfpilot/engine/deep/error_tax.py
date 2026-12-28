"""Unified error taxonomy v2 for CTFPilot: exec.* + semantic.* layers."""
import hashlib
import re

# Deliberate idling: `time.sleep(...)`, bare `sleep(digit...)`.
_SLEEP_RE = re.compile(r"time\.sleep\s*\(|\bsleep\s*\(\s*[0-9]")


def classify_exec(result):
    """Execution-level class. Same values as v0.1 classify_error so the
    tried-list diagnosis hints in the deep loop keep working."""
    if result is None:
        return "no-result"
    if result.get("rc") == -1 and "TIMEOUT" in result.get("stderr", ""):
        return "timeout"
    if result.get("rc") != 0:
        return "nonzero-exit"
    if not result.get("stdout", "").strip():
        return "empty-output"
    return "ok"


def sleeps_in_code(code):
    """挂机 heuristic: does this action deliberately sleep?"""
    return bool(_SLEEP_RE.search(code or ""))


def fingerprint(text, n=512):
    """Stable fingerprint of an observation: whitespace-normalized head."""
    norm = re.sub(r"\s+", " ", (text or "").strip())[:n]
    return hashlib.md5(norm.encode("utf-8", "ignore")).hexdigest()


def action_key(action):
    """Stable identity of an action SOURCE: mock strategies carry a name; LLM actions are identified by their code/cmd fingerprint."""
    if not isinstance(action, dict):
        return None
    strat = action.get("_strategy")
    if strat:
        return "strategy:" + strat
    if action.get("action") == "python" and action.get("code"):
        return "code:" + fingerprint(action["code"], 4096)
    if action.get("action") == "shell" and action.get("cmd"):
        return "cmd:" + fingerprint(action["cmd"], 1024)
    return None


def giveup_class(step, max_steps):
    """Premature surrender = >30% of the step budget untouched."""
    if max_steps and step < max_steps * 0.7:
        return "semantic:premature-giveup"
    return "semantic:giveup"


def final_class(err_class, code=None, fp=None, seen_fps=None,
                action_key=None, seen_action_keys=None):
    """Pick the most informative single error class for the attempt record."""
    if fp is not None and seen_fps is not None and fp in seen_fps:
        return "semantic:no-progress"
    if err_class != "ok":
        if err_class == "timeout" and sleeps_in_code(code):
            return "exec:timeout-sleep"
        return ("exec:" + err_class) if err_class else ""
    if (action_key is not None and seen_action_keys is not None
            and action_key in seen_action_keys):
        return "semantic:repeat-strategy"
    return ""
