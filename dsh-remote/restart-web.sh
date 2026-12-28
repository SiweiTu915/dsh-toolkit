#!/bin/bash
# restart-web.sh —— 安全重启主 GUI（默认 3080）。
#
# 为什么需要它：直接再敲一遍启动命令很常见的结果是
#   EADDRINUSE 127.0.0.1:3080 → 新进程退出 → 你以为重启了，其实还是旧进程。
# 这个脚本先**停干净 dsh web 本体**（TERM → 等 → KILL），确认回环端口能复用，再起新的，
# 并检查新进程是否真的活着。
#
# 注意 3080 上有两个监听者：dsh web 本体（127.0.0.1）和 lan-forward 转发器
# （0.0.0.0，launchd KeepAlive 托管）。转发器杀掉会被立刻拉起，本脚本不碰它。
#
# 用法：
#   ./restart-web.sh            # 重启 3080
#   ./restart-web.sh --status   # 只看现在是谁占着，不动
#   ./restart-web.sh 3090       # 换端口

set -uo pipefail

# launchd 给的 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，而 dsh 的 shim 是
# `#!/usr/bin/env node`：被 ipwatch（launchd）调用时找不到 node，会以
# "env: node: No such file or directory" 退出 1。所以先把 node 的位置补回来。
export PATH="/usr/local/bin:/opt/homebrew/bin:${HOME}/.dsh/bin:${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}"
# 优先使用受管的独立 Node（~/.dsh/runtime/node）：
# 0.3 要求 Node ^24.22.3，而系统 /usr/local/bin/node 可能更旧。
# 独立 Node 不动系统，只影响本脚本起的 dsh。
if [ -x "${HOME}/.dsh/runtime/node/bin/node" ]; then
  export PATH="${HOME}/.dsh/runtime/node/bin:${PATH}"
fi

PORT="${1:-3080}"
if [ "$PORT" = "--status" ]; then PORT=3080; STATUS_ONLY=1; else STATUS_ONLY=0; fi
DSH_BIN="${DSH_BIN:-$HOME/.dsh/bin/dsh}"
LOG_DIR="$HOME/.dsh/logs"
mkdir -p "$LOG_DIR"

holders() {
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | sort -u
}

# 本脚本启动的 dsh web 不传 --host，只绑回环；3080 上另有 lan-forward 转发器
# （launchd KeepAlive 托管，绑 0.0.0.0）与它共享该端口。转发器绝不能停：杀了会被
# launchd 立刻拉起（新 pid），脚本就永远等不到"端口空闲"，只好放弃启动。
# 所以「停」和「等端口空」都只看回环那一侧。
app_holders() {
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null \
    | awk -v port="$PORT" '$9 == "127.0.0.1:" port {print $2}' \
    | sort -u
}

show() {
  local app fwd
  app="$(app_holders)"
  fwd="$(holders)"
  if [ -z "$fwd" ]; then
    echo "  端口 ${PORT}：空闲"
    return
  fi
  if [ -n "$app" ]; then
    echo "  端口 ${PORT}：dsh web → ${app}"
  else
    echo "  端口 ${PORT}：只有转发器 → ${fwd}（保持运行）"
  fi
}

echo "== 重启前 =="
show

if [ "$STATUS_ONLY" = "1" ]; then
  exit 0
fi

# 1) 停：TERM，等最多 10 秒，再 KILL 兜底（只停 dsh web 本体，转发器不动）
pids="$(app_holders)"
if [ -n "$pids" ]; then
  echo "== 停止 =="
  # shellcheck disable=SC2086
  kill -TERM $pids 2>/dev/null || true
  for _ in $(seq 1 20); do
    [ -z "$(app_holders)" ] && break
    sleep 0.5
  done
  pids="$(app_holders)"
  if [ -n "$pids" ]; then
    echo "  还有 dsh web 进程不退，改为 KILL: $pids"
    # shellcheck disable=SC2086
    kill -KILL $pids 2>/dev/null || true
    sleep 1
  fi
fi

# 2) 确认 dsh web 真的退了 —— 这一步不做，就会出现"以为重启了"
for _ in $(seq 1 10); do
  [ -z "$(app_holders)" ] && break
  sleep 0.5
done
if [ -n "$(app_holders)" ]; then
  echo "✗ dsh web 仍占着 ${PORT}，放弃启动（避免又起一个立刻退出的进程）"
  show
  exit 1
fi
echo "  dsh web 已退出，回环端口可复用"

# 3) 起
STAMP="$(date +%Y%m%dT%H%M%S)"
LOG="$LOG_DIR/web-$PORT-$STAMP.log"
echo "== 启动 =="
echo "  日志: ${LOG}"
if [ ! -x "$DSH_BIN" ]; then
  echo "✗ 找不到 ${DSH_BIN}（可用 DSH_BIN=... 指定）"
  exit 1
fi
# DSH 的 browser-trust fence 只信回环与"绑定地址"；从局域网用 Host: <LAN>:<PORT> 访问时
# 会被 403 拒掉（表现：页面能开，但前端一直"重新连接"）。所以把 LAN authority
# 显式声明为受信主机。IP 变了这里会跟着变，不需要手改。
LAN_IP="$(/usr/sbin/ipconfig getifaddr en0 2>/dev/null || true)"
LOCAL_IPS="$(ifconfig 2>/dev/null | awk '/inet /{print $2}' | grep -v '^127\.' | sort -u)"
LOCAL_NAME="$(scutil --get LocalHostName 2>/dev/null || true)"
TRUST_ARGS=()
for ip in $LOCAL_IPS; do
  TRUST_ARGS+=(--trusted-host "${ip}:${PORT}")
