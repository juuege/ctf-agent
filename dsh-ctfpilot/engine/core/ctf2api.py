"""CTF2 (dasctf.com) 开放平台 REST 客户端 —— 让解题框架直接调用赛事平台接口。

设计口径（与 ghsource.py 一致）：这是引擎自身的出网能力，不走沙箱命令通道
（沙箱只拦 shell 命令里的 curl/wget/http，引擎进程内的 urllib 出网是既有一等
能力，如 bench-pull 的 GitHub API）。因此网络访问是**受控的、schema 校验的**：
HTTP 方法白名单 + 路径白名单字符 + token 只从环境变量/配置读、绝不落日志。

契约（用户给定）：
  - REST 基础地址：https://ctf2.dasctf.com/api/open/v1/user
  - 鉴权：请求头 Authorization: Bearer $CTF2_AGENT_TOKEN
  - 示例：GET /user/agent/me/  ->  https://ctf2.dasctf.com/api/open/v1/user/agent/me/

配置来源（优先级从高到低）：
  1. config.json 的 ctf2 段（base_url / token_env / timeout_s / max_response_chars）
  2. 环境变量 CTF2_API_BASE / CTF2_AGENT_TOKEN（token_env 默认即 CTF2_AGENT_TOKEN）

安全红线：
  - token 不进日志、不进错误串、不进轨迹库；任何异常只报"鉴权失败/网络失败"，
    不回显 token 或响应头里的敏感字段。
  - 响应体按 max_response_chars 截断，避免把整页赛事数据灌进模型上下文。
"""
import json
import os
import urllib.error
import urllib.parse
import urllib.request

# 默认契约（与用户给定一致）。
DEFAULT_BASE_URL = "https://ctf2.dasctf.com/api/open/v1/user"
DEFAULT_TOKEN_ENV = "CTF2_AGENT_TOKEN"
DEFAULT_TIMEOUT_S = 30
DEFAULT_MAX_RESPONSE_CHARS = 20000

# HTTP 方法白名单：只放行 REST 常用动词，杜绝任意方法注入。
ALLOWED_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")

# 路径安全：只允许字母/数字/斜杠/下划线/连字符/点/波浪号，挡掉空格、引号、
# 分号、反斜杠等可能引发拼接注入的字符；禁止绝对 URL（防 SSRF 到任意主机）。
import re as _re
_SAFE_PATH_RE = _re.compile(r"^[A-Za-z0-9_\-./~]+$")
_MAX_PATH_LEN = 512


class Ctf2Error(Exception):
    """CTF2 API 调用失败。message 已脱敏（不带 token / 响应敏感头）。"""

    def __init__(self, kind, message, status=None, body=""):
        super().__init__("%s: %s" % (kind, message))
        self.kind = kind          # auth|network|http|schema|config
        self.message = message    # 脱敏后的错误文本（调用方保证不含 token）
        self.status = status      # HTTP 状态码（网络/配置错误时为 None）
        self.body = body         # 截断后的响应体（脱敏后）


def _resolve(base_url, token_env, timeout_s, max_chars, cfg):
    """从配置/环境解析连接参数。返回 (base_url, token, timeout_s, max_chars)。"""
    base = (base_url or cfg.get("base_url") or DEFAULT_BASE_URL).rstrip("/")
    env_name = token_env or cfg.get("token_env") or DEFAULT_TOKEN_ENV
    token = os.environ.get(env_name) or cfg.get("token") or ""
    if not token:
        raise Ctf2Error(
            "config",
            "no CTF2 agent token: set env %s or config ctf2.token" % env_name,
        )
    try:
        timeout_s = int(timeout_s or cfg.get("timeout_s") or DEFAULT_TIMEOUT_S)
    except (TypeError, ValueError):
        timeout_s = DEFAULT_TIMEOUT_S
    try:
        max_chars = int(max_chars or cfg.get("max_response_chars")
                        or DEFAULT_MAX_RESPONSE_CHARS)
    except (TypeError, ValueError):
        max_chars = DEFAULT_MAX_RESPONSE_CHARS
    return base, token, max(1, timeout_s), max(1, max_chars)


