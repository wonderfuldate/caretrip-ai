#!/usr/bin/env bash
# 孝行：停止 scripts/start.sh 启动的守护循环和 node 进程（以及在运行的语音识别小服务），清理 run/ 下的 PID 文件。
# 演示状态在 node 收到 SIGTERM 时写入 data/state.json，下次启动时恢复。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

RUN_DIR="$ROOT/run"
SUPERVISOR_PID_FILE="$RUN_DIR/supervisor.pid"
SERVER_PID_FILE="$RUN_DIR/server.pid"
# 语音识别小服务（scripts/asr-sidecar/run.sh）的守护进程和 Python 进程
ASR_PID_FILE="$RUN_DIR/asr.pid"
ASR_CHILD_PID_FILE="$RUN_DIR/asr-server.pid"

say() { printf '[xiaoxing] %s\n' "$*"; }

read_pid() {
  if [ -f "$1" ]; then tr -dc '0-9' <"$1" 2>/dev/null || true; fi
}

# 进程存在，并且命令行里含有指定内容（防止机器重启后 PID 被别的进程复用）
pid_matches() {
  local pid="$1" pattern="$2" cmdline
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
  [ -r "/proc/$pid/cmdline" ] || return 0
  cmdline="$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)"
  case "$cmdline" in *"$pattern"*) return 0 ;; *) return 1 ;; esac
}

# 等进程退出，最多等指定秒数；退出了返回 0
wait_exit() {
  local pid="$1" i=0 max=$(($2 * 10))
  while kill -0 "$pid" 2>/dev/null; do
    [ "$i" -lt "$max" ] || return 1
    sleep 0.1
    i=$((i + 1))
  done
  return 0
}

# 停止语音识别小服务：先停守护循环（它把 SIGTERM 转给 Python），再兜底停 Python 进程
stop_sidecar() {
  local sup child
  sup="$(read_pid "$ASR_PID_FILE")"
  child="$(read_pid "$ASR_CHILD_PID_FILE")"
  pid_matches "$sup" "asr-sidecar/run.sh" || sup=""
  pid_matches "$child" "asr-sidecar/server.py" || child=""
  if [ -n "$sup" ]; then
    say "停止语音识别小服务（守护进程 PID $sup）"
    kill -TERM "$sup" 2>/dev/null
    if ! wait_exit "$sup" 10; then
      say "语音识别小服务 10 秒内没有退出，强制结束"
      kill -KILL "$sup" 2>/dev/null
    fi
  fi
  if [ -n "$child" ] && kill -0 "$child" 2>/dev/null; then
    kill -TERM "$child" 2>/dev/null
    wait_exit "$child" 5 || kill -KILL "$child" 2>/dev/null
  fi
  rm -f "$ASR_PID_FILE" "$ASR_CHILD_PID_FILE"
}

sup_pid="$(read_pid "$SUPERVISOR_PID_FILE")"
srv_pid="$(read_pid "$SERVER_PID_FILE")"
pid_matches "$sup_pid" "start.sh" || sup_pid=""
pid_matches "$srv_pid" "dist/server/index.mjs" || srv_pid=""

if [ -z "$sup_pid" ] && [ -z "$srv_pid" ]; then
  rm -f "$SUPERVISOR_PID_FILE" "$SERVER_PID_FILE"
  stop_sidecar
  say "服务没有在运行"
  exit 0
fi

# 先停守护进程：它把 SIGTERM 转给 node，等 node 写完状态退出后自己结束，不再重启
if [ -n "$sup_pid" ]; then
  say "停止守护进程（PID $sup_pid）"
  kill -TERM "$sup_pid" 2>/dev/null
  if ! wait_exit "$sup_pid" 15; then
    say "守护进程 15 秒内没有退出，强制结束"
    kill -KILL "$sup_pid" 2>/dev/null
  fi
fi

# 守护进程被强制结束或已经不在时，node 可能还在
if [ -n "$srv_pid" ] && kill -0 "$srv_pid" 2>/dev/null; then
  say "停止服务进程（PID $srv_pid）"
  kill -TERM "$srv_pid" 2>/dev/null
  if ! wait_exit "$srv_pid" 10; then
    say "服务进程 10 秒内没有退出，强制结束"
    kill -KILL "$srv_pid" 2>/dev/null
  fi
fi

rm -f "$SUPERVISOR_PID_FILE" "$SERVER_PID_FILE"
stop_sidecar
say "已停止"
