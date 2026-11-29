# Auto-access-system on Cloudflare Workers

把 [eooce/Auto-access-system](https://github.com/eooce/Auto-access-system)（Express + node-cron + 本地 JSON）
改写成可以直接跑在 Cloudflare Workers 上的版本：**Hono + D1 + Cron Triggers / 外部 tick**。

前端 `public/` 三件套原封不动复用，UI 和交互跟原版一致。

---

## 先说清楚：哪些是你的，哪些是我的

| 文件 | 归属 | 仓库更新会不会碰 |
|---|---|---|
| `wrangler.toml` | **你的** | ❌ 不会。所有名字、ID、开关都在这里，我不改 |
| `.dev.vars` | **你的** | ❌ 不会（已在 `.gitignore`） |
| `wrangler.toml.example` | 我的 | ✅ 模板，只在这里改默认值 |
| `src/index.js` / `public/` / `schema.sql` / `scripts/` | 我的 | ✅ 会更新，逻辑改动都在这 |

Worker 叫什么、数据库叫什么，**完全由你决定**，代码里没有任何硬编码的名字。
想彻底让 `wrangler.toml` 脱离版本控制（推荐，这样以后连冲突都不会有）：

```bash
git rm --cached wrangler.toml
echo "wrangler.toml" >> .gitignore
git commit -m "chore: wrangler.toml 转为本地私有配置"
```

`.gitignore` 里已经预留了这一行，取消注释即可。

---

## 为什么不能原样部署，这里改了什么

| 原实现 | Workers 上的问题 | 本项目的做法 |
|---|---|---|
| `node-cron` / `setInterval` 常驻定时器 | Worker 没有常驻进程，请求结束即冻结 | Cron Trigger（每分钟）+ `GET /api/tick` 外部触发 |
| `fs.writeFileSync(urls.json)` | 没有可写文件系统 | D1（`urls` / `logs` / `config` 三张表） |
| `express-session` 内存会话 | 多 isolate，登录态会丢 | HMAC 签名 Cookie（7 天，HttpOnly） |
| `https.Agent({rejectUnauthorized:false})` | Workers 无法关闭 TLS 校验 | 去掉；自签证书站点会抓取失败（记 `CERTERROR`） |
| `express` 路由 | 跑不了 | Hono（API 路径与响应结构 1:1 对齐原版） |

## 架构

```
cron-job.org（可选，外部兜底）──┐
                                ├─→ GET /api/tick  ──┐
CF Cron Trigger（每分钟）───────┘                    │ 校验 token
                                                     ↓
                                   查 next_run 到期 → 原子抢占（UPDATE ... WHERE next_run <= now）
                                                     ↓
                                   立刻返回 {ok:true,due:N}   ← 平均 15ms
                                                     ↓ ctx.waitUntil()
                                   并发抓取（最多 40 个/次，8s 超时）
                                                     ↓
                                   批量写 logs + 失败推 Telegram（同 URL 10 分钟冷却）
```

**幂等**靠 `urls.next_run` 的原子 UPDATE 保证：CF cron 和 cron-job.org 同时打、或者重复打，都只会访问一次。

---

## 部署

### 0. 自检（推荐先跑）

```bash
npm install
cp wrangler.toml.example wrangler.toml     # 已经有自己的 wrangler.toml 就跳过
sh scripts/preflight.sh
```

它会读你的 `wrangler.toml`，检查名字填了没、`database_id` 是不是合法 UUID，
然后**按你的名字**生成下一步命令。`The string did not match the expected pattern`
这类报错基本都被它提前挡住。

### 1. 填你自己的名字和数据库

```bash
npx wrangler login
npx wrangler d1 create 你想起的库名        # 拿返回的 database_id
npx wrangler d1 list                      # 或者从现有库里挑一个
```

然后编辑 `wrangler.toml`（**这是你的文件，随便改**）：

```toml
name = "你想起的 Worker 名"                # 决定 deploy 更新哪个 Worker
[[d1_databases]]
binding = "DB"                            # 这个别改，代码里用的就是 DB
database_name = "你想起的库名"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"   # 必须是 UUID
```

> `database_id` 必须是带横线的 36 位 UUID。填占位符或库名会报
> `The string did not match the expected pattern.`

### 2. 建表（可以跳过）

```bash
npx wrangler d1 execute 你的库名 --remote --file=schema.sql
```

新版本 Worker 第一次收到请求会自己 `CREATE TABLE IF NOT EXISTS`，
所以**忘了跑也不会 500**，只是首请求多几十毫秒。

### 3. 设 secrets

```bash
npx wrangler secret put ADMIN_PASSWORD    # 登录密码，必填
npx wrangler secret put SESSION_SECRET    # openssl rand -hex 32
npx wrangler secret put TICK_TOKEN        # 可选，外部 tick 口令
```

### 4. 部署

```bash
npx wrangler deploy
```

打开 `https://<你的 Worker 名>.<你的子域>.workers.dev`，用 `ADMIN_USERNAME` + `ADMIN_PASSWORD` 登录。

> **建议 Workers Paid（$5/月）**：免费版单次调用 CPU 上限 10ms，抓 40 个 URL 时可能踩线；
> 付费版 30s，subrequest 上限也从 50 提到 1000。

---

## 接 cron-job.org（可选，但推荐当兜底）

CF 自带 cron 偶尔会延迟几分钟，加一个外部触发等于双保险。

1. [cron-job.org](https://cron-job.org) 新建 cronjob：
   - URL：`https://<你的 Worker 域名>/api/tick`
   - 间隔：**每 1 分钟**
   - 请求头：`X-Tick-Token: <你的 TICK_TOKEN>`
   - 失败通知：开启邮件
2. **给 `/api/tick` 加 WAF 白名单**（Cloudflare 面板 → Security → WAF → 自定义规则）：

   ```
   (http.request.uri.path eq "/api/tick" and not ip.src in {116.203.134.67 116.203.129.16 23.88.105.37 128.140.8.200 91.99.23.109})
   → Block
   ```
   IP 列表来自 `https://api.cron-job.org/executor-nodes.json`，会变，定期核对。

两个必须知道的坑：

- **cron-job.org 连续失败 25 次会自动停用 job**。所以 `/api/tick` 内部出错时也返回 `200 {ok:true,error:"logged"}`，绝不返回 5xx。
- cron-job.org 单次请求 **30 秒超时、只读 64KB 输出**。tick 已经秒回 + `waitUntil` 后台抓取，天然满足。

只用 cron-job.org 不想用 CF cron？把 `wrangler.toml` 里的 `[triggers]` 整段删掉即可。

---

## 本地开发 / 测试

```bash
cp wrangler.toml.example wrangler.toml     # 首次
cp .dev.vars.example .dev.vars             # 首次，本地默认密码 admin123
npx wrangler d1 execute 你的库名 --local --file=schema.sql   # 也可跳过
npm run dev                                # http://127.0.0.1:8787
```

```bash
node test/unit.mjs          # 纯逻辑单测（调度时段、间隔表、时间格式）—— 7 项
sh scripts/run-local.sh     # API 全链路冒烟（本地靶站 + wrangler dev）—— 25 项
sh scripts/smoke-cron.sh    # Cron Trigger + 与 tick 交叉去重 —— 4 项
```

实测：**36 项全通过**，`/api/tick` 15ms，打包 90.7 KiB（gzip 24 KiB）。

---

## 配置项

| 名称 | 位置 | 说明 |
|---|---|---|
| `name` | wrangler.toml | Worker 名，你定 |
| `ADMIN_USERNAME` | vars | 登录用户名，默认 `admin` |
| `ADMIN_PASSWORD` | secret | 登录密码，**必填** |
| `SESSION_SECRET` | secret | 会话签名密钥，**必填** |
| `TICK_TOKEN` | secret | `/api/tick` 令牌，不填则 tick 不可用 |
| `MAX_VISITS_PER_TICK` | vars | 单次 tick 最多抓多少，默认 40（免费版别超 45） |
| `TG_CHAT_ID` / `TG_BOT_TOKEN` | secret | Telegram 默认配置，UI 里设置会覆盖它 |

登录接口有 5 次失败锁 5 分钟的限制。

## API（与原版一致，前端零改动）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/login` `/api/logout` | 登录 / 登出 |
| GET/POST | `/api/urls` | 列表 / 添加 |
| POST | `/api/urls/batch` | 批量添加 |
| PUT | `/api/urls/:id` | 启用/暂停 |
| PUT | `/api/urls/:id/edit` | 编辑 |
| DELETE | `/api/urls/:id` | 删除 |
| GET/DELETE | `/api/logs` | 分页日志 / 清空 |
| GET/POST | `/api/telegram/status` `/config` `/clear` `/enable` `/disable` | Telegram |
| GET/POST | `/api/tick` | 调度入口（`X-Tick-Token`） |
| GET | `/api/health` | 健康检查 |

## 已知限制

1. **自签证书 / 非法证书的站点抓不了**——Workers 不允许关闭 TLS 校验。
2. **被 Cloudflare 反爬保护的站点可能返回 403**——Worker 出口 IP 是 CF 自己的网段，更容易被判成机器人。
3. 日志保留 72 小时（每 6 小时清理一次）。
4. `waitUntil` 响应后最多再跑 30 秒，单次 tick 有 25 秒软截止，超出的 URL 记 `SKIPPED` 顺延。
5. 请只对自己拥有或获授权的站点使用。cron-job.org 的 ToS 也明确要求这一点。

## 来源

- 上游：`eooce/Auto-access-system`（MIT），`public/` 静态资源直接复用。
- 本仓库只重写服务端（`src/index.js`）与调度/存储层。
