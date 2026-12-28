"""Cross-source dedup for bench-pull / learn-writeup (2026-11-16)."""
import hashlib
import json
import os
import re
import sqlite3
import time
import zipfile

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WS_ROOT = os.path.dirname(PROJECT_ROOT)
INDEX_PATH = os.path.join(PROJECT_ROOT, "memory", "_traj_index.json")
DB_PATH = os.path.join(PROJECT_ROOT, "memory", "trajectories.sqlite")
FEED_DIR = os.path.join(WS_ROOT, "ctf-feed")
LEGACY_JSON = os.path.join(FEED_DIR, "done-legacy.json")
LEGACY_DIRS = FEED_DIR          # merged 2026-11-16: old ctf-20min pulls now
                                # live here as `<比赛>__<题名>` dirs
LEARNED_DIR = os.path.join(PROJECT_ROOT, "skills", "learned")

# longest first: 'qsnxbs' must beat 'qwb'; 'longjiancup' beats 'longjian'
COMP_WORDS = sorted(set([
    "fjsdxssjan", "shenyangcar", "shangmicup", "qwbs", "longjiancup",
    "longjian", "lanqiao", "fjgys", "zeekr", "qwbs", "jksn", "qsnxbs",
    "ccb", "ciscn", "nco", "jswa", "zjsdxs", "newstar", "qwb", "icsc",
    "wqb", "xhlj", "dfjk", "chb", "mtgxs", "bytectf", "ccbgx", "nisa",
    "starctf", "iscc", "nssctf", "hgame", "shuxin", "bluehat", "zjsdxs",
    "zy", "dyn",
]), key=len, reverse=True)

CAT_PREFIX = re.compile(
    r"^(?:misc|web|crypto|pwn|rev|reverse|forensics|mobile|osint)[-_. ]*",
    re.IGNORECASE)
NUM_PREFIX = re.compile(r"^\d+(?:[.．、]|[-_ ])+")
CN_TIER = re.compile(r"(?:入门夺旗|简单夺旗|中等夺旗|高阶夺旗|多选题|单选题)")
SEP = re.compile(r"[\s_\-－—·．.,:：/\\|!！?？\"'`(){}<>@#$%^&+=~`]+")
YEAR = re.compile(r"(?:19|20)\d{2}")
SEP_KEY = "\x1f"   # (comp, core) pairs stored as json dict keys

# --- attachment fingerprints (evolve-20261116-07, dup 4th hole) -----------
# Environment/runtime files are EXCLUDED on purpose: libc/ld are shared across DIFFERENT challenges of the same year (verified in-tree: mtgxs-pwn-smtp == xhlj-pwn-message_board libc md5; WQB digtal_bomb == ood_canary ...
FP_EXCLUDE = re.compile(
    r"^(?:_ctfpilot.*|__pycache__|\.temp.*|libc[^/]*|ld-.*|lib.*\.so(?:\..*)?|"
    r"docker-compose\.ya?ml|dockerfile|(?:docker-)?entrypoint.*|"
    r"docker-.*\.ya?ml|start\.sh|run\.sh|ctf\.xinetd|sudoers|sshd_config|"
    r"nginx(?:[-_.].*)?\.conf|.*\.iml|makefile|gnumakefile|"
    r"misc\.xml|modules\.xml|vcs\.xml|workspace\.xml|php\.xml|"
    r"jsLibraryMappings\.xml|copilotDiffState\.xml|encodings\.xml|"
    r"requirements(?:[-_.].*)?\.txt|package(?:-lock)?\.json|yarn\.lock|"
    r"pnpm-lock\.ya?ml|go\.mod|go\.sum|pom\.xml|build\.gradle(?:\.kts)?|"
    r"pyproject\.toml|setup\.py|setup\.cfg|tox\.ini|"
    r"flag|readme.*|\.git.*|license.*|\._.*|\.dockerignore)$",
    re.IGNORECASE)
FP_MAX_FILES = 40                  # per dir; above this only a sample keeps
FP_KEEP = 24                      # identity (deterministic, name-sorted)
FP_MAX_SIZE = 64 * 1024 * 1024     # per file; huge blobs excluded whole
FP_ZIP_SAMPLE = 24                # inner entries folded per .zip attachment
FP_SCHEMA = 5                     # fps section format (5 = empty files carry
                                    # no identity, evolve-20261117-14; 4 = wrapper byproducts excluded, evolve-20261117-13; 3 = BOM-rewritten files excluded, evolve-20261116-19; 2 = zip/sampled; 1 = md5-of-whole-dir only)
