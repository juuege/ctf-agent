"""Writeup learner: turn a writeup (markdown/text) into reusable assets.

Outputs:
   1. skill card JSON  -> skills/learned/<name>[-vN]-NN.json
      (technique, when_to_use, category, key commands, signals, failure paths,
       structured tags 识别信号/陷阱类型/可迁移模式/变体预测; versioned, never
       overwrites old cards)
   2. checkpoint list  -> stored in SQLite against the challenge name, so a
      future deep run on the same/similar challenge can score partial progress
      (DeepRed-style partial credit, arXiv 2604.19354).

The SKILL.md writeup template (references/ctfpilot-rsi.md §2) is parsed
structurally: 题型/题面特征/解题路径/有效技术/失败路径/适用限制/未测试/标签/可固化性
all land in the card and in the lesson row. Before this, only regex keyword
matching happened and every template field was silently dropped.

[evolve-20261116-21] structured-tag technique matcher: when a writeup
states its techniques in structured form (核心技术链 / 可迁移模式 fields,
or a pure-form 七维标签/标签 tag line), those author-curated tags ARE the
techniques verbatim and the stated category tokens (题型 field, tagline
first token) adjudicate the category. Whole-text TECH_PATTERNS voting is
only the no-structure fallback. Live RED: 0603-MatCipher keyword-voted
category=misc via an engineering-note 修复 and renamed known-plaintext
into a zip-password card while its real hill-cipher / mod-257 Gauss stack
had no patterns at all (rsi-064 known_side_effect, closed here).

[evolve-20261201-01] TAXONOMY (领域→题型两级体系, data-driven): the
historically hard-coded CAT_MAP / TECH_PATTERNS moved out into
engine/taxonomy.json -- the ONE source for domains, categories, aliases,
routing regexes. Adding a domain (数据安全/AI安全/...) or a 题型 is now a
data-file edit, zero engine code (docs/KNOWLEDGE-OPS.md). The built-in
tables below stay ONLY as the fail-safe fallback when taxonomy.json is
missing/corrupt, so a broken file degrades to legacy behavior instead of
killing the engine; `taxonomy audit` reports that state loudly.
"""
import json
import os
import re
import time

