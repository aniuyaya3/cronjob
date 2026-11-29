#!/bin/sh
# 验证 Cron Trigger（scheduled handler）链路 + 与 tick 的去重
set -u
cd "$(dirname "$0")/.."

JAR="$(mktemp)"
PASS=0
FAIL=0
ok()  { PASS=$((PASS+1)); printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  \033[31m✗\033[0m %s — %s\n' "$1" "${2:-}"; }
expect() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "期望 $2 实际 $3 $(printf '%s' "$4" | head -c 200)"; fi; }

STATE="${STATE:-/tmp/aas-dev-state}"
rm -rf "$STATE"
./node_modules/.bin/wrangler d1 execute auto-access --local --persist-to "$STATE" --file=schema.sql >/dev/null 2>&1 || { echo "D1 初始化失败"; exit 1; }

python3 scripts/target_server.py >/tmp/target.log 2>&1 &
TARGET_PID=$!
CI=true ./node_modules/.bin/wrangler dev --port 8787 --ip 127.0.0.1 --persist-to "$STATE" --test-scheduled >/tmp/wrangler-cron.log 2>&1 &
WD_PID=$!
cleanup() { kill "$WD_PID" 2>/dev/null; kill "$TARGET_PID" 2>/dev/null; wait "$WD_PID" 2>/dev/null; wait "$TARGET_PID" 2>/dev/null; }
trap cleanup EXIT INT TERM

i=0
while [ "$i" -lt 90 ]; do
  curl -s -o /dev/null "http://127.0.0.1:8787/api/health" && break
  i=$((i+1)); sleep 1
done
[ "$i" -lt 90 ] || { echo "未就绪"; tail -30 /tmp/wrangler-cron.log; exit 1; }

B="http://127.0.0.1:8787"

curl -s -c "$JAR" -H 'Content-Type: application/json' -d '{"username":"admin","password":"admin123"}' "$B/api/login" >/dev/null
curl -s -b "$JAR" -H 'Content-Type: application/json' \
  -d '{"url":"http://127.0.0.1:8999/cron","name":"cron靶站","type":"24h_2m"}' "$B/api/urls" >/dev/null
curl -s -b "$JAR" -X DELETE "$B/api/logs" >/dev/null

echo "== Cron Trigger =="
R=$(curl -s -o /dev/null -w '%{http_code}' "$B/__scheduled?cron=*+*+*+*+*")
expect "__scheduled 调用成功" 200 "$R"

sleep 3
LOGS=$(curl -s -b "$JAR" "$B/api/logs?page=1&limit=50")
T1=$(printf '%s' "$LOGS" | sed -n 's/.*"total":\([0-9]*\).*/\1/p')
expect "cron 触发后写入 1 条日志" 1 "${T1:-0}"

echo "== 去重：next_run 未到期不再访问 =="
curl -s -o /dev/null "$B/__scheduled?cron=*+*+*+*+*"
sleep 2
LOGS=$(curl -s -b "$JAR" "$B/api/logs?page=1&limit=50")
T2=$(printf '%s' "$LOGS" | sed -n 's/.*"total":\([0-9]*\).*/\1/p')
expect "再次 cron 不重复访问" 1 "${T2:-0}"

R=$(curl -s -H 'x-tick-token: dev-tick-token' "$B/api/tick")
printf '%s' "$R" | grep -q '"due":0' && ok "cron 与 tick 交叉不重复: $R" || bad "交叉去重" "$R"

echo
echo "结果: 通过 $PASS, 失败 $FAIL"
rm -f "$JAR"
[ "$FAIL" -eq 0 ]
