#!/usr/bin/env bash
# 一键抓包 CodeBuddy CLI 发往腾讯后端的真实请求。
# 用法：在已经 `export CODEBUDDY_API_KEY=...` 的终端里运行 `bash tools/capture.sh`
set -uo pipefail

PORT="${CAPTURE_PORT:-8892}"
FLOW="/tmp/cb.flows"
REPORT="/tmp/cb-report.md"
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ -z "${CODEBUDDY_API_KEY:-}" ]; then
  echo "ERROR: CODEBUDDY_API_KEY 未设置。请先在当前终端执行：export CODEBUDDY_API_KEY=你的key"
  exit 1
fi
export CODEBUDDY_INTERNET_ENVIRONMENT="${CODEBUDDY_INTERNET_ENVIRONMENT:-internal}"
export HTTPS_PROXY="http://127.0.0.1:${PORT}"
export HTTP_PROXY="http://127.0.0.1:${PORT}"
if [ -f "$HOME/.mitmproxy/mitmproxy-ca-cert.pem" ]; then
  export NODE_EXTRA_CA_CERTS="$HOME/.mitmproxy/mitmproxy-ca-cert.pem"
fi
export NODE_TLS_REJECT_UNAUTHORIZED=0  # 兜底，防止 undici 忽略 CA 环境变量

rm -f "$FLOW" "$REPORT"

mitmdump -q --listen-port "$PORT" -w "$FLOW" &
MPID=$!
sleep 2

echo ">> 调用 codebuddy (prompt: 'reply with the single word OK')..."
codebuddy -p "reply with the single word OK" 2>/tmp/cb-stderr.log
CBCODE=$?
if [ $CBCODE -ne 0 ]; then
  echo "codebuddy 退出码非 0，stderr 末尾："
  tail -20 /tmp/cb-stderr.log
fi
sleep 1
kill "$MPID" 2>/dev/null || true
wait "$MPID" 2>/dev/null || true
unset HTTPS_PROXY HTTP_PROXY NODE_TLS_REJECT_UNAUTHORIZED

echo ">> 生成脱敏报告到 $REPORT ..."
mitmdump -q -nr "$FLOW" -s "$HERE/redact_dump.py" 2>/tmp/cb-redact.log
if [ $? -ne 0 ]; then
  echo "解析失败，日志："; tail -20 /tmp/cb-redact.log
  exit 1
fi

echo ">> 完成。报告：$REPORT  (抓包原始流：$FLOW)"