TECH_PATTERNS = [
    (r"\brsa\b|质数|private key|modulus|公钥|私钥", "crypto", "RSA modulus/factoring analysis"),
    (r"sm4|gmssl|国密|商用密码", "crypto",
     "SM4-CBC decryption (GM cipher; extract key/iv schedule from challenge script)"),
    (r"\blcg\b|线性同余|高\s*32\s*位|截断\s*lcg|state\s*>>",
     "crypto",
     "truncated LCG state recovery (affine-model + native low-32 enumeration)"),
    (r"z3|satisfiability|约束求解|solve\(", "crypto", "constraint solving with z3"),
    (r"\biq\b|complex64|bpsk|qpsk|mfsk|ofdm|sps\s*=|cfo|载波偏置|解调|调制识别|viterbi|维特比|卷积码|constellation|星座", "misc", "IQ signal demodulation (BPSK/MFSK, self-describing bootstrap, Viterbi)"),
    (r"sql\s*inject|union\s*select|information_schema", "web", "SQL injection (union-based)"),
    (r"xss|<script", "web", "XSS payload crafting"),
    (r"ssrf|gopher://|dict://", "web", "SSRF scheme abuse"),
    (r"deserial|pickle|unserialize|phar", "web", "insecure deserialization"),
    (r"\brop\b|ret2|stack\s*overflow|gadget", "pwn", "ROP / ret2* chain"),
    (r"format\s*string|%p|printf", "pwn", "format string leak"),
    (r"heap|tcache|fastbin|double\s*free", "pwn", "heap exploitation (glibc bins)"),
    (r"ghidra|\bida\b|decompil| pseudocode ", "reverse", "static decompilation review"),
    (r"upx|unpack|esp\b", "reverse", "unpacking packed binary"),
    (r"steg(hide|solve|solved)?\b|lsb|隐写", "forensics", "steganography extraction"),
    (r"wireshark|pcap|tshark|流量", "forensics", "pcap traffic analysis"),
    (r"volatility|mem(map|dump)|内存取证", "forensics", "memory forensics"),
    (r"foremost|binwalk|文件分离|修复", "misc", "file carving / repair"),
    (r"aes.{0,4}(cbc|128|192|256)|硬编码.{0,8}(key|密钥|aes)|hardcoded.?key|嵌入式.?key", "crypto", "AES CBC decryption with extracted hardcoded key (ECB/CBC0/CBC-IV-prefix triage)"),
    (r"squashfs|unsquash|固件|firmware", "reverse", "firmware unpacking (layer peel gzip->squashfs, stdlib superblock walk)"),
    (r"zip(密码|password)|crc(32)?\s*(碰撞|collid)|known.?plaintext", "misc", "archive password recovery / crc collision"),
    (r"base\s*(45|58|62|91|92)\b|编码链|嵌套编码", "misc",
     "multi-layer base-N encoding chain (distinct-symbol count triage; "
     "base92/a85/base62/base58/base45 variants)"),
    (r"mz.{0,3}xor|循环\s*xor|循环密钥|repeating.?key", "misc",
     "cyclic-XOR PE key recovery (MZ known-plaintext + zero-run cycle leak)"),
    (r"lzma|format_alone|lzmadecompressor", "misc",
     "LZMA-alone blob unpacking (BE size field, SDK no-EOS semantics, "
     "max_length truncation)"),
    (r"py2exe|pythonscript|pupyimporter", "misc",
     "py2exe bundle triage (PYTHONSCRIPT second blob, BE namelen/datalen "
     "entry table)"),
    (r"pupy\b|launcher_args|--hosts", "misc",
     "Pupy RAT C2 extraction (launcher_args --hosts IP:PORT; offline "
     "bundle, no live C2)"),
]
# ↑ 仅为 taxonomy.json 缺失/损坏时的 fail-safe 兜底（见模块头注释）；
# 生产路由唯一源是 engine/taxonomy.json。

# ---------------------------------------------------------------- taxonomy
# 领域→题型两级体系（evolve-20261201-01）：所有领域/题型/别名/路由正则从
# engine/taxonomy.json 加载（唯一源）。新增领域 = 改数据文件，零代码改动。
# 內置表 CAT_MAP/_BUILTIN 仅是文件缺失时的降级路径，audit 会标红。

def _taxonomy_path():
    return os.path.join(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))), "taxonomy.json")

_TAX_CACHE = None


def load_taxonomy(force=False):
    """Load engine/taxonomy.json. Returns (tax, error) -- tax is None on
    missing/corrupt file (error holds the reason; callers fall back to the
    built-in legacy tables so a broken file degrades instead of crashing)."""
    global _TAX_CACHE
    if _TAX_CACHE is not None and not force:
        return _TAX_CACHE
    tax, err = None, None
    try:
        with open(_taxonomy_path(), "r", encoding="utf-8") as f:
            tax = json.load(f)
        if not isinstance(tax.get("domains"), dict) or not tax["domains"]:
            tax, err = None, "taxonomy.json has no domains"
    except OSError as e:
        err = "taxonomy.json unreadable: %s" % e
    except ValueError as e:
        err = "taxonomy.json invalid JSON: %s" % e
    _TAX_CACHE = (tax, err)
    return _TAX_CACHE


