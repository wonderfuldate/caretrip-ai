#!/usr/bin/env bash
# 孝行：语音识别小服务（scripts/asr-sidecar/server.py）的守护脚本。
#
# 给 glibc 低于 2.32 的机器用（如 CentOS 7），见 DEPLOY.md。scripts/start.sh 会按需自动启动它，scripts/stop.sh 一起停止；
# 也可以手动启动：nohup ./scripts/asr-sidecar/run.sh >/dev/null 2>&1 &
#
# - Python：PYTHON 环境变量 > 发布包里的 runtime/python/bin/python3 > /opt/xx-python/bin/python3 > PATH 里的 python3，
#   要能 import sherpa_onnx 和 numpy（pip install -r scripts/asr-sidecar/requirements.txt）
# - 只监听 127.0.0.1，端口 ASR_SIDECAR_PORT（默认 18300）
# - 守护循环：Python 退出后 2 秒自动重启
# - 日志 logs/asr.log；守护进程 PID 在 run/asr.pid，Python 进程 PID 在 run/asr-server.pid
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"

LOG_DIR="$ROOT/logs"
RUN_DIR="$ROOT/run"
LOG_FILE="$LOG_DIR/asr.log"
PID_FILE="$RUN_DIR/asr.pid"
CHILD_PID_FILE="$RUN_DIR/asr-server.pid"
RESTART_DELAY=2
LOG_ROTATE_BYTES=$((20 * 1024 * 1024))
PORT="${ASR_SIDECAR_PORT:-18300}"

mkdir -p "$LOG_DIR" "$RUN_DIR"
if [ -f "$LOG_FILE" ] && [ "$(wc -c <"$LOG_FILE" | tr -d ' ')" -gt "$LOG_ROTATE_BYTES" ]; then
  mv -f "$LOG_FILE" "$LOG_FILE.1"
fi
exec >>"$LOG_FILE" 2>&1 </dev/null

say() { printf '[asr] %s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

read_pid() {
  if [ -f "$1" ]; then tr -dc '0-9' <"$1" 2>/dev/null || true; fi
}

# 进程存在，并且命令行里含有指定内容（防止 PID 被别的进程复用）
pid_matches() {
  local pid="$1" pattern="$2" cmdline
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
  [ -r "/proc/$pid/cmdline" ] || return 0
  cmdline="$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)"
  case "$cmdline" in *"$pattern"*) return 0 ;; *) return 1 ;; esac
}

old="$(read_pid "$PID_FILE")"
if [ -n "$old" ] && [ "$old" != "$$" ] && pid_matches "$old" "asr-sidecar/run.sh"; then
  say "已在运行（守护进程 PID $old），不重复启动"
  exit 0
fi

PY=""
for c in "${PYTHON:-}" "$ROOT/runtime/python/bin/python3" "/opt/xx-python/bin/python3" "$(command -v python3 2>/dev/null || true)"; do
  [ -n "$c" ] && [ -x "$c" ] || continue
  if "$c" -c 'import sherpa_onnx, numpy' >/dev/null 2>&1; then
    PY="$c"
    break
  fi
  say "跳过 $c：无法 import sherpa_onnx 和 numpy"
done
if [ -z "$PY" ]; then
  say "错误：找不到装好 sherpa_onnx 和 numpy 的 Python。安装方法见 DEPLOY.md（pip install -r scripts/asr-sidecar/requirements.txt），或用 PYTHON=/path/to/python3 指定"
  exit 1
fi

child=""
stopping=0
trap 'stopping=1; if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null; fi' TERM INT HUP
echo "$$" >"$PID_FILE"
say "守护进程启动（PID $$），Python：$PY，端口 $PORT"
runs=0
while [ "$stopping" -eq 0 ]; do
  runs=$((runs + 1))
  say "启动识别服务（第 $runs 次）"
  "$PY" -u "$HERE/server.py" --port "$PORT" &
  child=$!
  echo "$child" >"$CHILD_PID_FILE"
  wait "$child"
  code=$?
  # 收到停止信号时 wait 会提前返回，继续等 Python 自己退出
  while kill -0 "$child" 2>/dev/null; do
    wait "$child"
    code=$?
  done
  child=""
  rm -f "$CHILD_PID_FILE"
  [ "$stopping" -eq 0 ] || break
  say "识别服务退出（退出码 $code），${RESTART_DELAY} 秒后重启"
  sleep "$RESTART_DELAY"
done
rm -f "$PID_FILE" "$CHILD_PID_FILE"
say "守护进程已停止"
