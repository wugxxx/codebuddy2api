"""mitmproxy 读取脚本：解析已抓取的 flows，输出脱敏后的 Markdown 报告。
被 capture.sh 以 `mitmdump -nr <flow> -s redact_dump.py` 方式调用。"""
import json
import os
import re

REPORT = "/tmp/cb-report.md"
KEY = os.environ.get("CODEBUDDY_API_KEY", "")
# 任何看起来像密钥的串都脱敏
KEY_PATTERNS = [re.compile(r"sk-[A-Za-z0-9_-]{8,}")]
SENSITIVE = {"authorization", "x-api-key", "cookie", "set-cookie",
             "x-auth-token", "token", "x-csrf-token"}

# 只关注与推理/鉴权相关的 host
INTEREST_HOSTS = ("copilot.tencent.com", "staging-copilot.tencent.com",
                  "codebuddy.ai", "tencent.com")
INTEREST_PATHS = ("/responses", "/chat/completions", "/completions",
                  "/messages", "/oauth", "/token", "/agents")

_seen = []


def _redact(s):
    if not isinstance(s, str):
        return s
    out = s
    if KEY:
        out = out.replace(KEY, "<REDACTED_KEY>")
    for pat in KEY_PATTERNS:
        out = pat.sub("<REDACTED_KEY>", out)
    return out


def _hdrs(headers):
    out = []
    items = list(headers.items()) if headers else []
    for k, v in items:
        lk = k.lower()
        if lk in SENSITIVE or "key" in lk or "token" in lk or "auth" in lk:
            out.append(f"{k}: <REDACTED len={len(v)}>")
        else:
            out.append(f"{k}: {v}")
    return out


def _pretty(body_bytes):
    if not body_bytes:
        return "(empty)"
    try:
        text = body_bytes.decode("utf-8", errors="replace")
    except Exception:
        return f"(binary {len(body_bytes)} bytes)"
    # 尝试 JSON 美化
    try:
        return json.dumps(json.loads(text), ensure_ascii=False, indent=1)
    except Exception:
        # 可能是 SSE 流
        return text


def _interesting(flow):
    host = flow.request.pretty_host
    path = flow.request.path
    if any(h in host for h in INTEREST_HOSTS):
        return True
    if any(p in path for p in INTEREST_PATHS):
        return True
    return False


def response(flow):
    if not _interesting(flow):
        return
    req = flow.request
    resp = flow.response
    entry = {
        "method": req.method,
        "url": req.pretty_url,
        "req_headers": _hdrs(req.headers),
        "req_body": _redact(_pretty(req.content)),
        "resp_status": resp.status_code if resp else None,
        "resp_headers": _hdrs(resp.headers) if resp else [],
        "resp_body": _redact(_pretty(resp.content if resp else b""))[:8000],
    }
    _seen.append(entry)


def done():
    lines = ["# CodeBuddy 抓包脱敏报告", f"共 {len(_seen)} 个相关请求\n"]
    for i, e in enumerate(_seen, 1):
        lines.append(f"\n## 请求 {i}: `{e['method']} {e['url']}`")
        lines.append(f"**响应状态**: {e['resp_status']}\n")
        lines.append("**请求头**:")
        lines.extend(f"- {h}" for h in e["req_headers"])
        lines.append("\n**请求体**:")
        lines.append("```json\n" + e["req_body"] + "\n```")
        lines.append("\n**响应头**:")
        lines.extend(f"- {h}" for h in e["resp_headers"])
        lines.append("\n**响应体** (前 6000 字符):")
        lines.append("```json\n" + e["resp_body"] + "\n```")
        lines.append("\n---")
    with open(REPORT, "w") as f:
        f.write("\n".join(lines))