BLOBS_SCHEMA = 4                   # blobs section format (4 = empty files
                                    # carry no identity, evolve-20261117-14; 3 = wrapper-byproduct exclusion (evolve-20261117-13); 2 = BOM exclusion (evolve-20261116-19); 1 = plain top-level git blob SHAs, evolve-20261116-16)
PAIRS_SCHEMA = 2                  # pairs section format (2 = year-in-identity
                                   # keys, evolve-20261116-11; 1/absent =
                                   # yearless legacy keys)


# --- wrapper redirection byproducts (evolve-20261117-13) -----------------
# The feed/arena solve wrapper redirects engine stdout/stderr into .solve.log/.solve.err INSIDE each challenge dir.
WRAPPER_BYPRODUCTS = frozenset({".solve.log", ".solve.err"})


# --- empty files carry zero identity (evolve-20261117-14) ----------------
# An empty file (size == 0) is content-free: its md5 is universally d41d8cd9...


def _file_bom_polluted(path):
    """True when the file starts with a UTF-8 BOM: byte-unfaithful relative to any git original (legacy PowerShell rewrites, rsi-060 evidence) -- its md5/blob-sha fingerprints must never seed the index nor match a ..."""
    try:
        with open(path, "rb") as f:
            return f.read(3) == b"\xef\xbb\xbf"
    except OSError:
        return False


def file_md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _zip_inner_fps(path):
    """Sampled inner-entry fingerprints of one .zip attachment: [(inner_basename, fp)], fp = lower(basename) + SEP + md5 of the inner CONTENT."""
    out = []
    try:
        zf = zipfile.ZipFile(path)
    except Exception:         # best-effort: a broken archive contributes
        return []             # no inner fps, never crashes a pull
    try:
        infos = []
        for i in zf.infolist():
            if i.is_dir():
                continue
            base = os.path.basename(i.filename.replace("\\", "/"))
            if not base or FP_EXCLUDE.match(base):
                continue
            if i.file_size == 0:
                continue          # empty inner entry: zero identity
                                 # (evolve-20261117-14)
            if i.file_size > FP_MAX_SIZE:
                continue
            infos.append((base, i))
        infos.sort(key=lambda t: t[0])
        for base, i in infos[:FP_ZIP_SAMPLE]:
            try:
                h = hashlib.md5()
                with zf.open(i) as f:
                    read = 0
                    for chunk in iter(lambda: f.read(1 << 20), b""):
                        read += len(chunk)
                        if read > FP_MAX_SIZE:
                            break
                        h.update(chunk)
                if read > FP_MAX_SIZE:
                    continue
                out.append((base, "%s%s%s" % (base.lower(), SEP_KEY,
                                              h.hexdigest())))
            except Exception:   # one corrupt entry (bad crc/zlib) skips
                continue      # alone; the rest of the sample survives
    finally:
        try:
            zf.close()
        except Exception:
            pass
    return out
    return out


def dir_fps(dirpath):
    """Content fingerprints of one challenge dir: {fp: filename}, fp = lower(basename) + SEP + md5. Dirs with more than FP_MAX_FILES qualifying files keep a deterministic FP_KEEP name-sorted sample instead of dropping ..."""
    try:
        names = sorted(os.listdir(dirpath))
    except OSError:
        return {}
    fps = {}
    for n in names:
        if FP_EXCLUDE.match(n):
            continue
        if n in WRAPPER_BYPRODUCTS:
            continue          # wrapper exhaust: never challenge identity
                                 # (evolve-20261117-13)
        p = os.path.join(dirpath, n)
        if not os.path.isfile(p):
            continue
        try:
            _sz = os.path.getsize(p)
            if _sz == 0:
                continue          # empty content carries zero identity: a
                                 # 0-byte file is never same-challenge
                                 # evidence (evolve-20261117-14)
            if _sz > FP_MAX_SIZE:
                continue
            if _file_bom_polluted(p):
                continue          # rewritten bytes: fp would be unfaithful
                                 # (evolve-20261116-19)
            fps["%s%s%s" % (n.lower(), SEP_KEY, file_md5(p))] = n
            if n.lower().endswith(".zip"):
                for iname, ifp in _zip_inner_fps(p):
                    fps.setdefault(ifp, "%s!!%s" % (n, iname))
        except OSError:
            continue
    if len(fps) > FP_MAX_FILES:
        keep = sorted(fps.items())[:FP_KEEP]
        return dict(keep)
    return fps


