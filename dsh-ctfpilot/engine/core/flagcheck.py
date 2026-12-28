"""Flag detection and validation."""
import os
import re


# [evolve-20261117-31 / rsi-101] anchor necessary-condition gate: the hot battery charged every chain-decode node with a full per-pattern re.search pass (live RED this round: FlagChecker.find cum 3.292 s = 13.3% of the ...
_ANCHOR_STOP = set("[](){}|.*+?^$")
_ANCHOR_LIT_ESCAPES = set("()[]{}|.*+?^$\\")
_ANCHOR_OK_FLAGS_MASK = re.UNICODE | re.ASCII | re.MULTILINE | re.DOTALL


def _anchor_ok_flags(flags):
    # literals stay literals under these; anything else (IGNORECASE/LOCALE/
    # VERBOSE/DEBUG/TEMPLATE...) can change match semantics -> gate disabled
    return not (flags & ~_ANCHOR_OK_FLAGS_MASK)


def _leading_literal(src):
    """Conservative leading-literal extractor: the literal substring every match of the pattern must contain, or None when not provable."""
    i, out, n = 0, [], len(src)
    while i < n:
        c = src[i]
        if c == "\\":
            if i + 1 >= n:
                return None
            nxt = src[i + 1]
            if nxt == "x" and i + 3 < n:
                try:
                    out.append(chr(int(src[i + 2:i + 4], 16)))
                    i += 4
                    continue
                except ValueError:
                    return None
            if nxt in _ANCHOR_LIT_ESCAPES:
                out.append(nxt)
                i += 2
                continue
            return None
        if c == "|":
            return None  # top-level alternation: the run is not necessary
        if c in "([":
            if c == "(" and (src.startswith("(?<=", i) or src.startswith("(?<!", i)):
                close = src.find(")", i)
                body = src[i + 4:close]  # inside the lookbehind, past "(?<="/"(?<!"
                if close < 0 or "(" in body or "|" in body:
                    return None
                i = close + 1
                continue
            if out:
                return "".join(out)
            return None
        if c == "^":
            i += 1
            continue
        if c == "$":
            return "".join(out) if out else None
        if c in _ANCHOR_STOP:
            if c in "*?+{":
                if not out:
                    return None
                run = "".join(out[:-1])
                return run if run else None
            if out:
                return "".join(out)
            return None
        out.append(c)
        i += 1
    return "".join(out) if out else None


class FlagChecker:
    def __init__(self, patterns, extra_regex=None):
        self.patterns = list(patterns)
        if extra_regex:
            try:
                self.patterns = [re.compile(extra_regex)] + self.patterns
            except re.error:
                pass
        # [evolve-20261117-31 / rsi-101] anchor necessary-condition gate: derive per-pattern leading literals; any non-provable pattern (or non re.Pattern object) disables the gate entirely.
        anchors = []
        try:
            for p in self.patterns:
                if not _anchor_ok_flags(p.flags):
                    anchors = None
                    break
                lit = _leading_literal(p.pattern)
                if not lit:
                    anchors = None
                    break
                anchors.append(lit)
        except (AttributeError, TypeError):
            anchors = None
        self._anchors = (list(dict.fromkeys(anchors))
                         if anchors is not None else None)
        # [evolve-20261117-41 / rsi-114] common-char fast pre-gate for the anchor necessary-condition gate.
        self._anchor_pre = None
        self._split_char = None
        self._plain_anchors = None
        if self._anchors:
            _common = set(self._anchors[0])
            for _a in self._anchors[1:]:
                _common &= set(_a)
            if _common:
                self._anchor_pre = min(_common)
            else:
                _cnt = {}
                for _a in self._anchors:
                    for _c in set(_a):
                        _cnt[_c] = _cnt.get(_c, 0) + 1
                _bc, _bn = None, 0
                for _c, _n in _cnt.items():
                    if _n > _bn or (_n == _bn and _c < _bc):
                        _bc, _bn = _c, _n
                if _bc is not None and _bn >= 2:
                    self._split_char = _bc
                    self._plain_anchors = [a for a in self._anchors
                                           if _bc not in a]

    def find(self, text):
        """Return the first flag found in text, else None."""
        if not text:
            return None
        # [evolve-20261117-36 / rsi-108] anchor gate: explicit early-break loop replaces the any(<genexpr>) form.
        if self._anchors is not None:
            _gated41 = False
            if self._anchor_pre is not None:
                if self._anchor_pre not in text:
                    return None
            elif self._split_char is not None:
                if self._split_char not in text:
                    for a in self._plain_anchors:
                        if a in text:
                            break
                    else:
                        return None
                    _gated41 = True
            if not _gated41:
                for a in self._anchors:
                    if a in text:
                        break
                else:
                    return None
        for pat in self.patterns:
            m = pat.search(text)
            if m:
                return m.group(0)
        return None

    def find_all(self, text):
        found = []
        if not text:
            return found
        # [evolve-20261117-36 / rsi-108] anchor gate: same explicit early-break loop as find() (see above) -- zero semantic change.
        if self._anchors is not None:
            _gated41 = False
            if self._anchor_pre is not None:
                if self._anchor_pre not in text:
                    return found
            elif self._split_char is not None:
                if self._split_char not in text:
                    for a in self._plain_anchors:
                        if a in text:
                            break
                    else:
                        return found
                    _gated41 = True
            if not _gated41:
                for a in self._anchors:
                    if a in text:
                        break
                else:
                    return found
        for pat in self.patterns:
            for m in pat.finditer(text):
                cand = m.group(0)
                if cand not in found:
                    found.append(cand)
        return found


def flag_in_raw(chall_dir, flag, max_file=8 * 1024 * 1024,
               max_total=64 * 1024 * 1024):
    """Provenance check: does `flag` appear byte-for-byte in the ORIGINAL challenge files?"""
    if not flag:
        return False, None
    needle = flag.encode("utf-8", "replace")
    # [evolve-20261117-21 / rsi-091] _extract/ = legacy extraction dir (pre-_extracted era; live: 2023-Bluehat-Quals-pwn).
    skip_dirs = {"_extracted", "_extract", ".temp", "__pycache__"}
    # [evolve-20261117-46 / rsi-118] _ctfpilot* byproducts (result/trace/ step scratch AND the account-model sidecar) are uniformly exempt: they are engine-authored, never challenge material.
    total = 0
    for root, dirs, names in os.walk(chall_dir):
        dirs[:] = [d for d in dirs if d not in skip_dirs]
        for name in names:
            if name.startswith("_ctfpilot"):
                continue
            # [evolve-20261117-11] wrapper stdout/stderr redirection: the engine's own printed flag lands in .solve.log DURING solve (feed/arena templates redirect there); treating that as a raw echo would retract a genuine derived ...
            if name in (".solve.log", ".solve.err"):
                continue
            p = os.path.join(root, name)
            try:
                size = os.path.getsize(p)
            except OSError:
                continue
            if size > max_file or total >= max_total:
                continue
            try:
                with open(p, "rb") as fh:
                    data = fh.read(max_file)
            except OSError:
                continue
            total += len(data)
            if needle in data:
                return True, os.path.relpath(p, chall_dir)
    return False, None