def _compile_taxonomy(tax):
    """Flatten taxonomy into lookup structures:
    cat_map      -- category id + all aliases (zh/en) -> category id
    tech_pats    -- [(compiled_regex, category, technique)] (IGNORECASE applied
                    at match sites stays the caller's job, same as legacy)
    domain_of    -- category id -> domain id
    domain_alias -- domain id + label aliases -> domain id
    """
    cat_map, tech_pats, domain_of, domain_alias = {}, [], {}, {}
    for dom_id, dom in (tax.get("domains") or {}).items():
        domain_alias[dom_id.lower()] = dom_id
        for k in ("label", ):
            lab = dom.get(k) or {}
            for lv in (lab.get("zh"), lab.get("en")):
                if lv:
                    domain_alias[str(lv).strip().lower()] = dom_id
        cats = dom.get("categories") or {}
        for cat_id, cat in cats.items():
            domain_of[cat_id] = dom_id
            cat_map[cat_id.lower()] = cat_id
            lab = cat.get("label") or {}
            # label（zh/en 全称）本身也入别名表：题型声明可用全称/英文 label
            for lv in (lab.get("zh"), lab.get("en")):
                if lv:
                    cat_map[str(lv).strip().lower()] = cat_id
            for a in (cat.get("aliases") or []):
                a = str(a).strip().lower()
                if a:
                    cat_map[a] = cat_id
            for p in (cat.get("patterns") or []):
                try:
                    rx = re.compile(p["re"])
                except re.error:
                    continue  # audit reports this; matching skips the bad rule
                tech_pats.append((rx.pattern, cat_id, p.get("tech", cat_id)))
    return cat_map, tech_pats, domain_of, domain_alias


def taxonomy_def():
    """Resolve the ACTIVE routing tables: taxonomy.json when present, else
    the legacy built-ins. Returns dict with cat_map/tech_patterns/domain_of/
    domain_alias/tax(原文)/fallback(bool)。"""
    tax, err = load_taxonomy()
    if tax is not None:
        cat_map, tech_pats, domain_of, domain_alias = _compile_taxonomy(tax)
        if cat_map:
            return {"tax": tax, "cat_map": cat_map, "tech_patterns": tech_pats,
                    "domain_of": domain_of, "domain_alias": domain_alias,
                    "fallback": False, "error": None}
    return {"tax": None, "cat_map": dict(_BUILTIN_CAT_MAP),
            "tech_patterns": list(TECH_PATTERNS), "domain_of": {},
            "domain_alias": {"ctf": "ctf"}, "fallback": True, "error": err}


def domain_of_category(category):
    """Reverse-lookup: category id -> domain id (None when unknown)."""
    return taxonomy_def()["domain_of"].get(category)


def resolve_stated_category(raw):
    """Author-STATED category string -> taxonomy category id. Accepts:
      - bare id or any alias  ("crypto", "逆向", "脱敏")
      - domain-qualified form ("data-sec/desensitization", "数据安全/数据分类分级",
        "CTF/web") -- the domain part must OWN the category, else the whole
        statement falls back to plain lookup (domain treated as unknown).
    Returns None when nothing matches (caller keeps its next source)."""
    if not raw:
        return None
    td = taxonomy_def()
    cat_map = td["cat_map"]
    s = str(raw).strip().lower()
    hit = cat_map.get(s)
    if hit:
        return hit
    if "/" in s:
        dom_part, cat_part = s.split("/", 1)
        dom_part = dom_part.strip()
        cat_part = cat_part.strip()
        dom_id = td["domain_alias"].get(dom_part)
        if dom_id is not None:
            hit = cat_map.get(cat_part)
            if hit and td["domain_of"].get(hit) == dom_id:
                return hit
    for k, v in cat_map.items():
        if s.startswith(k) and "/" not in k:
            return v
    return None

CODE_BLOCK = re.compile(r"```[a-zA-Z]*\n(.*?)```", re.DOTALL)
CMD_LINE = re.compile(r"^\s*(?:\$|>|#)?\s*([a-z][\w.\-]*(?:\s+[^\n]*)?)$",
                      re.MULTILINE)
STEP_LINE = re.compile(r"^\s*(?:step|步骤)\s*[:：]?\s*(.+)$", re.MULTILINE | re.IGNORECASE)
HEADING = re.compile(r"^#{1,4}\s+(.+)$", re.MULTILINE)