def git_blob_sha(path):
    """Git blob SHA-1 of one local file: sha1('blob <size>\\0' + content), streamed (size from stat, content chunked)."""
    h = hashlib.sha1()
    h.update(b"blob %d\x00" % os.path.getsize(path))
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def dir_blob_shas(dirpath):
    """Top-level git-blob fingerprints of one challenge dir: {blob_sha: filename}."""
    try:
        names = sorted(os.listdir(dirpath))
    except OSError:
        return {}
    blobs = {}
    for n in names:
        if FP_EXCLUDE.match(n):
            continue
        if n in WRAPPER_BYPRODUCTS:
            continue          # wrapper exhaust: never challenge identity
                                 # (evolve-20261117-13)
        p = os.path.join(dirpath, n)
        if not os.path.isfile(p):
            continue
        try:
            _sz = os.path.getsize(p)
            if _sz == 0:
                continue          # empty content carries zero identity
                                 # (evolve-20261117-14)
            if _sz > FP_MAX_SIZE:
                continue
            if _file_bom_polluted(p):
                continue          # rewritten bytes: blob sha would be
                                 # unfaithful (evolve-20261116-19)
            blobs[git_blob_sha(p)] = n
        except OSError:
            continue
    if len(blobs) > FP_MAX_FILES:
        keep = sorted(blobs.items())[:FP_KEEP]
        return dict(keep)
    return blobs


def comp_root(s):
    low = str(s or "").lower()
    for w in COMP_WORDS:
        if w in low:
            return w
    return ""


def year_of(s):
    """First 19xx/20xx year in the FULL string, '' when absent."""
    m = YEAR.search(str(s or ""))
    return m.group(0) if m else ""


def core_name(s):
    s = str(s or "").strip()
    if not s:
        return ""
    if "__" in s:                       # ctf-20min dir / workspace dir form
        s = s.split("__", 1)[-1]
    if "::" in s:                       # ledger key 'owner/repo::path'
        s = s.split("::", 1)[-1]
    if "/" in s:                        # done.json 'repo/name'
        s = s.rsplit("/", 1)[-1]
    s = re.sub(r"^writeup[:_ ]?", "", s, flags=re.IGNORECASE)
    comp_w = comp_root(s)
    for _ in range(4):
        s2 = CAT_PREFIX.sub("", s)
        s2 = NUM_PREFIX.sub("", s2)
        s2 = CN_TIER.sub("", s2)
        if s2 == s:
            break
        s = s2
    s = SEP.sub("", s).lower()
    s = YEAR.sub("", s)
    if comp_w:
        s = s.replace(comp_w, "")
    return s


def _alias_cores(core):
    """Category-stripped alias cores of a comp-removed core (evolve-20261117-06, dup 8th hole)."""
    out = []
    s = str(core or "")
    for _ in range(3):
        s2 = CAT_PREFIX.sub("", s)
        s2 = NUM_PREFIX.sub("", s2)
        s2 = CN_TIER.sub("", s2)
        if not s2 or s2 == s:
            break
        out.append(s2)
        s = s2
    return out


def _pair_keys(entry):
    """All (comp, year, core) index keys a source entry contributes
    (year participates since evolve-20261116-11)."""
    out = []
    cc = core_name(entry)
    cr = comp_root(entry)
    if cc and len(cc) >= 2:
        out.append((cr or "unknown", year_of(entry), cc))
        # dir names also carry the challenge tail after '__' when the name is `repo__title`: core_name already prefers that tail, and comp comes from the whole string, so one pair covers it.
    return out