def _validate_path(path):
    """路径白名单校验。返回规整后的相对路径（以 / 开头，保留用户给的尾斜杠）。

    CTF2 开放平台是 DRF 风格路由：尾斜杠有语义（/agent/me 与 /agent/me/ 是
    两条路由，前者 404、后者 401），故**不**剥离尾斜杠——只规整前导斜杠与
    内部重复斜杠。"""
    p = (path or "").strip()
    if not p:
        raise Ctf2Error("schema", "empty path")
    if len(p) > _MAX_PATH_LEN:
        raise Ctf2Error("schema", "path too long (max %d)" % _MAX_PATH_LEN)
    if not _SAFE_PATH_RE.match(p):
        raise Ctf2Error(
            "schema",
            "path has disallowed characters (only A-Za-z0-9 _ - . / ~ allowed)",
        )
    if ".." in p.split("/"):
        raise Ctf2Error("schema", "path must not contain '..' segments")
    if p.startswith("http://") or p.startswith("https://"):
        raise Ctf2Error("schema", "path must be relative, not an absolute URL")
    # 规整前导斜杠为单个 /，内部重复斜杠折叠，尾斜杠原样保留（DRF 路由语义）
    p = "/" + p.lstrip("/")
    while "//" in p:
        p = p.replace("//", "/")
    return p


def request(method, path, cfg=None, base_url=None, token_env=None,
            timeout_s=None, max_chars=None, body=None, params=None,
            token=None):
    """发起一次带 Bearer 鉴权的 CTF2 REST 请求。

    参数：
      method : HTTP 动词（白名单内）
      path   : 相对路径，如 /agent/me/（自动拼在 base_url 之后）
      body   : dict/list -> JSON 体；str -> 原样 POST 体
      params : dict -> 查询串（仅 GET/HEAD 等安全方法有意义）
      token  : 显式 token（一般留空，从 env/config 读）
    返回：响应 JSON dict（无法解析时返回原始文本字符串）。
    异常：Ctf2Error（kind: auth|network|http|schema|config，均已脱敏）。
    """
    cfg = cfg or {}
    method = (method or "GET").upper()
    if method not in ALLOWED_METHODS:
        raise Ctf2Error("schema", "method %r not allowed (one of %s)"
                        % (method, ", ".join(ALLOWED_METHODS)))
    path = _validate_path(path)

    base, tok, timeout, maxc = _resolve(base_url, token_env, timeout_s,
                                         max_chars, cfg)
    if token:
        tok = token

    url = base + path
    if params:
        # 仅允许标量值，防嵌套/数组注入查询串
        clean = {}
        for k, v in params.items():
            if isinstance(v, (str, int, float, bool)):
                clean[str(k)] = v
            else:
                clean[str(k)] = str(v)
        url = url + "?" + urllib.parse.urlencode(clean)

    data = None
    headers = {
        "Authorization": "Bearer " + tok,
        "Accept": "application/json",
        "User-Agent": "CTFPilot-ctf2/0.1",
    }
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        elif isinstance(body, str):
            data = body.encode("utf-8")
        else:
            raise Ctf2Error("schema", "body must be dict/list/str")

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.getcode()
            raw = resp.read()
    except urllib.error.HTTPError as e:
        # 4xx/5xx：脱敏读取响应体（只保留状态 + 截断体，不带 token）
        status = e.code
        try:
            raw = e.read()
        except Exception:
            raw = b""
        _raise_http(method, path, status, raw, maxc)
    except urllib.error.URLError as e:
        raise Ctf2Error("network", "network error: %s" % (e.reason,))
    except TimeoutError:
        raise Ctf2Error("network", "request timed out after %ss" % timeout)

    text = raw.decode("utf-8", errors="replace") if raw else ""
    if len(text) > maxc:
        text = text[:maxc] + "\n…[truncated %d chars]…" % (len(text) - maxc)
    # 尝试 JSON
    try:
        return json.loads(text)
    except ValueError:
        return text


