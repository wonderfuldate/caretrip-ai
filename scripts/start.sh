#!/usr/bin/env bash
# 孝行：在虚拟机上启动服务（需求 25.2、25.4、25.7）。在发布包目录里执行 ./scripts/start.sh
#
# - 读取 .env；命令行传入的环境变量优先，例如 HTTP_PORT=18090 ./scripts/start.sh
# - 默认 HTTP 8080、HTTPS 8443（自签名证书由服务启动时生成在 data/certs/）
# - node 优先用发布包自带的 runtime/node/bin/node，其次用 PATH 里的 node，需要 22.12 及以上
# - 后台运行守护循环：node 退出后 2 秒自动重启，服务启动时从 data/state.json 恢复演示状态
# - 日志 logs/server.log；守护进程 PID 在 run/supervisor.pid，node 进程 PID 在 run/server.pid
# - 语音识别小服务（scripts/asr-sidecar/，glibc 低于 2.32 的机器用，见 DEPLOY.md）：config/models.json 的 asr 是
#   custom-http 并指向 127.0.0.1:18300（端口可用 ASR_SIDECAR_PORT 改）时一起启动；.env 里 ASR_SIDECAR=1 强制启动，=0 不启动
# 停止：./scripts/stop.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

LOG_DIR="$ROOT/logs"
RUN_DIR="$ROOT/run"
LOG_FILE="$LOG_DIR/server.log"
SUPERVISOR_PID_FILE="$RUN_DIR/supervisor.pid"
SERVER_PID_FILE="$RUN_DIR/server.pid"
SERVER_ENTRY="dist/server/index.mjs"
SHERPA_DIR="$ROOT/node_modules/sherpa-onnx-linux-x64"
RESTART_DELAY=2
LOG_ROTATE_BYTES=$((50 * 1024 * 1024))
ASR_SIDECAR_RUN="$ROOT/scripts/asr-sidecar/run.sh"
ASR_PID_FILE="$RUN_DIR/asr.pid"
ASR_LOG_FILE="$LOG_DIR/asr.log"
# 与服务端一致：这些变量在命令行里设置时优先于 .env
ENV_KEYS="OPENAI_BASE_URL OPENAI_API_KEY HTTP_PORT HTTPS_PORT DATA_DIR WEB_DIR MODELS_CONFIG TLS_CERT_FILE TLS_KEY_FILE TLS_HOSTS ASR_SIDECAR ASR_SIDECAR_PORT PYTHON"

say() { printf '[xiaoxing] %s\n' "$*"; }
die() {
  printf '[xiaoxing] 错误：%s\n' "$*" >&2
  exit 1
}
now() { date '+%Y-%m-%d %H:%M:%S'; }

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

load_env() {
  [ -f .env ] || return 0
  if grep -q $'\r' .env; then
    sed -i 's/\r$//' .env
    say ".env 含 Windows 换行（CR），已转换为 LF"
  fi
  local saved=() key
  for key in $ENV_KEYS; do
    if [ -n "${!key:-}" ]; then saved+=("$key=${!key}"); fi
  done
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
  local kv
  for kv in ${saved[@]+"${saved[@]}"}; do export "$kv"; done
}

pick_node() {
  local bundled="$ROOT/runtime/node/bin/node"
  NODE=""
  if [ -f "$bundled" ]; then
    [ -x "$bundled" ] || chmod +x "$bundled" 2>/dev/null || true
    if "$bundled" -v >/dev/null 2>&1; then
      NODE="$bundled"
    else
      say "警告：发布包自带的 runtime/node/bin/node 无法运行（常见原因：系统 glibc 低于 2.28），改用 PATH 里的 node"
    fi
  fi
  if [ -z "$NODE" ]; then
    NODE="$(command -v node 2>/dev/null || true)"
    [ -n "$NODE" ] || die "找不到 Node.js：发布包里没有可用的 runtime/node/bin/node，PATH 里也没有 node。请安装 Node.js 22.12 及以上"
  fi
  local version major minor
  version="$("$NODE" -p 'process.versions.node' 2>/dev/null)" || die "无法运行 $NODE"
  IFS=. read -r major minor _ <<<"$version"
  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 12 ]; }; then
    die "Node.js 版本 $version 太低（$NODE），需要 22.12 及以上"
  fi
  NODE_VERSION="$version"
}

