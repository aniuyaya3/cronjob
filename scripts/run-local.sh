#!/bin/sh
# 本地验证：起一个靶站 + wrangler dev，跑冒烟测试，然后收尾
set -u
cd "$(dirname "$0")/.."

STATE="${STATE:-/tmp/aas-dev-state}"
rm -rf "$STATE"
./node_modules/.bin/wrangler d1 execute auto-access --local --persist-to "$STATE" --file=schema.sql >/dev/null 2>&1 || { echo "D1 初始化失败"; exit 1; }

python3 scripts/target_server.py >/tmp/target.log 2>&1 &
TARGET_PID=$!

CI=true ./node_modules/.bin/wrangler dev --port 8787 --ip 127.0.0.1 --persist-to "$STATE" >/tmp/wrangler-dev.log 2>&1 &
WD_PID=$!

cleanup() {
  kill "$WD_PID" 2>/dev/null
  kill "$TARGET_PID" 2>/dev/null
  wait "$WD_PID" 2>/dev/null
  wait "$TARGET_PID" 2>/dev/null
}
trap cleanup EXIT INT TERM

READY=0
i=0
while [ "$i" -lt 90 ]; do
  if curl -s -o /dev/null "http://127.0.0.1:8787/api/health"; then READY=1; break; fi
  i=$((i+1))
  sleep 1
done

if [ "$READY" -ne 1 ]; then
  echo "wrangler dev 未就绪，日志："
  tail -40 /tmp/wrangler-dev.log
  exit 1
fi

echo "wrangler dev 就绪 (${i}s)"
sh scripts/smoke.sh
RESULT=$?
echo "---- wrangler dev 日志尾部 ----"
tail -30 /tmp/wrangler-dev.log
exit "$RESULT"