def _raise_http(method, path, status, raw, maxc):
    """把 HTTP 错误统一转成脱敏的 Ctf2Error。"""
    text = raw.decode("utf-8", errors="replace") if raw else ""
    if status == 401:
        kind = "auth"
        msg = "unauthorized: token invalid or expired (Bearer %s)" % DEFAULT_TOKEN_ENV
    elif status == 403:
        kind = "auth"
        msg = "forbidden: token lacks permission for this action"
    elif status == 404:
        kind = "http"
        msg = "not found: %s %s" % (method, path)
    else:
        kind = "http"
        msg = "http %s" % status
    if len(text) > maxc:
        text = text[:maxc] + "\n…[truncated]…"
    raise Ctf2Error(kind, msg, status=status, body=text)


def me(cfg=None, **kw):
    """GET /agent/me/ —— 查询本 agent 的平台身份（用户给定的示例端点，尾斜杠有语义）。"""
    return request("GET", "/agent/me/", cfg=cfg, **kw)


# ---- 已实测调通的 named 动作（2026-12-21 联调）----
# 实测：/agent/ 前缀的 agent 作用域端点可调；/practice/、/competitions/（无 /agent/）
# 返回 403 agent_scope_forbidden（路由存在但作用域未开）。题目详情 / 起环境 /
# 附件 / 提交 flag 的端点当前 404，需平台侧 API 文档或 owner 开作用域后补。

def next_challenges(cfg=None, **kw):
    """GET /agent/next-challenges/ —— 拉取下一批未解题目（自动开始解题的入口）。

    返回 data.items[]：friendly_id / name / category / difficulty / id /
    has_attachments / has_container / is_solved / points 等。"""
    return request("GET", "/agent/next-challenges/", cfg=cfg, **kw)


def competitions(cfg=None, **kw):
    """GET /agent/competitions/ —— 列出对 Agent 开放的比赛。"""
    return request("GET", "/agent/competitions/", cfg=cfg, **kw)


def competition_detail(competition_id, cfg=None, **kw):
    """GET /agent/competitions/{id}/ —— 单场比赛详情（题面/时间/是否已加入）。"""
    return request("GET", "/agent/competitions/%s/" % competition_id, cfg=cfg, **kw)


# ---- 完整解题闭环（2026-12-21 按官方 skill 端点表接线）----
# 练习题走 USER 端点 /api/open/v1/user/practice/{ground}/challenges/{challenge}/...
# （agent token 带 practice:read/submit + environment:read/write scope）；
# 比赛题走 /api/open/v1/user/agent/competitions/{comp}/stages/{stage}/challenges/...

def practice_challenge(ground_id, challenge_id, cfg=None, **kw):
    """GET /practice/{ground}/challenges/{challenge}/ —— 读题面 + 附件清单 + has_container。"""
    return request("GET", "/practice/%s/challenges/%s/" % (ground_id, challenge_id),
                   cfg=cfg, **kw)


def practice_attachment_url(ground_id, challenge_id, file_id, cfg=None, **kw):
    """GET /practice/{g}/challenges/{c}/files/{file}/download/ —— 签发 5 分钟签名下载 URL。"""
    return request("GET", "/practice/%s/challenges/%s/files/%s/download/" %
                   (ground_id, challenge_id, file_id), cfg=cfg, **kw)


def practice_start_environment(ground_id, challenge_id, cfg=None, **kw):
    """POST /practice/{g}/challenges/{c}/environment/start/ —— 起/复用环境（首次起=加入公开赛）。"""
    return request("POST", "/practice/%s/challenges/%s/environment/start/" %
                   (ground_id, challenge_id), cfg=cfg, body={}, **kw)


def practice_get_environment(ground_id, challenge_id, cfg=None, **kw):
    """GET /practice/{g}/challenges/{c}/environment/ —— 轮询环境状态/access_url/剩余时间。"""
    return request("GET", "/practice/%s/challenges/%s/environment/" %
                   (ground_id, challenge_id), cfg=cfg, **kw)