def build_index():
    """Fold legacy json + challenges db + legacy dirs + learned cards."""
    pairs = {}
    counts = {"done.json": 0, "challenges": 0, "legacy-dirs": 0,
              "workspace-dirs": 0, "learned-cards": 0}

    def add(entry, src):
        entry = str(entry or "").strip()
        if len(entry) < 3 or entry.lower() in ("none", "nan"):
            return
        for cr, y, cc in _pair_keys(entry):
            pairs.setdefault(SEP_KEY.join((cr, y, cc)), set()).add(src)
        counts[src] = counts.get(src, 0) + 1

    # A. the old timer's dedup json (another TA account, 20-min feed)
    try:
        with open(LEGACY_JSON, encoding="utf-8") as f:
            blob = json.load(f)
        for e in blob.get("done", []):
            add(e, "done.json")
    except (OSError, ValueError):
        pass

    # B. every challenges-table name (solve + learn records)
    try:
        conn = sqlite3.connect(DB_PATH)
        for (n, ) in conn.execute("SELECT name FROM challenges").fetchall():
            add(n, "challenges")
        conn.close()
    except sqlite3.Error:
        pass

    # C. materialized dirs: merged ctf-20min pulls (``...__...`` under
    # ctf-feed) and stray ``...__...`` dirs at the workspace root
    for base, src in ((LEGACY_DIRS, "legacy-dirs"), (WS_ROOT, "workspace-dirs")):
        try:
            names = os.listdir(base)
        except OSError:
            continue
        for n in names:
            if src == "workspace-dirs" and "__" not in n:
                continue                      # only challenge-shaped dirs
            if "__" not in n or not os.path.isdir(os.path.join(base, n)):
                continue
            add(n, src)

    # D. learned card names (minus -NN / -vN-NN chunk suffixes)
    try:
        for fn in os.listdir(LEARNED_DIR):
            if fn.endswith(".json"):
                add(re.sub(r"-(v\d+-)?\d+\.json$", "", fn), "learned-cards")
    except OSError:
        pass

    # E.
    fps = {}
    blobs = {}
    for base in (LEGACY_DIRS, WS_ROOT):
        try:
            names = os.listdir(base)
        except OSError:
            continue
        for n in names:
            if "__" not in n and not re.match(r"^\d{4}-", n):
                continue                      # only challenge-shaped dirs
            full = os.path.join(base, n)
            if not os.path.isdir(full):
                continue
            for fp in dir_fps(full):
                fps.setdefault(fp, {})[n] = True
            for sha in dir_blob_shas(full):
                blobs.setdefault(sha, {})[n] = True

    return {
        "gen": time.time(),
        "fp_schema": FP_SCHEMA,
        "blobs_schema": BLOBS_SCHEMA,
        "pairs_schema": PAIRS_SCHEMA,
        "counts": counts,
        "pairs": {k: sorted(v) for k, v in sorted(pairs.items())},
        "fps": fps,
        "blobs": blobs,
        "writeups_done": {},
    }


def _needs_rebuild(prior, force=False):
    """True when load_index() must rebuild instead of returning the prior on-disk index as-is."""
    if (prior is not None and not force and "fps" in prior
            and prior.get("fp_schema") == FP_SCHEMA
            and "blobs" in prior
            and prior.get("blobs_schema") == BLOBS_SCHEMA
            and prior.get("pairs_schema") == PAIRS_SCHEMA):
        return False
    return True


def load_index(force=False):
    """Return (index, path); build+persist when missing or force=True."""
    prior = None
    try:
        with open(INDEX_PATH, encoding="utf-8") as f:
            prior = json.load(f)
    except (OSError, ValueError):
        prior = None
    if not _needs_rebuild(prior, force):
        return prior, INDEX_PATH
    idx = build_index()
    idx["fp_schema"] = FP_SCHEMA
    if prior is not None:
        idx["writeups_done"] = prior.get("writeups_done") or {}
    try:
        os.makedirs(os.path.dirname(INDEX_PATH), exist_ok=True)
        with open(INDEX_PATH, "w", encoding="utf-8") as f:
            json.dump(idx, f, ensure_ascii=False, indent=1)
    except OSError:
        pass
    return idx, INDEX_PATH


