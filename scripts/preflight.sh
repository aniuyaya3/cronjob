#!/bin/sh
# 部署前自检：只读，不改任何文件，不联网（除 wrangler whoami 可选）
# 用法：sh scripts/preflight.sh
set -u
cd "$(dirname "$0")/.."

fail=0
good() { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad()  { fail=$((fail+1)); printf '  \033[31m✗\033[0m %s\n' "$1"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$1"; }

if [ ! -f wrangler.toml ]; then
  echo "找不到 wrangler.toml"
  echo "先执行：cp wrangler.toml.example wrangler.toml  然后填 REPLACE_ME"
  exit 1
fi

get() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"\(.*\)\"/\1/p" wrangler.toml | head -1; }

NAME=$(get name)
DBNAME=$(get database_name)
DBID=$(get database_id)
CRONS=$(grep -c 'crons' wrangler.toml 2>/dev/null || echo 0)

echo "== 你的配置（读自 wrangler.toml）=="
printf '  Worker 名  : %s\n' "${NAME:-<未设置>}"
printf '  D1 库名    : %s\n' "${DBNAME:-<未设置>}"
printf '  D1 ID      : %s\n' "${DBID:-<未设置>}"
printf '  cron 触发  : %s\n' "$([ "$CRONS" -gt 0 ] && echo '已配置（每天清理过期记录）' || echo '未配置，记录不会自动清理')"
echo

echo "== 检查 =="
case "$NAME" in
  ""|*REPLACE_ME*) bad "name 没填 —— deploy 会失败" ;;
  *) good "name = $NAME（deploy 会更新这个 Worker）" ;;
esac

case "$DBNAME" in
  ""|*REPLACE_ME*) bad "database_name 没填" ;;
  *) good "database_name = $DBNAME" ;;
esac

if echo "$DBID" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'; then
  good "database_id 是合法 UUID"
else
  bad "database_id 不是 UUID（现在是 '${DBID:-空}'，占位符会导致 The string did not match the expected pattern）"
fi

[ -f src/index.js ] && good "src/index.js 存在" || bad "src/index.js 缺失"
[ -d public ] && good "public/ 存在" || bad "public/ 缺失（UI 会 404）"

echo
echo "== 下一步命令（已替换成你的名字）=="
printf '  npx wrangler d1 execute %s --remote --file=schema.sql\n' "${DBNAME:-<库名>}"
printf '  npx wrangler deploy\n'
echo
echo "（建表这步可以跳过：新版本 Worker 首次请求会自动建表）"

echo
echo "== secrets 现状（需要已登录，失败可忽略）=="
if [ -x ./node_modules/.bin/wrangler ]; then WR=./node_modules/.bin/wrangler; else WR="npx wrangler"; fi
SECRETS=$(CI=true timeout 20 $WR secret list --name "${NAME:-}" 2>/dev/null)
if echo "$SECRETS" | grep -q '"name"'; then
  echo "$SECRETS" | grep -o '"name": *"[^"]*"' | sed 's/"name": *//; s/"//g' | sed 's/^/  /'
  warn "ADMIN_PASSWORD / SESSION_SECRET / CRONJOB_API_KEY 必须在上面列表里，否则登录 500 或无法建任务"
else
  warn "查不到（未登录或该 Worker 还不存在），跳过"
fi

echo
[ "$fail" -eq 0 ] && echo "自检通过" || echo "有 $fail 项需要修"
exit "$fail"