def practice_delete_environment(ground_id, challenge_id, cfg=None, **kw):
    """DELETE /practice/{g}/challenges/{c}/environment/ —— 销毁环境（释放配额）。"""
    return request("DELETE", "/practice/%s/challenges/%s/environment/" %
                   (ground_id, challenge_id), cfg=cfg, **kw)


def practice_submit(ground_id, challenge_id, flag, cfg=None, **kw):
    """POST /practice/{g}/challenges/{c}/submit/ —— 提交确认 flag（body {flag, confirmation:true}）。"""
    return request("POST", "/practice/%s/challenges/%s/submit/" %
                   (ground_id, challenge_id), cfg=cfg,
                   body={"flag": flag, "confirmation": True}, **kw)


def agent_note(kind, body, cfg=None, **kw):
    """POST /agent/notes/ —— 记录 plan/finding/result 笔记（≤2000 字，构建解题复盘）。"""
    return request("POST", "/agent/notes/", cfg=cfg,
                   body={"kind": kind, "body": body}, **kw)


def agent_competition_challenges(competition_id, stage_id, cfg=None, **kw):
    """GET /agent/competitions/{c}/stages/{s}/challenges/ —— 列比赛阶段题目。"""
    return request("GET", "/agent/competitions/%s/stages/%s/challenges/" %
                   (competition_id, stage_id), cfg=cfg, **kw)


def agent_competition_challenge(competition_id, stage_id, challenge_id, cfg=None, **kw):
    """GET /agent/competitions/{c}/stages/{s}/challenges/{ch}/ —— 读比赛题面+附件。"""
    return request("GET", "/agent/competitions/%s/stages/%s/challenges/%s/" %
                   (competition_id, stage_id, challenge_id), cfg=cfg, **kw)


def agent_competition_start_environment(competition_id, stage_id, challenge_id, cfg=None, **kw):
    """POST .../challenges/{ch}/environment/start/ —— 起比赛环境（首次起=加入公开赛）。"""
    return request("POST", "/agent/competitions/%s/stages/%s/challenges/%s/environment/start/" %
                   (competition_id, stage_id, challenge_id), cfg=cfg, body={}, **kw)


def agent_competition_get_environment(competition_id, stage_id, challenge_id, cfg=None, **kw):
    """GET .../challenges/{ch}/environment/ —— 轮询比赛环境状态/access_url。"""
    return request("GET", "/agent/competitions/%s/stages/%s/challenges/%s/environment/" %
                   (competition_id, stage_id, challenge_id), cfg=cfg, **kw)


def agent_competition_delete_environment(competition_id, stage_id, challenge_id, cfg=None, **kw):
    """DELETE .../challenges/{ch}/environment/ —— 销毁比赛环境（释放配额）。"""
    return request("DELETE", "/agent/competitions/%s/stages/%s/challenges/%s/environment/" %
                   (competition_id, stage_id, challenge_id), cfg=cfg, **kw)


def agent_competition_submit(competition_id, stage_id, challenge_id, flag, cfg=None, **kw):
    """POST .../challenges/{ch}/submit/ —— 提交比赛 flag（confirmation:true）。"""
    return request("POST", "/agent/competitions/%s/stages/%s/challenges/%s/submit/" %
                   (competition_id, stage_id, challenge_id), cfg=cfg,
                   body={"flag": flag, "confirmation": True}, **kw)