def self_heal_diff(force=False):
    """[evolve-20261117-17] Read-only preview of the load_index() self-heal: computes the would-be rebuilt index IN MEMORY and diffs it against the on-disk prior without writing a single byte anywhere (build_index() only ..."""
    prior = None
    try:
        with open(INDEX_PATH, encoding="utf-8") as f:
            prior = json.load(f)
    except (OSError, ValueError):
        prior = None

    def _sec(prior_sec, new_sec):
        p = set((prior_sec or {}).keys())
        n = set((new_sec or {}).keys())
        return {"prior": len(p), "new": len(n), "added": len(n - p),
                "purged": len(p - n), "kept": len(p & n)}

    if not _needs_rebuild(prior, force):
        return {"will_rebuild": False, "reason": "schemas-current",
                "index_path": INDEX_PATH,
                "fp_schema": FP_SCHEMA, "blobs_schema": BLOBS_SCHEMA,
                "pairs_schema": PAIRS_SCHEMA,
                "fps": _sec((prior or {}).get("fps"),
                            (prior or {}).get("fps")),
                "blobs": _sec((prior or {}).get("blobs"),
                              (prior or {}).get("blobs")),
                "pairs": _sec((prior or {}).get("pairs"),
                              (prior or {}).get("pairs")),
                "writeups_done_carried":
                    len((prior or {}).get("writeups_done") or {})}

    idx = build_index()
    idx["fp_schema"] = FP_SCHEMA
    carried = {}
    if prior is not None:
        carried = prior.get("writeups_done") or {}
        idx["writeups_done"] = carried
    reason = ("missing-index" if prior is None
              else "forced" if force else "schema-drift")
    return {"will_rebuild": True, "reason": reason,
            "index_path": INDEX_PATH,
            "fp_schema_prior": (prior or {}).get("fp_schema"),
            "fp_schema_new": FP_SCHEMA,
            "blobs_schema_prior": (prior or {}).get("blobs_schema"),
            "blobs_schema_new": BLOBS_SCHEMA,
            "pairs_schema_prior": (prior or {}).get("pairs_schema"),
            "pairs_schema_new": PAIRS_SCHEMA,
            "fps": _sec((prior or {}).get("fps"), idx.get("fps")),
            "blobs": _sec((prior or {}).get("blobs"), idx.get("blobs")),
            "pairs": _sec((prior or {}).get("pairs"), idx.get("pairs")),
            "counts": idx.get("counts") or {},
            "writeups_done_carried": len(carried)}


def _save(index, path):
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(index, f, ensure_ascii=False, indent=1)
    except OSError:
        pass


_FUZZY_CACHE = {"pairs": None, "size": -1, "by_comp": {}}


def _pairs_by_comp(idx_pairs):
    """comp_root -> keys of the pairs section, cached per live pairs dict (rebuilt when entries are added)."""
    c = _FUZZY_CACHE
    if c["pairs"] is idx_pairs and c["size"] == len(idx_pairs):
        return c["by_comp"]
    by_comp = {}
    for k in idx_pairs:
        if SEP_KEY in k:
            by_comp.setdefault(k.split(SEP_KEY, 1)[0], []).append(k)
    c["pairs"], c["size"], c["by_comp"] = idx_pairs, len(idx_pairs), by_comp
    return by_comp


def is_dup(index, candidate, whole_repo=False):
    """True when `candidate` (a ledger key, gh title, or folder name) was already processed by any known source."""
    idx_pairs = index.get("pairs") or {}
    reason = ""
    for tok in str(candidate).split():
        if not tok:
            continue
        cc = core_name(tok)
        cr = comp_root(tok)
        y = year_of(tok)
        if not cc or len(cc) < 2:
            continue
        exact_key = SEP_KEY.join(((cr or "unknown"), y, cc))
        if exact_key in idx_pairs:
            return True, "exact(%s <- %s)" % (
                exact_key.replace(SEP_KEY, "/"),
                ",".join(idx_pairs[exact_key]))
        if y:                    # year-carrying candidates still dedup
            legacy_key = SEP_KEY.join(((cr or "unknown"), "", cc))
            if legacy_key in idx_pairs:   # against yearless legacy entries
                return True, "exact(%s <- %s, yearless-legacy)" % (
                    legacy_key.replace(SEP_KEY, "/"),
                    ",".join(idx_pairs[legacy_key]))
        # evolve-20261117-06 (dup 8th hole): whole-repo candidates keep a mid-name category word glued into the core ('cryptomyerrorlearn') because the prefix strips run before comp removal, while index singles hold the clean ...
        if whole_repo and cr:
            for alt in _alias_cores(cc):
                if len(alt) < 3:
                    continue
                alt_key = SEP_KEY.join((cr, y, alt))
                if alt_key in idx_pairs:
                    return True, "exact-alias(%s <- %s)" % (
                        alt_key.replace(SEP_KEY, "/"),
                        ",".join(idx_pairs[alt_key]))
                if y:
                    alt_legacy = SEP_KEY.join((cr, "", alt))
                    if alt_legacy in idx_pairs:
                        return True, \
                            "exact-alias(%s <- %s, yearless-legacy)" % (
                                alt_legacy.replace(SEP_KEY, "/"),
                                ",".join(idx_pairs[alt_legacy]))
        if cr and not whole_repo:
            for k in _pairs_by_comp(idx_pairs).get(cr, ()):
                parts = k.split(SEP_KEY)
                # pairs keys are comp<SEP>year<SEP>core since schema 2;
                # tolerate legacy 2-part keys read from a stale index
                if len(parts) == 3:
                    kyear, old = parts[1], parts[2]
                else:
                    kyear, old = "", parts[-1]
                if not old or len(old) < 3:
                    continue
                if y and kyear and kyear != y:
                    continue        # cross-year: different identity, not a dup
                if old in cc or cc in old:
                    reason = "fuzzy(%s/%s ~ %s, y=%s)" % (cr, old, cc,
                                                          kyear or "-")
                    return True, reason
    return False, ""