# Writeup label formats supported (SOTA ingestion, 2026-11):
#   A. SKILL.md template:   "- 题面特征: ..." / "标签: 识别信号=...；陷阱类型=..."
#   B. "## 标签" colon style:      "- 识别信号: ..." "- 核心技术链: ..."
#   C. "## 标签（七维）" numbered: "1. 题型: ..." "3. 识别信号: ..."
FIELD_ALIASES = [
    ("题型", "题型"),
    ("分类", "题型"),
    ("题目", "题目"),
    (r"载体(?:\s*/\s*格式)?", "载体"),
    (r"识别信号|题面特征|样本特征", "识别信号"),
    (r"核心技术链|技术链|解题路径", "核心技术链"),
    ("有效技术", "有效技术"),
    (r"陷阱(?:类型)?", "陷阱类型"),
    (r"可迁移(?:模式)?", "可迁移模式"),
    (r"变体(?:预测)?", "变体预测"),
    (r"失败原因(?:\s*/\s*边界)?|失败路径", "失败原因"),
    ("适用限制", "适用限制"),
    ("未测试", "未测试"),
    ("可固化性", "可固化性"),
    (r"结果|判定", "结果"),
    ("[Ff][Ll][Aa][Gg]", "flag"),
]
FIELD_RE = re.compile(
    r"^[ \t]*(?:[-*•]\s*)?(?:\*\*)?(?:\d+[.、)]\s*)?(%s)(?:\*\*)?\s*[:：]\s*(.+?)\s*$" %
    "|".join(a for a, _ in FIELD_ALIASES),
    re.MULTILINE)
SECTION_RE = re.compile(
    r"^#{1,4}\s*(一得|失败原因(?:\s*/\s*边界)?|题解学习(?:要点)?|样本特征|尝试路径"
    r"|核心技术链|技术链|有效技术|可迁移(?:模式)?|识别信号|信号|陷阱(?:类型)?)[^\n]*$\n(.+?)(?=\n#{1,4}\s|\Z)",
    re.MULTILINE | re.DOTALL)
TAG_KV_RE = re.compile(r"(识别信号|陷阱类型|可迁移模式|变体预测)\s*[=＝]\s*([^；;]+)")

# [evolve-20261116-21] pure-form tag line: a 七维标签/标签 section whose
# content is a bare separator-joined tag list ("crypto / hill-cipher / ...",
# "`pwn` `seccomp-ORW` ...", "wxapkg、wasm-reverse、..."). Label-block forms
# ("题型=...；信号=...", "1. 题型: ... | 2. 载体: ...") are NOT tag lines:
# a LEADING 标签 label declares the tag list value ("- **标签**: reverse, ..."),
# a LEADING 题型/类型/分类/类别 label declares the category (value first
# token), and any other packed label line is skipped whole.
TAGLINE_RE = re.compile(
    r"^#{1,4}\s*(?:七维)?标签(?:（[^）]{0,8}）)?[^\n]*$\n(.+?)(?=\n#{1,4}\s|\Z)",
    re.MULTILINE | re.DOTALL)
_TAGLINE_LABEL_RE = re.compile(
    r"^[-*•\d.、)）\s]*(?:\*\*)?\s*(核心技术链|标签|技术链|有效技术|复用点|复用|技术|"
    r"题型|类型|分类|类别)\s*(?:\*\*)?\s*[:：=＝]?\s*(.*)$")
_TAG_DECL_LABELS = ("题型", "类型", "分类", "类别")
_TAG_LABEL_BLOCK_RE = re.compile(
    r"(?:识别信号|信号|陷阱类型?|可迁移模式|变体预测?|"
    r"失败(?:原因|点)?|适用限制|工具|难度|输入|耗时分布|固化候选?|"
    r"载体|结果|赛事)[:：=＝]")
# leading label words on a leaked item (defense in depth)
_LABEL_PREFIX_RE = re.compile(
    r"^(?:[-*•\d.、)）]+\s*)?(?:\*\*)?\s*(?:题型|分类|类别|类型|标签|技术链?|"
    r"陷阱类型?|识别信号|信号|工具|难度|变体预测?|固化候选?|载体|输入|"
    r"失败(?:点|原因)?|复用点|赛事|结果|耗时分布)\s*(?:\*\*)?\s*[:：=＝]?\s*")