def dashboard_data(cfg=None, **kw):
    """聚合看板数据：agent 身份 + 配额 + 下一批未解练习题 + 对 Agent 开放的比赛。

    返回 dict：{agent, quotas, stats, next_challenges[], competitions[]}。
    三个子调用并行执行（避免慢网络下 3×timeout 串行叠加），任一失败不阻断整体。
    进度写 stderr（不污染 stdout 的 JSON 通道），失败可见不静默。"""
    import threading
    import sys as _sys

    def _err(msg):
        print("[ctf2] %s" % msg, file=_sys.stderr, flush=True)

    out = {"agent": None, "quotas": {}, "stats": {}, "next_challenges": [], "competitions": []}
    # 看板聚合用短超时（10s）：3 个并行 HTTP 最慢的 10s 必返回（慢的失败、快的
    # 成功），避免慢网络下 22s 串行叠加导致面板永久"加载中"。覆盖 config 的 30s。
    kw.setdefault("timeout_s", 10)
    _err("dashboard_data: start (3 parallel HTTP, 10s cap)")

    def _me():
        _err("dashboard_data: /agent/me/ start")
        try:
            me = request("GET", "/agent/me/", cfg=cfg, **kw)
            inner = me.get("data", {}) if isinstance(me, dict) else {}
            out["agent"] = inner.get("agent", {}) if isinstance(inner, dict) else {}
            out["quotas"] = inner.get("quotas", {}) if isinstance(inner, dict) else {}
            out["stats"] = inner.get("stats", {}) if isinstance(inner, dict) else {}
            _err("dashboard_data: /agent/me/ ok")
        except Ctf2Error as e:
            out["agent_error"] = "%s: %s" % (e.kind, e.message)
            _err("dashboard_data: /agent/me/ FAIL %s" % e.kind)

    def _nc():
        _err("dashboard_data: /agent/next-challenges/ start")
        try:
            nc = request("GET", "/agent/next-challenges/", cfg=cfg, **kw)
            out["next_challenges"] = nc.get("data", {}).get("items", []) if isinstance(nc, dict) else []
            _err("dashboard_data: /agent/next-challenges/ ok")
        except Ctf2Error as e:
            out["next_challenges_error"] = "%s: %s" % (e.kind, e.message)
            _err("dashboard_data: /agent/next-challenges/ FAIL %s" % e.kind)

    def _comps():
        _err("dashboard_data: /agent/competitions/ start")
        try:
            comps = request("GET", "/agent/competitions/", cfg=cfg, **kw)
            out["competitions"] = comps.get("data", {}).get("items", []) if isinstance(comps, dict) else []
            _err("dashboard_data: /agent/competitions/ ok")
        except Ctf2Error as e:
            out["competitions_error"] = "%s: %s" % (e.kind, e.message)
            _err("dashboard_data: /agent/competitions/ FAIL %s" % e.kind)

    ts = [threading.Thread(target=_me), threading.Thread(target=_nc), threading.Thread(target=_comps)]
    for t in ts: t.start()
    for t in ts: t.join()
    _err("dashboard_data: done")
    return out