def is_dup_dir(index, dirpath, self_name=None):
    """Attachment-fingerprint dedup (dup 4th hole): True when any CONTENT file (lower(name)+md5) of `dirpath` already exists under a different materialized challenge dir in the index."""
    if self_name is None:
        self_name = os.path.basename(os.path.abspath(str(dirpath)))
    idx_fps = index.get("fps") or {}
    if not idx_fps:
        return False, ""
    for fp, fname in dir_fps(dirpath).items():
        owners = idx_fps.get(fp)
        if not owners:
            continue
        other = [o for o in owners if o != self_name]
        if not other:
            continue
        return True, "attach-fp(%s <- %s)" % (fname, ",".join(sorted(other)))
    return False, ""


def note_pull_fp(index, path, chall_dir):
    """Fold a freshly materialized challenge dir's fingerprints into the
    index, so a later re-packaging of the same challenge cannot pass."""
    name = os.path.basename(os.path.abspath(str(chall_dir)))
    for fp in dir_fps(chall_dir):
        index.setdefault("fps", {}).setdefault(fp, {})[name] = True
    _save(index, path)


def is_dup_blobs(index, pairs, self_name=None):
    """Pre-download fingerprint dedup (evolve-20261116-16): `pairs` is an iterable of (name, git_blob_sha, size) exactly as a GitHub contents/ tree listing reports them -- no local content needed."""
    idx_blobs = index.get("blobs") or {}
    if not idx_blobs:
        return False, ""
    for name, sha, size in pairs:
        try:
            if int(size) == 0:
                continue   # empty content: zero identity, mirrors the
                            # registration side (evolve-20261117-14)
            if size and int(size) > FP_MAX_SIZE:
                continue
        except (TypeError, ValueError):
            pass
        if not sha or FP_EXCLUDE.match(str(name or "")):
            continue
        owners = idx_blobs.get(str(sha))
        if not owners:
            continue
        other = [o for o in owners if o != self_name]
        if other:
            return True, "blob-fp(%s <- %s)" % (name, ",".join(sorted(other)))
    return False, ""


def note_pull_blobs(index, path, chall_dir):
    """Fold a freshly materialized challenge dir's git blob SHAs into the index, so a later re-publication of the same content precheck-hits pre-download instead of burning a full attachment download."""
    name = os.path.basename(os.path.abspath(str(chall_dir)))
    for sha in dir_blob_shas(chall_dir):
        index.setdefault("blobs", {}).setdefault(sha, {})[name] = True
    _save(index, path)


def note_learned(index, path, name, md5):
    """Record a learned writeup so future learn calls with the same content
    skip, and bench-pull never re-pulls this challenge."""
    try:
        index.setdefault("writeups_done", {})[name] = md5
    except TypeError:
        pass
    for cr, y, cc in _pair_keys(name):
        index.setdefault("pairs", {}) \
             .setdefault(SEP_KEY.join((cr, y, cc)), ["dedup.note"])
    _save(index, path)


def md5_text(text):
    return hashlib.md5(text.encode("utf-8", "replace")).hexdigest()