_TAG_STOPWORDS = {"无", "略", "none", "n/a", "-", "—", "待补", "暂无", "todo"}


def _split_tags(s):
    """Bracket-aware tag/chain splitter [evolve-20261116-21].

    Explicit connectors (、，,；;·｜→⇒ and backtick boundaries) split at
    depth 0; ASCII / and | only split when whitespace-flanked (keeps
    fastjson-1.2.83, 源码命令行/频谱图, 类污染/原型链污染 intact); anything
    inside ()（）[]［］「」『』“” is protected ("safe-linking混淆(G=0x9e37…,seed=…)"
    stays one item).
    """
    s = s.replace("->", "→")
    parts, buf, depth, i, n = [], [], 0, 0, len(s)
    open_ch, close_ch = '([{（［「『“"', ')]}）］」』”"'
    always = "、，,；;·｜→⇒`"
    while i < n:
        c = s[i]
        if c in open_ch:
            depth += 1
            buf.append(c)
        elif c in close_ch:
            depth = max(0, depth - 1)
            buf.append(c)
        elif depth == 0:
            if c in always:
                parts.append("".join(buf))
                buf = []
            elif c in "/|" and ((i == 0 or s[i - 1].isspace())
                                 and (i + 1 >= n or s[i + 1].isspace())):
                parts.append("".join(buf))
                buf = []
            else:
                buf.append(c)
        else:
            buf.append(c)
        i += 1
    parts.append("".join(buf))
    return parts


def _clean(v):
    return re.sub(r"[*`]+", "", (v or "")).strip()

CAT_MAP = {"misc": "misc", "crypto": "crypto", "web": "web", "pwn": "pwn",
           "reverse": "reverse", "forensics": "forensics", "osint": "osint",
           "杂项": "misc", "密码": "crypto", "密码学": "crypto", "逆向": "reverse",
           "取证": "forensics", "流量": "forensics", "隐写": "forensics",
           "信号": "misc"}
# ↑ 內置降级表（taxonomy.json 缺失时用）；生产表由 taxonomy.json 动态构建。
_BUILTIN_CAT_MAP = dict(CAT_MAP)


def _safe_filename(name):
    return re.sub(r'[<>:"/\\|?*]', "_", name).strip() or "writeup"