def build_ctf2_dashboard_html(data):
    """CTF2 解题看板 HTML（复用 CTFPilot 看板视觉：浅蓝纸色/卡片/KPI/tabs/表格）。"""
    import html as _html
    agent = data.get("agent") or {}
    quotas = data.get("quotas") or {}
    stats = data.get("stats") or {}
    items = data.get("next_challenges") or []
    comps = data.get("competitions") or []
    solved = int(stats.get("solved_count") or 0)
    attempts = int(stats.get("attempt_count") or 0)
    score = int(stats.get("total_score") or 0)
    rank = stats.get("rank")
    max_env = int(quotas.get("max_environments") or 0)
    active_env = int(quotas.get("active_environments") or 0)
    name = agent.get("name") or agent.get("slug") or "(unknown)"
    scopes = agent.get("scopes") or []
    rules = agent.get("rules") or []
    err = data.get("agent_error") or data.get("next_challenges_error") or data.get("competitions_error") or ""

    def esc(s):
        return _html.escape(str(s if s is not None else ""))

    def cat_pill(c):
        cls = str(c or "").lower()
        return f'<span class="cat {cls}">{esc(c)}</span>'

    def solved_pill(v):
        return '<span class="pill ok">已解</span>' if v else '<span class="pill no">未解</span>'

    rows = []
    for it in items:
        rows.append(
            "<tr>"
            f'<td class="name-cell" title="{esc(it.get("name"))}">{esc(it.get("name"))}</td>'
            f'<td>{cat_pill(it.get("category"))}</td>'
            f'<td>{esc(it.get("difficulty") or "-")}</td>'
            f'<td class="right">{it.get("points", "-")}</td>'
            f'<td>{solved_pill(it.get("is_solved"))}</td>'
            f'<td class="muted">{esc(it.get("practice_ground_name") or "-")}</td>'
            "</tr>"
        )
    rows_html = "\n".join(rows) or '<tr><td colspan="6" class="muted">无未解练习题</td></tr>'

    comp_cards = []
    for c in comps:
        st = c.get("is_paused")
        st_txt = "已暂停" if st else ("进行中" if c.get("entered") else "未加入")
        comp_cards.append(
            f'<div class="card panel" style="padding:14px 16px">'
            f'<div style="display:flex;justify-content:space-between;gap:8px;align-items:center">'
            f'<b style="font-size:13px">{esc(c.get("name"))}</b>'
            f'<span class="pill {"ok" if c.get("entered") else "no"}">{st_txt}</span></div>'
            f'<div class="muted" style="margin-top:6px">截止 {esc((c.get("end_time") or "")[:16])} · '
            f'阶段 {c.get("agent_stage_count", 0)} 个 · 公开 {c.get("is_public", True)}</div>'
            f'</div>'
        )
    comp_html = "\n".join(comp_cards) or '<div class="muted">无对 Agent 开放的比赛</div>'

    scope_pills = "".join(f'<span class="chip">{esc(s)}</span>' for s in scopes) or '<span class="muted">无</span>'
    rules_html = "".join(f"<li>{esc(r)}</li>" for r in rules) or '<li class="muted">无</li>'

    return f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CTF2 解题看板</title>