# 端口是否已被监听（有 ss 或 netstat 时检查；都没有时跳过）
port_in_use() {
  local port="$1" listening=""
  if command -v ss >/dev/null 2>&1; then
    listening="$(ss -ltn 2>/dev/null | awk 'NR > 1 { print $4 }' || true)"
  elif command -v netstat >/dev/null 2>&1; then
    listening="$(netstat -ltn 2>/dev/null | awk 'NR > 2 { print $4 }' || true)"
  else
    return 1
  fi
  grep -Eq "[:.]${port}\$" <<<"$listening"
}

# 是否要启动语音识别小服务：ASR_SIDECAR=1/0 强制开关；没设置时看 config/models.json 的 asr 是否指向本机小服务
sidecar_wanted() {
  case "${ASR_SIDECAR:-}" in
    1 | yes | true | on)
      [ -f "$ASR_SIDECAR_RUN" ] && return 0
      say "警告：ASR_SIDECAR=1，但没有 scripts/asr-sidecar/run.sh"
      return 1
      ;;
    0 | no | false | off) return 1 ;;
  esac
  [ -f "$ASR_SIDECAR_RUN" ] || return 1
  "$NODE" -e '
    const [file, port] = process.argv.slice(1);
    const asr = JSON.parse(require("fs").readFileSync(file, "utf8")).features?.asr;
    const u = new URL(asr?.options?.url ?? "");
    const p = u.port || (u.protocol === "https:" ? "443" : "80");
    process.exit(asr?.provider === "custom-http" && ["127.0.0.1", "localhost"].includes(u.hostname) && p === port ? 0 : 1);
  ' "${MODELS_CONFIG:-config/models.json}" "$ASR_SIDECAR_PORT" >/dev/null 2>&1
}

# 后台启动语音识别小服务，最多等 30 秒看到就绪日志；起不来只警告，不影响主服务
start_sidecar() {
  local pid offset
  pid="$(read_pid "$ASR_PID_FILE")"
  if pid_matches "$pid" "asr-sidecar/run.sh"; then
    say "语音识别小服务已在运行（守护进程 PID $pid）"
    return 0
  fi
  touch "$ASR_LOG_FILE"
  offset="$(wc -c <"$ASR_LOG_FILE" | tr -d ' ')"
  ASR_SIDECAR_PORT="$ASR_SIDECAR_PORT" nohup bash "$ASR_SIDECAR_RUN" >/dev/null 2>&1 </dev/null &
  pid=$!
  say "启动语音识别小服务（守护进程 PID $pid，127.0.0.1:$ASR_SIDECAR_PORT，日志 logs/asr.log）"
  for _ in $(seq 1 60); do
    sleep 0.5
    case "$(tail -c +$((offset + 1)) "$ASR_LOG_FILE" 2>/dev/null || true)" in *"ASR 已就绪"*)
      say "语音识别小服务已就绪"
      return 0
      ;;
    esac
    if ! kill -0 "$pid" 2>/dev/null; then
      tail -n 10 "$ASR_LOG_FILE" >&2 || true
      say "警告：语音识别小服务没有起来（见上面的日志），服务端语音识别会失败，其他功能不受影响"
      return 0
    fi
  done
  say "警告：30 秒内没有看到语音识别小服务就绪，请查看：tail -n 50 logs/asr.log"
}

rotate_log() {
  [ -f "$LOG_FILE" ] || return 0
  local size
  size="$(wc -c <"$LOG_FILE" | tr -d ' ')"
  if [ "$size" -gt "$LOG_ROTATE_BYTES" ]; then
    mv -f "$LOG_FILE" "$LOG_FILE.1"
    say "日志超过 50MB，已改名为 logs/server.log.1"
  fi
}

# 守护循环：由 start.sh 用 nohup 在后台启动，输出写入 logs/server.log
supervise() {
  set +e
  local child="" stopping=0 runs=0 code=0
  trap 'stopping=1; if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null; fi' TERM INT HUP
  echo "$$" >"$SUPERVISOR_PID_FILE"
  say "$(now) 守护进程启动（PID $$），node：$NODE"
  while [ "$stopping" -eq 0 ]; do
    runs=$((runs + 1))
    say "$(now) 启动服务（第 $runs 次）"
    "$NODE" --enable-source-maps "$SERVER_ENTRY" &
    child=$!
    echo "$child" >"$SERVER_PID_FILE"
    wait "$child"
    code=$?
    # 收到停止信号时 wait 会提前返回，继续等 node 自己退出
    while kill -0 "$child" 2>/dev/null; do
      wait "$child"
      code=$?
    done
    child=""
    rm -f "$SERVER_PID_FILE"
    [ "$stopping" -eq 0 ] || break
    say "$(now) 服务退出（退出码 $code），${RESTART_DELAY} 秒后重启"
    sleep "$RESTART_DELAY"
  done
  rm -f "$SUPERVISOR_PID_FILE" "$SERVER_PID_FILE"
  say "$(now) 守护进程已停止"
}

