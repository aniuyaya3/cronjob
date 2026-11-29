#!/bin/sh
# 本地冒烟测试：wrangler dev + 本地靶站，验证全链路
set -u

BASE="${BASE:-http://127.0.0.1:8787}"
TARGET_PORT="${TARGET_PORT:-8999}"
JAR="$(mktemp)"
PASS=0
FAIL=0

ok()   { PASS=$((PASS+1)); printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  \033[31m✗\033[0m %s — %s\n' "$1" "${2:-}"; }

code() { printf '%s' "$1" | tail -1; }

expect() { # name expected actual body
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "期望 $2 实际 $3 $(printf '%s' "$4" | head -c 200)"; fi
}

echo "== 1. 静态资源 / 未授权访问 =="
R=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/")
expect "GET / 返回 200" 200 "$R"

R=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/urls")
expect "未登录 GET /api/urls 返回 401" 401 "$R"

echo "== 2. 登录 =="
BODY=$(curl -s -c "$JAR" -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"wrong"}' "$BASE/api/login")
R=$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"wrong"}' "$BASE/api/login")
expect "错误密码返回 401" 401 "$R"

R=$(curl -s -o /dev/null -w '%{http_code}' -c "$JAR" -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin123"}' "$BASE/api/login")
expect "正确密码返回 200" 200 "$R"

R=$(curl -s -b "$JAR" -o /dev/null -w '%{http_code}' "$BASE/api/urls")
expect "登录后 GET /api/urls 返回 200" 200 "$R"

echo "== 3. URL 增删改 =="
R=$(curl -s -b "$JAR" -H 'Content-Type: application/json' \
  -d "{\"url\":\"http://127.0.0.1:$TARGET_PORT/\",\"name\":\"本地靶站\",\"type\":\"24h_2m\"}" \
  "$BASE/api/urls")
printf '%s' "$R" | grep -q '"success":true' && ok "单个添加 URL" || bad "单个添加 URL" "$R"

R=$(curl -s -b "$JAR" -H 'Content-Type: application/json' \
  -d "{\"urls\":[{\"url\":\"http://127.0.0.1:$TARGET_PORT/two\",\"name\":\"批量A\",\"type\":\"24h_5m\"},{\"url\":\"http://127.0.0.1:$TARGET_PORT/three\",\"name\":\"批量B\",\"type\":\"scheduled\"}]}" \
  "$BASE/api/urls/batch")
printf '%s' "$R" | grep -q '"success":true' && ok "批量添加 2 个 URL" || bad "批量添加" "$R"

R=$(curl -s -b "$JAR" -H 'Content-Type: application/json' \
  -d '{"url":"ftp://x","name":"坏","type":"24h_2m"}' "$BASE/api/urls")
printf '%s' "$R" | grep -q '仅支持' && ok "拒绝非 http(s) URL" || bad "拒绝非 http(s)" "$R"

LIST=$(curl -s -b "$JAR" "$BASE/api/urls")
COUNT=$(printf '%s' "$LIST" | grep -o '"id":' | wc -l | tr -d ' ')
expect "列表返回 3 条" 3 "$COUNT"

FIRST=$(printf '%s' "$LIST" | sed -n 's/.*"urls":\[{"id":\([0-9]*\).*/\1/p')
if [ -n "$FIRST" ]; then
  R=$(curl -s -b "$JAR" -X PUT -H 'Content-Type: application/json' -d '{"active":false}' "$BASE/api/urls/$FIRST")
  printf '%s' "$R" | grep -q '"active":false' && ok "PUT 暂停 URL #$FIRST" || bad "PUT 暂停" "$R"

  R=$(curl -s -b "$JAR" -X PUT -H 'Content-Type: application/json' \
    -d "{\"url\":\"http://127.0.0.1:$TARGET_PORT/edited\",\"name\":\"改过名\",\"type\":\"24h_10m\"}" \
    "$BASE/api/urls/$FIRST/edit")
  printf '%s' "$R" | grep -q '改过名' && ok "PUT 编辑 URL" || bad "PUT 编辑" "$R"

  curl -s -b "$JAR" -X PUT -H 'Content-Type: application/json' -d '{"active":true}' "$BASE/api/urls/$FIRST" >/dev/null
else
  bad "解析列表 id" "$LIST"
fi

echo "== 4. tick 与抓取 =="
R=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/tick")
expect "无 token 调用 tick 返回 403" 403 "$R"

R=$(curl -s -o /dev/null -w '%{http_code}' -H 'x-tick-token: wrong' "$BASE/api/tick")
expect "错误 token 返回 403" 403 "$R"

T0=$(date +%s%N)
R=$(curl -s -H 'x-tick-token: dev-tick-token' "$BASE/api/tick")
T1=$(date +%s%N)
MS=$(( (T1 - T0) / 1000000 ))
printf '%s' "$R" | grep -q '"ok":true' && ok "正确 token tick 成功: $R" || bad "tick 成功" "$R"
[ "$MS" -lt 1500 ] && ok "tick 秒回 (${MS}ms)" || bad "tick 响应过慢" "${MS}ms"

R=$(curl -s -H 'x-tick-token: dev-tick-token' "$BASE/api/tick")
printf '%s' "$R" | grep -q 'too-soon' && ok "重复 tick 被幂等拦截" || bad "幂等拦截" "$R"

sleep 3
LOGS=$(curl -s -b "$JAR" "$BASE/api/logs?page=1&limit=50")
TOTAL=$(printf '%s' "$LOGS" | sed -n 's/.*"total":\([0-9]*\).*/\1/p')
[ "${TOTAL:-0}" -ge 1 ] && ok "日志已写入 (total=$TOTAL)" || bad "日志写入" "$LOGS"
printf '%s' "$LOGS" | grep -q '"status":200' && ok "抓取到 200 状态码" || bad "抓取状态码" "$LOGS"
printf '%s' "$LOGS" | grep -qE '"timestamp":"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}"' \
  && ok "timestamp 格式符合前端期望" || bad "timestamp 格式" "$LOGS"

echo "== 5. Telegram / 清理 =="
R=$(curl -s -b "$JAR" "$BASE/api/telegram/status")
printf '%s' "$R" | grep -q '"enabled":false' && ok "Telegram 未配置时 status 正常" || bad "tg status" "$R"

R=$(curl -s -b "$JAR" -X POST "$BASE/api/telegram/disable")
printf '%s' "$R" | grep -q '"pushEnabled":false' && ok "Telegram 暂停推送" || bad "tg disable" "$R"

R=$(curl -s -b "$JAR" -X DELETE "$BASE/api/logs")
printf '%s' "$R" | grep -q '"success":true' && ok "清空日志" || bad "清空日志" "$R"

R=$(curl -s -b "$JAR" -X DELETE "$BASE/api/urls/$FIRST")
printf '%s' "$R" | grep -q '"success":true' && ok "删除 URL" || bad "删除 URL" "$R"

R=$(curl -s -b "$JAR" -o /dev/null -w '%{http_code}' -X DELETE "$BASE/api/urls/999999")
expect "删除不存在的 URL 返回 404" 404 "$R"

echo "== 6. 登出 =="
curl -s -b "$JAR" -c "$JAR" -X POST "$BASE/api/logout" >/dev/null
R=$(curl -s -b "$JAR" -o /dev/null -w '%{http_code}' "$BASE/api/urls")
expect "登出后 GET /api/urls 返回 401" 401 "$R"

rm -f "$JAR"
echo
echo "结果: 通过 $PASS, 失败 $FAIL"
[ "$FAIL" -eq 0 ]
