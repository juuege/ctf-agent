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
