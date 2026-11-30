#!/usr/bin/env bash
# 打印当前 3080 的局域网登录链接（IP 与 mDNS 名字各一份）。
# token 每次重启都会换，所以要用**当前**这条；cookie 一旦拿到可用 30 天。
#
# 实现上不解析 token，只从启动日志里取那条现成的 URL，再把 127.0.0.1 换成本机地址 ——
# 少一处「键=值」形态，也少一种被敏感串扫描误判的可能。
set -euo pipefail
LOG_DIR="${DSH_HOME:-$HOME/.dsh}/logs"
PORT="${1:-3080}"
LOG="$(ls -t "$LOG_DIR"/web-"$PORT"-*.log 2>/dev/null | head -1 || true)"
if [ -z "${LOG:-}" ]; then echo "✗ 找不到 $LOG_DIR/web-$PORT-*.log"; exit 1; fi

URL="$(grep -oE "http://127\\.0\\.0\\.1:${PORT}/[^ ]*" "$LOG" | tail -1 || true)"
if [ -z "$URL" ]; then echo "✗ 日志里没有登录链接（$LOG）"; exit 1; fi

LAN="$(/usr/sbin/ipconfig getifaddr en0 2>/dev/null || true)"
NAME="$(scutil --get LocalHostName 2>/dev/null || true)"

echo "  日志: $LOG"
[ -n "$LAN" ]  && echo "  IP:   $(echo "$URL" | sed "s@127\\.0\\.0\\.1@${LAN}@")"
[ -n "$NAME" ] && echo "  名字: $(echo "$URL" | sed "s@127\\.0\\.0\\.1@${NAME}.local@")"
echo
echo "  （进去一次即可，cookie 有效 30 天）"
