#!/usr/bin/env bash
# 停止规则管理网页
set -uo pipefail
cd "$(dirname "$0")" || exit 1
APP_DIR="$(pwd)"

if [ -f rules-ui.env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./rules-ui.env
  set +a
fi
PORT="${PORT:-3085}"

# 找准进程：优先 pid 文件，否则扫 /proc 里"cwd 是本目录 + cmdline 含 server.js"的进程
find_pid() {
  local p cmd
  if [ -f data/server.pid ]; then
    p="$(tr -dc '0-9' < data/server.pid 2>/dev/null)"
    if [ -n "${p}" ] && [ -d "/proc/${p}" ] && [ "$(readlink -f "/proc/${p}/cwd" 2>/dev/null)" = "${APP_DIR}" ]; then
      echo "${p}"
      return
    fi
  fi
  for d in /proc/[0-9]*; do
    p="${d#/proc/}"
    [ "${p}" = "$$" ] && continue
    cmd="$(tr '\0' ' ' < "${d}/cmdline" 2>/dev/null)"
    case "${cmd}" in *server.js*) ;; *) continue ;; esac
    [ "$(readlink -f "${d}/cwd" 2>/dev/null)" = "${APP_DIR}" ] || continue
    echo "${p}"
    return
  done
}

PID="$(find_pid)"

if [ -z "${PID}" ]; then
  echo "没有在运行"
  rm -f data/server.pid
  exit 0
fi

OWNER="$(ps -o user= -p "${PID}" 2>/dev/null | tr -d ' ')"
echo "发现进程 ${PID}（属主 ${OWNER}）"

if ! kill "${PID}" 2>/dev/null; then
  echo "无法结束进程：当前用户 $(id -un) 无权操作 ${OWNER} 的进程。" >&2
  echo "请用 sudo 停止：sudo kill ${PID}" >&2
  echo "（pid 文件已保留，便于排查）" >&2
  exit 1
fi

for _ in $(seq 1 25); do
  kill -0 "${PID}" 2>/dev/null || break
  sleep 0.2
done
if kill -0 "${PID}" 2>/dev/null; then
  kill -9 "${PID}" 2>/dev/null || true
  sleep 0.3
fi

if kill -0 "${PID}" 2>/dev/null; then
  echo "进程 ${PID} 仍在运行，可能需要 sudo。" >&2
  exit 1
fi

rm -f data/server.pid

if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -q ":${PORT} "; then
  echo "进程已停止，但端口 ${PORT} 仍被占用（可能是别的进程，用 ss -ltnp 查看）" >&2
  exit 1
fi

echo "已停止（PID ${PID}，端口 ${PORT} 已释放）"
