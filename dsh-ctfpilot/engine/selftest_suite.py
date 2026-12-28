"""Runner for the module selftest blocks."""
import os

_BLOCKS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                            "selftest_blocks.py")
_COMPILED = None


def _blocks_code():
    global _COMPILED
    if _COMPILED is None:
        with open(_BLOCKS_PATH, "r", encoding="utf-8") as f:
            _COMPILED = compile(f.read(), _BLOCKS_PATH, "exec")
    return _COMPILED


def run_module_selftests(engine_globals, cfg, tmp_db):
    """Run every block in `engine_globals`; return the [bool, ...] verdicts."""
    env = engine_globals
    before = dict(env)
    env.update(cfg=cfg, tmp_db=tmp_db)
    try:
        exec(_blocks_code(), env)
        return list(env.get("mod_results") or [])
    finally:
        for k in list(env):
            if k not in before:
                env.pop(k, None)
        for k, v in before.items():
            if env.get(k) is not v:
                env[k] = v