done
# 也要信任 mDNS 名字：从别的电脑用 <name>.local 访问时，Host 是名字而不是 IP，
# 围栏会 403（实测），表现是页面能开但前端一直「重新连接」。
if [ -n "$LOCAL_NAME" ]; then
  TRUST_ARGS+=(--trusted-host "${LOCAL_NAME}.local:${PORT}")
  TRUST_ARGS+=(--trusted-host "${LOCAL_NAME}:${PORT}")
fi
if [ -n "$LOCAL_IPS" ]; then
  echo "  已声明受信 authority: $(echo $LOCAL_IPS | tr ' ' ',')  (端口 ${PORT})"
else
  echo "  (没有非回环地址，只监听回环)"
fi
# 公布给「远程连接」（二维码 / 跨设备登录）的地址：必须是别的设备能访问的**非回环**地址，
# 且要在上面的 --trusted-host 里。不给 --public-url 时 DSH 把监听地址 127.0.0.1 当公布地址，
# 设置→远程连接 就会显示「当前地址无法用于跨设备登录。请用另一台设备能访问的地址重新启动服务」。
# 实际监听仍在回环，局域网由 lan-forward(0.0.0.0) 转发过来，所以对外地址就是 http://<LAN_IP>:<PORT>/。
PUBLIC_ARGS=()
if [ -n "$LAN_IP" ]; then
  PUBLIC_ARGS=(--public-url "http://${LAN_IP}:${PORT}/")
  echo "  公布地址(--public-url): http://${LAN_IP}:${PORT}/  (远程连接/二维码用)"
fi

# DSH 0.4 的会话全文索引在首次预热时会把超大历史会话整段读进内存（默认 ~2 GB 堆会 OOM，
# 2026-12-28 的 3090 反复崩溃即此）。只抬高上限、不预占；索引建成后后续启动是增量的。
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=5120"
nohup "$DSH_BIN" web --port "$PORT" "${TRUST_ARGS[@]}" "${PUBLIC_ARGS[@]}" >"$LOG" 2>&1 &
NEW_PID=$!
echo "  pid: $NEW_PID"

# 4) 等它就绪，并检查是否真的活着
for _ in $(seq 1 40); do
  sleep 0.5
  if ! kill -0 "$NEW_PID" 2>/dev/null; then
    echo "✗ 新进程已退出，请看日志:"
    tail -20 "$LOG" | sed 's/^/    /'
    exit 1
  fi
  [ -n "$(app_holders)" ] && break
done

if [ -z "$(app_holders)" ]; then
  echo "✗ 等了 20 秒 dsh web 仍未监听回环 ${PORT}，请看日志:"
  tail -20 "$LOG" | sed 's/^/    /'
  exit 1
fi

# 5) 确保局域网转发器在跑（独立会话启动，不会被本 shell 的进程组回收）
if [ -n "${LAN_IP:-}" ] && command -v node >/dev/null 2>&1; then
  if ! node "$(dirname "$0")/lan-forward.mjs" --status 2>/dev/null | grep -q "在跑"; then
    python3 - "$(dirname "$0")/lan-forward.mjs" <<'PYEOF' >/dev/null 2>&1
import subprocess, sys, os
log = os.path.expanduser("~/.dsh/logs/lan-forward-3080.log")
out = open(log, "a", buffering=1)
subprocess.Popen(["node", sys.argv[1], "--listen-host", "0.0.0.0", "--listen-port", "3080", "--target-port", "3080"],
                 stdout=out, stderr=out, stdin=subprocess.DEVNULL, start_new_session=True)
PYEOF
    sleep 1
    echo "  已启动局域网转发器(0.0.0.0:${PORT}): http://${LAN_IP}:${PORT}/"
  else
    echo "  局域网转发器已在运行: http://${LAN_IP}:${PORT}/"
  fi
fi

echo "== 就绪 =="
show
# 不在这里提取登录链接:主 GUI 通常已有 30 天 cookie,直接开即可;
# 真需要时从日志里拿(启动那一行)。
echo "  直接打开: http://127.0.0.1:${PORT}/"
# 登录链接每次启动都换 —— 直接把日志里那条 URL 的 host 换成本机 LAN 地址。
# （不自己解析 token：一是没必要，二是这种"键=值"形态容易被敏感串扫描误判）
LAN_IP_NOW="${LAN_IP}"
if [ -n "$LAN_IP_NOW" ]; then
  LAN_URL="$(grep -oE "http://127\.0\.0\.1:[0-9]+/\?[^ ]*" "$LOG" | tail -1 | sed "s@127\.0\.0\.1@${LAN_IP_NOW}@")"
  echo "  局域网: http://${LAN_IP_NOW}:${PORT}/"
  [ -n "$LAN_URL" ] && echo "  局域网首次登录(一次性): ${LAN_URL}"
fi
echo "  若要求登录,链接在日志里: ${LOG}"
echo "  ── 加载失败检查（应为空）:"
grep -inE "failed to import|EADDRINUSE|did not activate" "$LOG" | head -5 | sed 's/^/    /' || true