def parse_writeup(text):
    # --- structured fields: four label formats (A/B/C/D above) ---
    # D (循环任务报告) packs several fields per line separated by the
    # full-width bar ｜ and bolds labels: "- **分类**：Reverse ｜ **结果**：NOT SOLVED"
    norm = text.replace("｜", "\n")
    fields = {}
    for m in FIELD_RE.finditer(norm):
        raw = m.group(1)
        for pat, cname in FIELD_ALIASES:
            if re.fullmatch(pat, raw):
                fields[cname] = _clean(m.group(2))
                break
    # --- section blocks without labels (一得 / 失败原因 / 样本特征 / 尝试路径) ---
    for m in SECTION_RE.finditer(text):
        head = m.group(1)
        # 段落标题 → 字段映射（含 ## 核心技术链/有效技术/可迁移模式/识别信号/陷阱，
        # 让 ## Section 格式的 writeup 也能抽出 technique/card，而不只认行内 label: value）。
        if head.startswith("核心技术链") or head.startswith("技术链"):
            key = "核心技术链"
        elif head.startswith("有效技术"):
            key = "有效技术"
        elif head.startswith("可迁移"):
            key = "可迁移模式"
        elif head.startswith("识别信号") or head.startswith("信号"):
            key = "识别信号"
        elif head.startswith("陷阱"):
            key = "陷阱类型"
        elif head.startswith("失败"):
            key = "失败原因"
        elif head.startswith("样本"):
            key = "识别信号"
        elif head.startswith("尝试"):
            key = "尝试路径"
        elif head == "一得":
            key = "一得"
        else:
            key = "题解要点"
        if key not in fields:
            lines = []
            for l in m.group(2).splitlines():
                l = l.strip()
                if not l or l.startswith("#"):
                    continue
                if l.startswith("|"):
                    cells = [c.strip() for c in l.strip("|").split("|")]
                    cells = [c for c in cells
                             if c and not set(c) <= {"-", ":", " "}]
                    if cells:
                        lines.append("：".join(cells))
                else:
                    lines.append(_clean(re.sub(r"^[\s\-*•\d.、)]+", "", l)))
            fields[key] = "；".join(lines)[:400]
    # --- equals-style tags (format A) + colon/numbered fields fill-in ---
    tags = {}
    for kv in TAG_KV_RE.finditer(text):
        tags[kv.group(1)] = _clean(kv.group(2))
    for k in ("识别信号", "陷阱类型", "可迁移模式", "变体预测"):
        if not tags.get(k) and fields.get(k):
            tags[k] = fields[k]

    # --- [evolve-20261116-21] pure-form tag line (七维标签/标签 section) ---
    # Line grammar inside a 标签 section:
    #   - 标签/技术/技术链/核心技术链/有效技术/复用点 label -> its value
    #     IS the tag list (first ；-segment lifted as the tag line)
    #   - 题型/类型/分类/类别 label -> its value declares the category
    #     (first token); not a technique list
    #   - other packed label lines (识别信号=..., 赛事=...) -> skipped whole
    #   - bare separator-joined line -> the tag line itself, but ONLY in a
    #     section with no label lines at all (a continuation line of a
    #     label block is never a tag line, cf. 2235 「hint=x leak)
    tagline = ""
    label_declared_cat = None
    for m in TAGLINE_RE.finditer(norm):
        raw_lines = [l for l in m.group(1).splitlines() if l.strip()]
        has_label_line = any(
            _TAGLINE_LABEL_RE.match(l.strip()) or _TAG_LABEL_BLOCK_RE.search(l)
            for l in raw_lines)
        for l in raw_lines:
            l = l.strip()
            # ；/｜-packed label one-liners ("题型=...；技术链=...；工具=...")
            # split into per-label sub-lines so each label reaches the grammar;
            # decl/packed lines also split on " | " (0554 赛事=... | 题型=...),
            # value lines keep " | " (it is a tag separator inside tag lists)
            lm0 = _TAGLINE_LABEL_RE.match(l)
            if lm0 and lm0.group(1) in ("标签", "技术", "技术链", "核心技术链",
                                        "有效技术", "复用点", "复用"):
                sub_lines = re.split(r"[；;｜]", l)
            elif lm0 or _TAG_LABEL_BLOCK_RE.search(l):
                sub_lines = re.split(r"[；;｜]|\s\|\s", l)
            else:
                sub_lines = [l]
            for sl in sub_lines:
                sl = sl.strip()
                if not sl:
                    continue
                lm = _TAGLINE_LABEL_RE.match(sl)
                if lm and lm.group(2).strip():
                    val = re.split(r"[；;｜]", lm.group(2))[0]
                    val = _clean(val).strip().strip("|/·").strip()
                    if lm.group(1) in _TAG_DECL_LABELS:
                        if label_declared_cat is None and val:
                            probe = re.split(r"[/|·,，、\s(（]", val.strip())[0]
                            probe = _clean(probe).strip().lstrip("#*-").strip().lower()
                            if probe:
                                label_declared_cat = resolve_stated_category(val)
                    elif val and not tagline:
                        tagline = val
                elif _TAG_LABEL_BLOCK_RE.search(sl):
                    continue
                elif not has_label_line and not tagline:
                    cand = _clean(sl).strip().strip("|/·").strip()
                    if cand:
                        tagline = cand
        if tagline:
            break
    # --- [evolve-20261116-21] structured-tag technique matcher ---
    # Author-stated sources (核心技术链 / 可迁移模式 / tag line) ARE the
    # technique names; whole-text TECH_PATTERNS stays the no-structure
    # fallback. Structured sources stay single-line (a tag value captured
    # across lines must not drag following prose in, cf. 0126 - 一得 leak)
    chain_src = ((fields.get("核心技术链", "") or "").splitlines() or [""])[0]
    trans_src = (((fields.get("可迁移模式", "") or tags.get("可迁移模式", ""))
                  or "").splitlines() or [""])[0]
    structured_items = []
    _seen_items = set()
    for src in (chain_src, trans_src, tagline):
        if not src:
            continue
        pieces = _split_tags(src)
        if src is tagline and len(pieces) == 1 and " " in pieces[0]:
            # separator-free tag line ("reverse pe-coff mingw ...")
            pieces = pieces[0].split()
        for part in pieces:
            part = _LABEL_PREFIX_RE.sub("", _clean(part)).strip()
            part = part.strip("|/·#*-").strip()
            low = part.lower()
            if len(part) < 3 or low in _TAG_STOPWORDS \
                    or low in taxonomy_def()["cat_map"]:
                continue  # too short / stopword / bare category token
            if not re.search(r"\w", part):
                continue
            if low in _seen_items:
                continue
            _seen_items.add(low)
            structured_items.append(part)

    _td = taxonomy_def()
    kw_hits = [(cat, name) for pat, cat, name in _td["tech_patterns"]
               if re.search(pat, text, re.IGNORECASE)]
    techniques = []
    technique_source = "keyword-vote"
    if structured_items:
        technique_source = "structured"
        techniques = [[None, it[:80]] for it in structured_items[:8]]
    else:
        techniques = [[cat, name] for cat, name in kw_hits]

    commands = []
    for block in CODE_BLOCK.findall(text):
        for line in block.splitlines():
            line = line.strip()
            if line and not line.startswith("#") and not line.startswith("import") \
                    and "print" not in line[:6]:
                commands.append(line)
    commands = commands[:20]

    steps = [m.group(1).strip() for m in STEP_LINE.finditer(text)]
    headings = [m.group(1).strip() for m in HEADING.finditer(text)]
    if not steps:
        steps = [h for h in headings if len(h) < 120][:10]

    # Category: author-STATED sources first -- 题型 field, then a leading
    # 题型/类型/分类/类别 label line ("题型=misc(ICS 取证)"), then the pure
    # tag line's stated category tokens (first token, else any bare
    # category token, e.g. "wxapkg、...、reverse、..."), then the title
    # paren. Only below that does inference start (flagged).
    # [evolve-20261116-21] inference keeps the proven whole-text keyword
    # vote -- no new vote heuristic rides along with this change.
    tagline_stated_cat = None
    if tagline:
        toks = [_clean(p).strip().lstrip("#*-").strip().lower()
                for p in _split_tags(tagline)]
        toks = [t for t in toks if t]
        if toks:
            probe = re.split(r"[/|·,，、\s(（]", toks[0])[0]
            tagline_stated_cat = (resolve_stated_category(probe)
                                  or resolve_stated_category(toks[0]))
        if tagline_stated_cat is None:
            for t in toks:
                r = resolve_stated_category(t)
                if r:
                    tagline_stated_cat = r
                    break
    title = fields.get("题目", "")
    name = re.split(r"[（(]", title)[0].strip() if title else ""
    category = None
    category_inferred = False
    domain_of_cat = None
    if fields.get("题型"):
        first = re.split(r"[/／,,\s]+", fields["题型"])[0].strip().lower()
        category = resolve_stated_category(fields["题型"]) \
            or resolve_stated_category(first)
    if category is None and label_declared_cat:
        category = label_declared_cat
    if category is None and tagline_stated_cat:
        category = tagline_stated_cat
    if category is None and title:
        pm = re.search(r"[（(]([A-Za-z]+)[）)]", title)
        if pm:
            category = resolve_stated_category(pm.group(1).lower())
    if category is None:
        # fallback: inference -- flag it so the audit and recall consumers
        # know this category was inferred, not stated.
        category_inferred = True
        cats = {}
        for cat, _n in kw_hits:
            cats[cat] = cats.get(cat, 0) + 1
        if cats:
            category = max(cats, key=cats.get)
        else:
            low = text.lower()
            category = ("crypto" if any(k in low for k in ("rsa", "aes", "密码"))
                        else "web" if any(k in low for k in ("sql", "xss", "ssrf"))
                        else "pwn" if any(k in low for k in ("pwn", "rop", "栈"))
                        else "reverse" if any(k in low for k in ("ida", "ghidra", "逆向"))
                        else "forensics" if any(k in low for k in ("流量", "pcap", "隐写"))
                        else "misc")

    # backfill: structured techniques all belong to the writeup's category
    for t in techniques:
        if t[0] is None:
            t[0] = category
    techniques = [(c, n) for c, n in techniques]
    domain_of_cat = domain_of_category(category)

    # outcome: 结果/判定 + flag fields
    res = fields.get("结果", "")
    flagv = _clean(fields.get("flag", ""))
    solved = None
    lowres = res.lower()
    if "solved" in lowres and "not" not in lowres and "未" not in res:
        solved = True
    elif ("未解出" in res) or ("not solved" in lowres):
        solved = False
    if flagv and flagv[:1] not in ("无", "未", "-", "—"):
        solved = True

    return {"category": category, "domain": domain_of_cat,
            "taxonomy_fallback": _td["fallback"],
            "techniques": techniques,
            "technique_source": technique_source,
            "commands": commands, "steps": steps, "headings": headings,
            "fields": fields, "tags": tags,
            "signals": fields.get("识别信号", ""),
            "effective": fields.get("有效技术", ""),
            "failure_paths": fields.get("失败原因", ""),
            "limits": fields.get("适用限制", ""),
            "untested": fields.get("未测试", ""),
            "fixable": fields.get("可固化性", ""),
            "chain": fields.get("核心技术链", ""),
            "pitfalls": fields.get("陷阱类型", ""),
            "transferable": fields.get("可迁移模式", ""),
            "variants": fields.get("变体预测", ""),
            "carrier": fields.get("载体", ""),
            "gain": fields.get("一得", ""),
            "notes": fields.get("题解要点", ""),
            "attempts": fields.get("尝试路径", ""),
            "title": title, "name": name, "solved": solved, "flag_value": flagv,
            "category_inferred": category_inferred}