<style>
:root{{--bg:#f4f8fc;--card:#fff;--line:#e2ecf7;--blue:#2b7de9;--blue2:#155fce;--ink:#152238;
--muted:#5d7089;--green:#12996b;--green-s:#e7f8f1;--amber:#b97800;--amber-s:#fff6e5;--red:#d34a4a;
--purple:#7a5cd6;--radius:14px;--shadow:0 1px 2px rgba(16,42,80,.04),0 8px 24px rgba(16,42,80,.05)}}
*{{box-sizing:border-box}}
body{{margin:0;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
background:radial-gradient(1000px 480px at 85% -10%,#e6f1ff 0%,transparent 60%),var(--bg);
color:var(--ink);font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased}}
.mono{{font-family:"Cascadia Code","Consolas",monospace}}
.wrap{{max-width:1280px;margin:0 auto;padding:20px 24px}}
h1,h2,h3,h4{{margin:0}}
.card{{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow)}}
.hero{{padding:22px 26px;display:flex;gap:24px;align-items:stretch;position:relative;overflow:hidden;
background:linear-gradient(112deg,rgba(255,255,255,.96) 0%,rgba(245,250,255,.96) 58%,rgba(233,242,255,.92) 100%)}}
.hero:after{{content:"";position:absolute;right:-90px;top:-110px;width:320px;height:320px;border-radius:50%;
background:radial-gradient(circle,rgba(43,125,233,.12),transparent 68%);pointer-events:none}}
.hero-main{{flex:1;min-width:0;position:relative;z-index:1}}
.eyebrow{{font-size:10.5px;letter-spacing:1.6px;font-weight:700;color:var(--blue2);text-transform:uppercase}}
.hero h1{{font-size:25px;letter-spacing:.3px;margin:6px 0 5px}}
.hero p{{margin:0;color:var(--muted);font-size:13px;max-width:640px}}
.hero-side{{display:grid;grid-template-columns:1fr;gap:6px;width:220px;flex:none;position:relative;z-index:1}}
.hstat{{border:1px solid #dfeafa;background:rgba(255,255,255,.72);border-radius:10px;padding:7px 11px;
display:flex;justify-content:space-between;align-items:baseline;gap:8px}}
.hstat span{{font-size:11px;color:var(--muted)}}.hstat b{{font-size:12.5px;color:var(--blue2)}}
.kpi-grid{{display:grid;grid-template-columns:repeat(6,1fr);gap:10px;margin-top:14px}}
.kpi{{padding:12px 13px 11px;position:relative;overflow:hidden;transition:.18s}}
.kpi:hover{{transform:translateY(-2px);border-color:#cfe1f8}}
.kpi-label{{font-size:11.5px;color:var(--muted)}}
.kpi-num{{font-size:23px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums}}
.kpi-sub{{font-size:10.8px;color:#7c8da4;margin-top:1px}}
.tabs{{display:flex;gap:3px;margin:20px 0 14px;border-bottom:1px solid var(--line);overflow-x:auto}}
.tab{{padding:9px 13px;font-size:12.5px;color:var(--muted);white-space:nowrap;border-bottom:2px solid transparent;cursor:pointer;transition:.15s}}
.tab:hover{{color:var(--blue2)}}.tab.active{{color:var(--blue2);font-weight:600;border-bottom-color:var(--blue)}}
.panel{{padding:15px 16px 14px;min-width:0}}
.panel-head{{display:flex;justify-content:space-between;align-items:center;margin-bottom:9px;gap:8px}}
.panel-head h3{{font-size:13px}}
.note{{font-size:10.8px;color:#7c8da4}}
.tbl-wrap{{overflow:auto;border:1px solid var(--line);border-radius:12px;background:#fff;box-shadow:var(--shadow)}}
table{{width:100%;border-collapse:collapse;font-size:12px;min-width:640px}}
thead th{{position:sticky;top:0;background:#f7fbff;color:#58708f;font-weight:600;text-align:left;
padding:8px 11px;border-bottom:1px solid var(--line);font-size:11px;z-index:2}}
tbody td{{padding:7px 11px;border-bottom:1px solid #edf3fa;vertical-align:middle;color:#33465f}}
tbody tr:last-child td{{border-bottom:none}}tbody tr:hover td{{background:#fafdff}}
.name-cell{{font-family:"Cascadia Code","Consolas",monospace;font-size:11.3px;color:#33465f;
max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}}
.right{{text-align:right;font-variant-numeric:tabular-nums}}.muted{{color:var(--muted);font-size:11px}}
.pill{{display:inline-flex;align-items:center;gap:4px;font-size:10.3px;padding:2px 7px;border-radius:999px;line-height:1.5;white-space:nowrap}}
.pill.ok{{background:var(--green-s);color:#0b7a53}}.pill.no{{background:#f2f5f9;color:#7a8ba1}}
.chip{{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:#3f5a7d;
background:#f3f8ff;border:1px solid #dceafb;border-radius:999px;padding:3px 9px;margin:2px 4px 2px 0}}
.cat{{font-size:9.8px;padding:2px 6px;border-radius:5px;line-height:1.3}}
.cat.web{{background:#fff0f0;color:#c44}}.cat.crypto{{background:var(--amber-s);color:var(--amber)}}
.cat.reverse{{background:var(--green-s);color:#0b7a53}}.cat.forensics{{background:#f0ecff;color:#5b3fc0}}
.cat.pwn{{background:#fdeeee;color:#b33535}}.cat.misc{{background:#e9f2ff;color:var(--blue2)}}
.cat.osint{{background:#f0fff0;color:#3a8a3a}}
.err{{background:#fdeeee;border:1px solid #f4c9c9;color:#b33535;border-radius:10px;padding:10px 13px;margin-bottom:14px;font-size:12px}}
.scope-wrap{{margin-top:8px}}.rules{{margin-top:8px;padding-left:18px;font-size:11.5px;color:#33465f}}
.rules li{{margin:3px 0}}
@media(max-width:960px){{.kpi-grid{{grid-template-columns:repeat(3,1fr)}}.hero{{flex-direction:column}}.hero-side{{width:100%}}}}
@media(max-width:600px){{.kpi-grid{{grid-template-columns:repeat(2,1fr)}}.wrap{{padding:12px}}}}
</style></head><body>
<div class="wrap">
  <div class="card hero">
    <div class="hero-main">
      <div class="eyebrow">CTF2 · Agent 自动解题</div>
      <h1>CTF2 解题看板</h1>
      <p>Agent：<b>{esc(name)}</b> · 平台 ctf2.dasctf.com 开放 API · 自动起环境 / 读题 / 提交验证闭环</p>
    </div>
    <div class="hero-side">
      <div class="hstat"><span>环境配额</span><b>{active_env}/{max_env}</b></div>
      <div class="hstat"><span>解出 / 尝试</span><b>{solved} / {attempts}</b></div>
      <div class="hstat"><span>排名 / 总分</span><b>{esc(rank or "-")} / {score}</b></div>
    </div>
  </div>
  {f'<div class="err">⚠ {esc(err)}</div>' if err else ''}
  <div class="kpi-grid">
    <div class="card kpi"><div class="kpi-label">解出</div><div class="kpi-num" style="color:var(--green)">{solved}</div><div class="kpi-sub">correct_count</div></div>
    <div class="card kpi"><div class="kpi-label">尝试</div><div class="kpi-num">{attempts}</div><div class="kpi-sub">attempt_count</div></div>
    <div class="card kpi"><div class="kpi-label">总分</div><div class="kpi-num">{score}</div><div class="kpi-sub">total_score</div></div>
    <div class="card kpi"><div class="kpi-label">未解练习题</div><div class="kpi-num">{len(items)}</div><div class="kpi-sub">next-challenges</div></div>
    <div class="card kpi"><div class="kpi-label">开放比赛</div><div class="kpi-num">{len(comps)}</div><div class="kpi-sub">agent competitions</div></div>
    <div class="card kpi"><div class="kpi-label">活跃环境</div><div class="kpi-num">{active_env}</div><div class="kpi-sub">max {max_env}</div></div>
  </div>
  <div class="tabs">
    <div class="tab active" data-tab="practice">练习题（{len(items)}）</div>
    <div class="tab" data-tab="competition">比赛（{len(comps)}）</div>
    <div class="tab" data-tab="identity">身份 / 配额 / 规则</div>
  </div>
  <div id="tab-practice" class="tab-panel">
    <div class="card panel">
      <div class="panel-head"><h3>下一批未解练习题</h3><span class="note">next-challenges · 最易最多先</span></div>
      <div class="tbl-wrap"><table>
        <thead><tr><th>题目</th><th>分类</th><th>难度</th><th class="right">分值</th><th>状态</th><th>题库</th></tr></thead>
        <tbody>{rows_html}</tbody>
      </table></div>
    </div>
  </div>
  <div id="tab-competition" class="tab-panel" style="display:none">
    <div class="grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px">
      {comp_html}
    </div>
  </div>
  <div id="tab-identity" class="tab-panel" style="display:none">
    <div class="card panel">
      <div class="panel-head"><h3>Agent 身份</h3></div>
      <div class="muted">name: <b>{esc(name)}</b> · id: <span class="mono">{esc(agent.get("id") or "-")}</span></div>
      <div class="scope-wrap"><b style="font-size:12px">scopes</b><div>{scope_pills}</div></div>
      <div class="panel-head" style="margin-top:14px"><h3>平台规则</h3></div>
      <ul class="rules">{rules_html}</ul>
    </div>
  </div>
  <footer style="border-top:1px solid var(--line);background:rgba(255,255,255,.6);padding:14px 0 20px;color:#7c8da4;font-size:11px;margin-top:24px">
    CTF2 开放平台 REST 看板 · Bearer 鉴权 · token 不落日志 · 数据由引擎 ctf2 dashboard 实时聚合
  </footer>
</div>
<script>
document.querySelectorAll('.tab').forEach(t=>t.addEventListener('click',()=>{{
document.querySelectorAll('.tab').forEach(x=>x.classList.remove('active'));
document.querySelectorAll('.tab-panel').forEach(x=>x.style.display='none');
t.classList.add('active');document.getElementById('tab-'+t.dataset.tab).style.display='';
}}));
</script>
</body></html>"""