if [ "${1:-}" = "--supervise" ]; then
  NODE="${XIAOXING_NODE:?}"
  supervise
  exit 0
fi

mkdir -p "$LOG_DIR" "$RUN_DIR"

sup_pid="$(read_pid "$SUPERVISOR_PID_FILE")"
if pid_matches "$sup_pid" "start.sh"; then
  say "服务已在运行（守护进程 PID $sup_pid）。重启请先执行 ./scripts/stop.sh；日志：tail -f logs/server.log"
  exit 0
fi
rm -f "$SUPERVISOR_PID_FILE" "$SERVER_PID_FILE"

load_env
: "${HTTP_PORT:=8080}"
: "${HTTPS_PORT:=8443}"
: "${ASR_SIDECAR_PORT:=18300}"
export HTTP_PORT HTTPS_PORT

[ -f "$SERVER_ENTRY" ] || die "找不到 $SERVER_ENTRY，请确认在发布包目录里执行"
pick_node

if [ -d "$SHERPA_DIR" ]; then
  export LD_LIBRARY_PATH="$SHERPA_DIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
else
  say "警告：没有 node_modules/sherpa-onnx-linux-x64，语音识别不可用"
fi

if port_in_use "$HTTP_PORT"; then
  die "HTTP 端口 $HTTP_PORT 已被占用。查看占用：ss -ltnp | grep :$HTTP_PORT；或在 .env 里改 HTTP_PORT"
fi
if port_in_use "$HTTPS_PORT"; then
  say "警告：HTTPS 端口 $HTTPS_PORT 已被占用，HTTPS 会启动失败，只提供 HTTP（在 .env 里改 HTTPS_PORT）"
fi
[ -n "${OPENAI_API_KEY:-}" ] || say "警告：没有配置 OPENAI_API_KEY，AI 功能不可用（cp .env.example .env 后填写）"

if sidecar_wanted; then start_sidecar; fi

rotate_log
touch "$LOG_FILE"
log_offset="$(wc -c <"$LOG_FILE" | tr -d ' ')"

XIAOXING_NODE="$NODE" nohup bash "$ROOT/scripts/start.sh" --supervise >>"$LOG_FILE" 2>&1 </dev/null &
sup_pid=$!
echo "$sup_pid" >"$SUPERVISOR_PID_FILE"
say "已在后台启动（守护进程 PID $sup_pid，Node.js $NODE_VERSION：$NODE）"

# 最多等 20 秒，看到 HTTP 已启动的日志再打印地址
started=0
for _ in $(seq 1 40); do
  sleep 0.5
  recent="$(tail -c +$((log_offset + 1)) "$LOG_FILE" 2>/dev/null || true)"
  case "$recent" in *"HTTP 已启动"*)
    started=1
    break
    ;;
  esac
  if ! kill -0 "$sup_pid" 2>/dev/null; then
    tail -n 30 "$LOG_FILE" >&2 || true
    die "守护进程已退出，见上面的日志"
  fi
done
if [ "$started" -eq 0 ]; then
  say "警告：20 秒内没有看到启动完成的日志，请查看：tail -n 50 logs/server.log"
  tail -n 20 "$LOG_FILE" || true
fi

ip="$(hostname -I 2>/dev/null | awk '{ print $1 }' || true)"
[ -n "$ip" ] || ip="127.0.0.1"
say "子女端：http://$ip:$HTTP_PORT/child    https://$ip:$HTTPS_PORT/child"
say "长辈端：http://$ip:$HTTP_PORT/elder    https://$ip:$HTTPS_PORT/elder"
say "HTTPS 用自签名证书，首次访问时在浏览器里确认一次；页面要用麦克风时走 HTTPS"
say "日志：tail -f logs/server.log    停止：./scripts/stop.sh"