def _next_version(out_dir, safe):
    """Version bump: never overwrite an existing card (旧记录不删), stale
    cards are superseded by created_at at load time."""
    v = 1
    for fn in os.listdir(out_dir):
        m = re.match(re.escape(safe) + r"(?:-v(\d+))?-_?\d{0,3}-?\d{2}\.json$", fn)
        if m:
            if m.group(1):
                v = max(v, int(m.group(1)) + 1)
            else:
                v = max(v, 2)
    return v


def save_skill_card(name, parsed, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    safe = _safe_filename(name)
    version = _next_version(out_dir, safe)
    now = time.time()
    cards = []
    for cat, tech in parsed["techniques"][:6]:
        cards.append({
            "name": name,
            "category": cat,
            "technique": tech,
            "when_to_use": (parsed.get("signals")
                            or "challenge looks like %s; recall from writeup '%s'" % (cat, name)),
            "commands": parsed["commands"][:10],
            "signals": parsed.get("signals", ""),
            "effective": parsed.get("effective", ""),
            "failure_paths": parsed.get("failure_paths", ""),
            "limits": parsed.get("limits", ""),
            "untested": parsed.get("untested", ""),
            "tags": parsed.get("tags", {}),
            "fixable": parsed.get("fixable", ""),
            "version": version,
            "created_at": now,
        })
    paths = []
    for i, card in enumerate(cards):
        if version == 1:
            fn = "%s-%02d.json" % (safe, i)
        else:
            fn = "%s-v%d-%02d.json" % (safe, version, i)
        path = os.path.join(out_dir, fn)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(card, f, ensure_ascii=False, indent=2)
        paths.append(path)
    return paths
