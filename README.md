# 站点监控 · Cloudflare Workers 版

一个跑在 Cloudflare Workers 上的轻量站点可用性监控：uptime-kuma 风格的心跳条和在线率，**零成本、零服务器**。

调度交给 [cron-job.org](https://cron-job.org) 的 REST API（每个监控项独立 cron，时间自己定），抓取和记录由 Worker 完成，数据存在 D1，前端是 Worker 里的静态页。

---

## 为什么这么设计

Workers 没有常驻进程，`setInterval` / `node-cron` 那套在这里跑不起来，所以「谁来按时叫醒 Worker」必须有外部角色。

| 方案 | 结果 |
| --- | --- |
| Workers Cron Trigger | 只能用 wrangler.toml 里写死的表达式，用户没法在网页上改频率 |
| 外部 ping 服务（cron-job.org） | ✅ 每个任务独立 cron、可在 UI 里改、有失败重试和日志 |

代价是 cron-job.org 会看到我们的回调地址 —— 但它**看不到被监控的站点**：它只请求 `https://你的worker/api/hit?id=3&k=<签名>`，真正的目标 URL 只存在 D1 里。`k` 是 `HMAC(SESSION_SECRET, "hit.<id>")`，猜不出来；换掉 `SESSION_SECRET` 全部失效。

**cron-job.org 免费账号 API 配额约 100 次/天**，所以本项目的原则是：**只在用户点按钮时调 API，绝不定时轮询**。

---

## 配额与消耗

### 两套定时任务的分工

| | 谁 | 干什么 | 在哪看 |
| --- | --- | --- | --- |
| CF Cron Trigger | Cloudflare | 每天 04:00 UTC 删 90 天前的检查记录，**不抓站** | CF 控制台 → Workers → 你的 Worker → Settings → Cron Triggers |
| cron-job.org | 外部 | 真正调度检查，每个监控项一个 job，标题 `[uptime] 名称`，URL 指向 `/api/hit` | cron-job.org 控制台 → Cronjobs |

两者不重叠：CF 只清理，cron-job.org 只调度。不需要自动清理的话，把 `wrangler.toml` 里的 `[triggers]` 整段删掉即可，其他功能不受影响。

### cron-job.org API（调度侧）

免费账号 **100 次 API 调用/天**（赞助会员 5000，可发邮件申请提高）。每次 HTTP 调用算 1 次，不分方法。另有限速：**创建任务 `PUT /jobs` 1 次/秒、5 次/分钟**，其余接口 5 次/秒。

| 操作 | 消耗次数 |
| --- | --- |
| 新建监控 | 1 |
| 编辑 / 暂停 / 启用 | 1 |
| 删除监控 | 1 |
| 同步检查（一次拉回全部 job） | 1 |
| 迁移 N 条旧记录 | N |
| **定时检查真正执行** | **0** |

定时执行不消耗 API 配额——那是 job 在跑，不是你在调 API。所以日常用是「点一下按钮 = 1 次」，一天几次；唯一会烧配额的是批量迁移。撞上 429 时会按 `Retry-After` 自动等一会儿重试两次，批量导入不至于卡死在第六条。

### Cloudflare（执行侧）

| 项目 | 每次检查 | 免费额度 |
| --- | --- | --- |
| Worker 请求 | 1 | 10 万次/天 |
| D1 写入行数 | 2（写 checks + 更新 monitors） | 10 万行/天 |
| 出站 fetch | 1 | 不单独计费 |

10 个监控 × 每 5 分钟 = 2880 次/天，约占 Worker 额度的 3%、D1 写入额度的 6%。

---

## 功能

- 状态页（公开）：30 天心跳条、24h / 7d / 30d 在线率、平均响应时间、最近检查
- 管理页（登录后）：增删改监控项、暂停/启用、立即测试、cron 表达式预设
- 每个监控项自动在 cron-job.org 建/改/删 job，本地与远端保持一致
- 期望状态码（`2xx` / `200` / `200-299` / `2xx,3xx`）、内容关键字校验、超时设置
- 故障推送 Telegram（10 分钟冷却），恢复时立刻再推一条
- 检查记录保留 90 天，每天由 Cron Trigger 自动清理

---

## 部署

### 0. 准备

```bash
npm install
```

需要一个 Cloudflare 账号（免费版够用）和一个 [cron-job.org](https://cron-job.org) 账号（免费）。

### 1. 拿 cron-job.org 的 API key

登录 cron-job.org → 右上角 **Settings** → **API key** → 复制。

> 这个 key 有全部 job 的读写权限，只存在 Worker 的 secret 里。

### 2. 建 D1 库

```bash
npx wrangler d1 create cron
```

把返回的 `database_id` 填进 `wrangler.toml`（或先 `cp wrangler.toml.example wrangler.toml` 再填三处 `REPLACE_ME`）。

> 建表不用手动做：Worker 第一次请求会自动建。

### 3. 登录 Cloudflare

```bash
npx wrangler login
```

### 4. 设置 secrets

```bash
npx wrangler secret put ADMIN_PASSWORD      # 登录密码，自己定
npx wrangler secret put SESSION_SECRET      # openssl rand -hex 32
npx wrangler secret put CRONJOB_API_KEY     # 第 1 步复制的 key
```

可选：`TG_CHAT_ID`、`TG_BOT_TOKEN`（Telegram 告警）。

### 5. 部署

```bash
npx wrangler deploy
```

打开 `https://<worker>.<你的子域>.workers.dev`，点右上角「登录」，用 `admin` + 你设的密码进去，新建第一个监控。

### 6. 自检

```bash
sh scripts/preflight.sh          # 检查配置是否填全
npx wrangler tail                # 看实时日志
```

管理页点「同步检查」可以核对本地 job 与 cron-job.org 是否一致（消耗 1 次 API 配额）。

---

## 页面

- `/` 状态页：所有监控项的心跳条，鼠标悬停看当天成功率
- `#/admin` 管理页：需要登录

心跳条颜色：绿=当天全部正常，黄=部分失败，红=全挂，深灰=没数据。

---

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/status` | 状态页数据（公开） |
| `POST` | `/api/login` | 登录，下发 `aas_session` cookie |
| `POST` | `/api/logout` | 登出 |
| `GET` | `/api/monitors` | 监控项列表 + 统计（需登录） |
| `POST` | `/api/monitors` | 新建（同时在 cron-job.org 建 job） |
| `PUT` | `/api/monitors/:id` | 编辑（同步远端 job） |
| `POST` | `/api/monitors/:id/toggle` | 暂停 / 启用 |
| `POST` | `/api/monitors/:id/test` | 立即检查一次（来源记为 `manual`，会计入统计） |
| `DELETE` | `/api/monitors/:id` | 删除（同时删远端 job 和历史） |
| `GET` | `/api/monitors/:id/checks` | 最近检查明细 |
| `GET` | `/api/hit?id=&k=` | **cron-job.org 回调**，验签后抓取并落库 |
| `GET` | `/api/migrate/legacy` | 查看 1.x 旧数据待迁移数量 |
| `POST` | `/api/migrate/legacy` | 把旧 `urls` 表导入成监控项（幂等） |
| `POST` | `/api/cron/sync` | 拉远端 job 列表核对一致性 |
| `GET` | `/api/health` | 存活探针 |

`/api/hit` 永远返回 200（抓取失败也返回 200，用 `ok:false` 表达）—— cron-job.org 连续失败会自动停用 job，告警交给本站更可控。

---

## 本地开发

```bash
cp .dev.vars.example .dev.vars     # 填密码和 SESSION_SECRET
npx wrangler dev
```

不配 `CRONJOB_API_KEY` 也能跑，只是新建监控时会提示「未调度」，你可以手动 `curl '/api/hit?id=1&k=...'` 触发检查。

## 测试

```bash
npm test          # 29 项：cron 解析/回写/描述、请求体、状态码匹配
npm run test:e2e  # 29 项：真 workerd + 真 D1 + 假 cron-job.org + 假靶站
```

端到端测试会起一个假的 cron-job.org（记录收到的每个请求）和假靶站，验证：登录鉴权、建 job 的请求体、`/api/hit` 抓取与落库、在线率计算（含 2/3 = 66.67%）、关键字匹配、编辑/暂停/删除是否同步到远端。

---

## 数据

`monitors` 监控项（含 `job_id` 对应 cron-job.org 的任务）、`checks` 每次检查一行、`config` 登录锁定计数等杂项。

清理：`DELETE FROM checks WHERE ts < now - 90天`，每天 04:00 UTC 由 Cron Trigger 执行。

---

## 从 1.x 升级

1.x 是「自动访问器」（`urls` / `logs` 两张表、CF Cron 每分钟 tick）。2.x 换成了监控语义，表结构全新：

```bash
npx wrangler d1 execute cron --remote --file=schema.sql   # 建新表
npx wrangler deploy
```

部署完打开管理页，如果库里还有 `urls` 表，顶部会出现「检测到旧版数据」的横幅，点一下就把旧记录导入成监控项，**间隔自动换算**：

| 旧 type | 新 cron |
| --- | --- |
| `24h_2m` / `24h` | `*/2 * * * *` |
| `24h_5m` | `*/5 * * * *` |
| `24h_10m` | `*/10 * * * *` |
| `24h_30m` | `*/30 * * * *` |
| `24h_1h` | `0 * * * *` |
| `scheduled`（1:00-6:00 暂停） | `*/2 0,6-23 * * *` |

导入时按 URL 去重，重复点不会产生重复记录；每条都会顺带在 cron-job.org 建好任务。旧 `logs` 表的历史不迁移（语义不同：那边记的是「访问成功」，这边记的是「检查结果」）。

旧表不会被自动删除，也不再被读写。确认不需要旧数据后可以手动清掉：

```sql
DROP TABLE IF EXISTS urls;
DROP TABLE IF EXISTS logs;
```

`TICK_TOKEN`、`MAX_VISITS_PER_TICK` 这些配置项已经废弃，可以删。

## 常见问题

**deploy 之后多出一个新 Worker？**
`wrangler.toml` 的 `name` 必须和线上已有的名字一致，否则 deploy 会新建。

**`no such table: monitors`？**
旧版本部署过、表结构还是老的。跑一次 `npx wrangler d1 execute cron --remote --file=schema.sql`，或者随便访问一次首页让自动建表跑起来。

**建了监控但一直「待检查」？**
cron-job.org 还没到点，或者 `CRONJOB_API_KEY` 没设（新建时会提示「未调度」）。点「同步检查」看远端有没有这个 job。

**cron-job.org 上的任务被自动停用了？**
它对连续失败的 job 会自动禁用。检查 Worker 是否可访问（`/api/health`），恢复后重新启用 job 即可。

---

## 安全

- 密码用常数时间比较，连续 5 次失败锁 5 分钟
- 会话是 HMAC 签名的无状态 cookie（7 天），没有服务端 session 表
- `/api/hit` 用 HMAC 派生的一次性 key，未签名请求一律 403
- 目标站 URL 不出现在 cron-job.org 的任务里
- 建议部署后把 `wrangler.toml` 从 git 里移除（`git rm --cached wrangler.toml`），它含你的 `database_id`
