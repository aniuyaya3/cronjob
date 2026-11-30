<div align="center">

# 站点监控

**跑在 Cloudflare Workers 上的轻量站点可用性监控 —— 零服务器、零成本、5 分钟上线。**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![D1](https://img.shields.io/badge/D1-SQLite-003B57?logo=sqlite&logoColor=white)](https://developers.cloudflare.com/d1/)
[![tests](https://img.shields.io/badge/tests-42%20unit%20%2B%2081%20e2e-brightgreen)](#测试)
[![GitHub stars](https://img.shields.io/github/stars/aniuyaya3/cronjob?style=social)](https://github.com/aniuyaya3/cronjob/stargazers)

[功能](#功能) · [快速开始](#快速开始) · [部署](#部署) · [配置](#配置) · [API](#api) · [安全](#安全) · [FAQ](#faq)

</div>

---

## 这是什么

一个跑在 **Cloudflare Workers + D1** 上的站点监控。打开网页就能看到每个站点的状态、最近 40 次心跳、成功率和响应时间；站点挂了推 Telegram，恢复了也推。

不需要 VPS、不需要 Docker、不需要数据库运维。免费额度足够监控几十个站点：10 个站 × 每 5 分钟一次 ≈ 每天 2880 次检查，只占 Workers 免费额度的 3%、D1 写入额度的 6%。

**适合：** 个人站长、独立开发者、小团队 —— 想盯几个站，又不想为 uptime-kuma 专门养一台服务器的人。

### 和 uptime-kuma 比

| | 本项目 | uptime-kuma |
| --- | --- | --- |
| 部署 | `wrangler deploy`，无服务器 | 需要 VPS / Docker |
| 成本 | Cloudflare 免费额度 | 服务器 + 域名 + 运维 |
| 数据 | D1（SQLite），自动清理 90 天前记录 | 本地 SQLite |
| 告警 | Telegram 内置 | 通知渠道更丰富 |
| 体量 | 单个 Worker + 静态页 | 功能全、插件多 |

不是要替代 uptime-kuma，而是「不想养服务器」场景下的轻量选择。

---

## 功能

### 监控

- HTTP / HTTPS 可用性检查，支持自定义请求方法
- 期望状态码：`2xx` / `200` / `200-299` / `2xx,3xx`
- 内容关键字校验、超时设置（默认 15 秒）
- **失败重试**：0–5 次、间隔 1–30 秒，避免一次网络抖动就记故障（最终耗时和尝试次数都会记录）
- 每个监控独立 cron 表达式和时区（默认 `Asia/Shanghai`）
- 检查记录保留 90 天，每天 04:00 自动清理

### 调度：三种模式，逐项可选

| 模式 | 谁触发 | 统计 | 说明 |
| --- | --- | --- | --- |
| **cron-job.org 定时** | cron-job.org → `/api/hit` | ✅ | 默认。每个任务独立 job，可在 cron-job.org 后台看执行日志 |
| **CF 定时** | Worker 每分钟 tick | ✅ | 不依赖第三方。每次最多派发 20 个，超出进队列顺延到下一分钟 |
| **直连 cron-job.org** | cron-job.org → 目标站 | ❌ | 仅纳管已有任务：不改远端、不统计、不上公开状态页 |

- **双向同步**：页面上删 = 远端删；远端删了 = 同步时标记「远端任务已消失」，一键重建
- **纳管已有任务**：可「仅纳管」（远端一个字不改），也可「接管并统计」（把远端 URL 改成经本站 `/api/hit`），随时能「改回直连」
- 每天 03:00 自动核对 cron-job.org，04:00 清理旧记录

### 告警

- Telegram 故障推送，10 分钟冷却；恢复时立刻再推一条
- 设置页填 Bot Token + Chat ID，存 D1，接口只回掩码；带「发送测试消息」按钮
- 可全局关闭推送；单个监控也能设 `alert=false`，故障和恢复都静默

### 界面

- **公开状态页**：状态标在左、标题紧随其后、成功率与响应时间靠右；下面是最近 40 次检查的心跳条
- **标题即链接**：开启「显示目标域名」后，标题本身变成指向目标站的链接（不额外显示域名文本）；关闭后只显示名称和状态，不暴露监控地址
- **管理页**：增删改、暂停/启用、立即测试、cron 表达式预设、拖拽排序、批量删除
- 深色 / 浅色主题，跟随系统或手动切换
- 登录页不预填用户名；支持 Cloudflare Turnstile

### 安全

- 密码常数时间比较；登录失败按单 IP（5 次 / 5 分钟）+ 全局（10 次触发人机验证）双重计数，D1 原子累加，换 IP / 并发撞库都洗不掉
- HMAC 签名的无状态会话 cookie（7 天），没有服务端 session 表
- `SESSION_SECRET` 缺失或短于 16 位时，登录和所有需鉴权接口直接 500，不退回默认串
- `/api/hit` 用 HMAC 派生 key 验签；验签失败也返回 200 + `ok:false`，避免 cron-job.org 自动停用 job
- 目标站 URL 不出现在 cron-job.org 的任务里
- 密钥轮换支持 `SESSION_SECRET_NEXT` 无空窗过渡，详见[密钥轮换](#密钥轮换)

---

## 架构

```mermaid
flowchart LR
  U[访客] -->|GET /| W[Cloudflare Worker<br/>Hono + 静态页]
  A[管理员] -->|登录 / 管理| W
  CF[CF Cron<br/>每分钟 tick] -->|派发 CF 定时任务| W
  CJ[cron-job.org] -->|GET /api/hit?id&k| W
  W -->|抓取| T[被监控站点]
  W -->|故障 / 恢复| TG[Telegram Bot]
  W -->|PATCH /jobs| CJ
  W <--> D[(D1<br/>monitors / checks / config)]
```

Workers 没有常驻进程，`setInterval` / `node-cron` 那套在这里跑不起来，所以「谁来按时叫醒 Worker」必须有外部角色。两种调度共用同一套抓取、统计、告警逻辑，区别只在于谁负责叫醒：

- **CF Cron Trigger**：表达式写死在 `wrangler.toml`，但 Worker 每分钟 tick 一次、内部按各监控的 cron 命中派发，等于支持任意频率
- **cron-job.org**：每个任务独立 job，有执行日志和失败重试，任务列表可在它后台核对

cron-job.org 只看到 `https://你的worker/api/hit?id=3&k=<签名>`，看不到被监控的站点。`k = HMAC(SESSION_SECRET, "hit.<id>")`，猜不出来；换掉 `SESSION_SECRET` 会让旧 `k` 失效，所以轮换要按下面的步骤走过渡。

---

## 快速开始

```bash
# 1. 克隆并安装
git clone https://github.com/aniuyaya3/cronjob.git
cd cronjob
npm install

# 2. 建 D1 库，把返回的 database_id 填进 wrangler.toml
npx wrangler d1 create cron

# 3. 配置（首次从模板复制）
cp wrangler.toml.example wrangler.toml   # 改 name / database_name / database_id
npx wrangler secret put ADMIN_PASSWORD   # 登录密码
npx wrangler secret put SESSION_SECRET   # openssl rand -hex 32
npx wrangler secret put CRONJOB_API_KEY  # cron-job.org → Settings → API key

# 4. 部署
npx wrangler deploy
```

打开 `https://<worker>.<你的子域>.workers.dev` 看状态页，进 `/login` 登录（用户名默认 `admin`），新建第一个监控。

> 表不用手动建：Worker 第一次请求会自动建表。想手动执行也可以：`npm run db:init`。

---

## 部署

### 0. 准备

- 一个 Cloudflare 账号（免费版够用）
- 一个 [cron-job.org](https://cron-job.org) 账号（免费；只用 CF 定时模式可以不注册）
- Node.js 18+

### 1. 拿 cron-job.org 的 API key

登录 cron-job.org → 右上角 **Settings** → **API key** → 复制。

> 这个 key 有全部 job 的读写权限，只存在 Worker 的 secret 里，不要提交到仓库。

### 2. 建 D1 库

```bash
npx wrangler d1 create cron
```

把返回的 `database_id` 填进 `wrangler.toml`（或 `cp wrangler.toml.example wrangler.toml` 后填三处 `REPLACE_ME`）。

### 3. 设置 secrets

```bash
npx wrangler secret put ADMIN_PASSWORD      # 登录密码，自己定
npx wrangler secret put SESSION_SECRET      # openssl rand -hex 32
npx wrangler secret put CRONJOB_API_KEY     # 第 1 步复制的 key
```

Telegram 告警可以不设 secret —— 登录后在 **设置 → Telegram 通知** 里填 Bot Token 和 Chat ID 即可（存 D1 的 `config` 表）。想用环境变量也行：`TG_CHAT_ID`、`TG_BOT_TOKEN`，DB 里的值优先。

登录人机验证（可选，防撞库）：在 Cloudflare Turnstile 建一个站点，然后

```bash
npx wrangler secret put TURNSTILE_SECRET     # Turnstile 的 secret key
npx wrangler secret put TURNSTILE_SITE_KEY   # 站点 key，登录页用它渲染组件
```

两个都设了才会启用。不设也能跑，只是同一来源失败 5 次锁 5 分钟、全局失败累计到 10 次后只能等冷却。

### 4. 部署

**方式 A：命令行**

```bash
npx wrangler login     # 只需一次
npx wrangler deploy
```

**方式 B：Cloudflare Workers Builds（Git 自动部署）**

在 Cloudflare 控制台 → Workers & Pages → 创建 → 连接 Git 仓库，构建设置：

| 项 | 值 |
| --- | --- |
| Build command | `npm install` |
| Deploy command | `npx wrangler deploy` |

`wrangler.toml` 必须提交到仓库（CF 构建需要它）；secrets 在控制台 **Settings → Variables and Secrets** 里配，或继续用 `wrangler secret put`。之后每次 push 到 `main` 都会自动构建部署。

### 5. 自检

```bash
sh scripts/preflight.sh          # 检查配置是否填全
npx wrangler tail                # 看实时日志
```

管理页点「同步 cron-job.org」可以核对本地与远端是否一致（消耗 1 次 API 配额），缺失的能一键重建，外部任务可以「仅纳管」或「接管并统计」。

### 密钥轮换

`SESSION_SECRET` 同时用来签会话 cookie 和派生 `/api/hit` 的 `k`。直接换掉会让所有远端 job 的 `k` 失效，而 cron-job.org 对连续非 2xx 的 job 会自动停用。

麻烦的是 **CF 的 secret 只写不可读** —— `wrangler secret list` 只给名字，线上那串旧值连你自己都看不到。所以过渡不能靠「把旧值留着」，而是**先把下一代密钥预置进来**，把远端任务换到新 key，最后才切主密钥：

```bash
openssl rand -hex 32                                  # 自己生成一个新值，记下来
npx wrangler secret put SESSION_SECRET_NEXT           # ① 预置新密钥（旧 key 继续有效）
# 设置页 → 运行信息 → 点「重建全部远端任务（换用新 key）」
npx wrangler secret put SESSION_SECRET                # ② 把主密钥换成同一个新值
npx wrangler secret delete SESSION_SECRET_NEXT        # ③ 确认登录正常后删掉预置项
```

设了 `SESSION_SECRET_NEXT` 之后：

- 新建 / 重建 / 编辑同步到 cron-job.org 的 job 一律用**新 key**（`hitKeyFor` 优先取 NEXT）
- `/api/hit` 验签同时接受**旧 key 和新 key**，重建过程中两条路都通，不会出现空窗
- 设置页「运行信息」显示**签名密钥：已预置新密钥（待切换）**，并给出「重建全部远端任务」按钮（对应 `POST /api/cron/rebuild-all`）

第 ② 步之后会话 cookie 全部失效，需要重新登录一次（cookie 只用主密钥验签），这是预期行为。第 ③ 步之后旧 key 彻底作废。

顺序别反：**先重建、再换 `SESSION_SECRET`**。反过来做，远端 job 会在「换了主密钥但还没重建」的窗口里全部 403。

注意：重建走的是 cron-job.org 的 `PATCH /jobs/:id`，**每个 job 消耗 1 次 API 配额**（免费版 100 次/天），且一次请求内的子请求数有上限（免费版 50），job 特别多时按批点几次，或逐个「重建任务」。

---

## 使用

### 添加第一个监控

1. 打开 `/login`，用户名默认 `admin`，密码是 `ADMIN_PASSWORD`
2. 新建监控：名称、目标 URL、cron 表达式（有预设）、超时、期望状态码、可选关键字
3. 选调度方式：
   - **cron-job.org 定时**（默认）：保存时自动在 cron-job.org 建 job
   - **CF 定时**：不碰 cron-job.org，由 Worker 每分钟派发
   - **直连 cron-job.org**：仅纳管已有任务
4. 保存后回状态页就能看到心跳条；点「立即测试」可以先手动跑一次

### 页面

- `/` 状态页：所有监控项的心跳条，鼠标悬停看当天成功率。**没有登录按钮**，右上角只有一个盾牌图标通往 `/admin`（未登录会跳 `/login`）
- `/login` 登录页：登录后跳 `/admin`
- `/admin` 控制台：增删改、排序、批量删除、同步、设置
- 右上角太阳/月亮图标切换明暗主题

心跳条颜色：绿 = 当天全部正常，黄 = 部分失败，红 = 全挂，深灰 = 没数据。

### Telegram 告警

1. 找 [@BotFather](https://t.me/BotFather) 建 bot，拿 Token
2. 把 bot 拉进目标群，或直接私聊它；用 `getUpdates` 拿 Chat ID
3. 设置页填入，点「发送测试消息」验证
4. 可全局关闭推送；单个监控的 `alert` 关掉后，故障和恢复都不推

### 数据保留

`checks` 表每次检查一行，保留 90 天。每天 04:00（Asia/Shanghai）由 Cron Trigger 清理：

```sql
DELETE FROM checks WHERE ts < now - 90天
```

---

## 配置

### Secrets（`wrangler secret put`）

| 名称 | 必填 | 说明 |
| --- | --- | --- |
| `ADMIN_PASSWORD` | ✅ | 登录密码 |
| `SESSION_SECRET` | ✅ | 会话 + hit key 签名密钥，至少 16 位，建议 `openssl rand -hex 32` |
| `CRONJOB_API_KEY` | 用 cron-job.org 时必填 | cron-job.org 控制台 → Settings → API key |
| `SESSION_SECRET_NEXT` | 轮换时 | 预置的下一代密钥，切换完成并确认后删除 |
| `TURNSTILE_SECRET` | 可选 | Turnstile secret key |
| `TURNSTILE_SITE_KEY` | 可选 | Turnstile 站点 key |
| `TG_BOT_TOKEN` | 可选 | Telegram Bot Token（也可在设置页填，DB 优先） |
| `TG_CHAT_ID` | 可选 | Telegram Chat ID（也可在设置页填，DB 优先） |
| `CRON_API_BASE` | 可选 | 自建 / 代理 cron-job.org 时改 API 地址 |

### 变量（`wrangler.toml` 的 `[vars]`）

| 名称 | 默认 | 说明 |
| --- | --- | --- |
| `ADMIN_USERNAME` | `admin` | 登录用户名，改完旧用户名立即失效 |

`wrangler.toml` 里的 `database_id` 是资源标识，不是密钥，可以公开；不想暴露就用 `wrangler.toml.example` + CI 注入。

---

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/status` | 状态页数据（公开） |
| `GET` | `/api/auth-config` | 登录页读取 Turnstile site key / 是否需要挑战 |
| `GET` | `/api/session` | 当前登录状态 |
| `POST` | `/api/login` | 登录，下发 `aas_session` cookie |
| `POST` | `/api/logout` | 登出 |
| `GET` | `/api/monitors` | 监控项列表 + 统计（需登录） |
| `POST` | `/api/monitors` | 新建（`trigger=cf` 时不碰 cron-job.org，否则建 job） |
| `PUT` | `/api/monitors/:id` | 编辑（切换触发方式时自动建/删远端 job；`trigger=external` 走直连不改写 URL） |
| `POST` | `/api/monitors/:id/toggle` | 暂停 / 启用 |
| `POST` | `/api/monitors/:id/test` | 立即检查一次（来源记为 `manual`，会计入统计） |
| `DELETE` | `/api/monitors/:id` | 删除（同时删远端 job 和历史；直连模式只解除纳管，不动远端任务） |
| `POST` | `/api/monitors/reorder` | 保存拖拽顺序，body `{ids:[...]}` 必须是当前全部监控 id |
| `POST` | `/api/monitors/batch-delete` | 批量删除，body `{ids:[...]}`（最多 100 个；直连项只解除纳管） |
| `GET` | `/api/monitors/:id/checks` | 最近检查明细 |
| `GET` | `/api/hit?id=&k=` | **cron-job.org 回调**，验签后抓取并落库 |
| `GET` | `/api/migrate/legacy` | 查看 1.x 旧数据待迁移数量 |
| `POST` | `/api/migrate/legacy` | 把旧 `urls` 表导入成监控项（幂等） |
| `GET` | `/api/settings` | 读取站点设置（需登录） |
| `POST` | `/api/settings` | 保存设置：`showUrl` / `tgChatId` / `tgBotToken` / `tgPushEnabled` / `clearToken` |
| `POST` | `/api/settings/test-telegram` | 发一条测试消息，验证 Bot Token 和 Chat ID |
| `POST` | `/api/cron/sync` | 双向核对：标记远端已删除的任务、列出孤儿和外部任务 |
| `GET` | `/api/cron/info` | 运行信息（cron-job.org 配置、API 地址，需登录） |
| `POST` | `/api/cron/import` | 纳管远端外部任务；`takeover:true` 才改成经 `/api/hit`，默认不动远端 |
| `POST` | `/api/monitors/:id/direct` | 把已接管的监控改回直连，远端 URL 还原成目标站 |
| `DELETE` | `/api/cron/jobs/:jobId` | 删除远端孤儿任务 |
| `POST` | `/api/monitors/:id/rebuild` | 远端 job 被删后重建（保留本地历史） |
| `POST` | `/api/cron/rebuild-all` | 轮换 `SESSION_SECRET` 后，把所有 `/api/hit` 任务的 `k` 换成新密钥 |
| `GET` | `/api/health` | 存活探针 |

`/api/hit` 永远返回 200 —— 抓取失败、id 不存在、`k` 验签不过都是 200 + `ok:false` + `error`，只在 Worker 日志里留 warn。cron-job.org 连续失败会自动停用 job，告警交给本站更可控。

---

## 配额与成本

### cron-job.org（调度侧）

免费账号 **100 次 API 调用/天**（赞助会员 5000）。每次 HTTP 调用算 1 次，不分方法。限速：创建任务 `PUT /jobs` 1 次/秒、5 次/分钟，其余接口 5 次/秒。

| 操作 | 消耗次数 |
| --- | --- |
| 新建 / 编辑 / 暂停 / 启用 / 删除监控 | 1 |
| 同步检查（一次拉回全部 job） | 1 |
| 迁移 N 条旧记录 | N |
| **定时执行** | **0** |

原则是**只在用户点按钮时调 API，绝不定时轮询**。撞上 429 会按 `Retry-After` 自动等一会儿重试两次。

### Cloudflare（执行侧）

| 项目 | 每次检查 | 免费额度 |
| --- | --- | --- |
| Worker 请求 | 1 | 10 万次/天 |
| D1 写入行数 | 2（写 checks + 更新 monitors） | 10 万行/天 |
| 出站 fetch | 1 | 不单独计费 |

10 个监控 × 每 5 分钟 = 2880 次/天，约占 Worker 额度的 3%、D1 写入额度的 6%。

---

## 安全

- 密码用常数时间比较；登录失败按来源 IP 计数（5 次 / 5 分钟），并额外记一份全局计数（10 次触发人机验证）。计数在 D1 里原子累加，换 IP、并发撞库都不会把计数洗掉
- 会话是 HMAC 签名的无状态 cookie（7 天），没有服务端 session 表
- `SESSION_SECRET` 缺失或短于 16 位时，登录和所有需鉴权接口直接 500，不会退回默认串
- `/api/hit` 用 HMAC 派生的 key 验签，过渡期内同时接受预置的 `SESSION_SECRET_NEXT`；验签失败返回 200 + `ok:false`（避免 cron-job.org 停用 job），只在日志里告警
- 登录页不预填用户名，也不把 `ADMIN_USERNAME` 写死成 `admin`
- 想再加一层兜底，可以在 CF 控制台给 `/api/login` 配一条 [Rate Limiting 规则](https://developers.cloudflare.com/waf/rate-limiting-rules/)（免费版可用，例如同一 IP 每分钟 20 次）；这一层在 Worker 之外，不消耗 D1 写入
- 目标站 URL 不出现在 cron-job.org 的任务里
- Telegram Bot Token 存在 D1 的 `config` 表，`GET /api/settings` 只返回 `1234…abcd` 这样的掩码，明文不出服务端

---

## 本地开发

```bash
cp .dev.vars.example .dev.vars     # 填密码和 SESSION_SECRET
npx wrangler dev
```

不配 `CRONJOB_API_KEY` 也能跑，只是新建监控时会提示「未调度」，你可以手动触发检查：

```bash
curl 'http://127.0.0.1:8787/api/hit?id=1&k=<签名>'
```

---

## 测试

```bash
npm test          # 42 项：cron 解析/回写/描述、请求体、状态码匹配、重试与统计
npm run test:e2e  # 81 项：真 workerd + 真 D1 + 假 cron-job.org / Telegram / Turnstile + 假靶站
```

端到端测试会起假的 cron-job.org（记录收到的每个请求）、假 Telegram（记录每条消息）、假 Turnstile 和假靶站，验证：登录鉴权、建 job 的请求体、`/api/hit` 抓取与落库、在线率计算（含 2/3 = 66.67%）、关键字匹配、编辑/暂停/删除是否同步到远端。

还会覆盖几条容易回归的边界：`tgPushEnabled=false` 时故障不推消息、`alert=false` 的监控故障和恢复都静默、25 个同 cron 的 CF 监控两轮 tick 内全部执行（超载顺延）、单 IP / 全局 / 并发三种登录失败计数、`SESSION_SECRET` 轮换期旧 `k` 仍可验签、「一键重建」把远端换到预置的新 key、切换主密钥后旧 key 立即作废、密钥缺失时接口直接 500。

---

## FAQ

**deploy 之后多出一个新 Worker？**
`wrangler.toml` 的 `name` 必须和线上已有的名字一致，否则 deploy 会新建。

**老库缺 `trigger_mode` 列？**
不用管，Worker 启动时会用 `PRAGMA table_info` 检查并自动 `ALTER TABLE` 补上。

**`no such table: monitors`？**
旧版本部署过、表结构还是老的。跑一次 `npx wrangler d1 execute cron --remote --file=schema.sql`，或者随便访问一次首页让自动建表跑起来。

**建了监控但一直「待检查」？**
cron-job.org 还没到点，或者 `CRONJOB_API_KEY` 没设（新建时会提示「未调度」）。点「同步检查」看远端有没有这个 job。

**重试会不会让 cron-job.org 判超时？**
会多花时间，所以同步到 cron-job.org 的 `requestTimeout` 会自动按「最坏情况」放大（上限 60 秒）。重试次数和间隔别开太大，5 次 × 30 秒已经超过它的上限。

**cron-job.org 上的任务被自动停用了？**
它对连续失败的 job 会自动禁用。检查 Worker 是否可访问（`/api/health`），恢复后重新启用 job 即可。

**免费额度够用吗？**
10 个站 × 5 分钟一次约占 Workers 3%、D1 写入 6%。几十个站也在免费额度内；cron-job.org 的 API 配额只在你点按钮时消耗。

<details>
<summary><strong>从 1.x 升级</strong></summary>

1.x 是「自动访问器」（`urls` / `logs` 两张表、CF Cron 每分钟 tick）。2.x 换成了监控语义，表结构全新：

```bash
npx wrangler d1 execute cron --remote --file=schema.sql   # 建新表
npx wrangler deploy
```

部署完打开管理页，如果库里还有 `urls` 表，顶部会出现「检测到旧版数据」的横幅，点一下就把旧记录导入成监控项，间隔自动换算：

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

</details>

---

## Contributing

欢迎 issue 和 PR。提交前请先跑：

```bash
npm test && npm run test:e2e
```

改动涉及鉴权、`/api/hit`、密钥轮换时，请一并补回归测试。

## License

[MIT](LICENSE) © 2026 aniuyaya3

---

<div align="center">

如果这个项目帮你省下了一台服务器，点个 ⭐ 就是最好的支持。

[![Star History Chart](https://api.star-history.com/svg?repos=aniuyaya3/cronjob&type=Date)](https://star-history.com/#aniuyaya3/cronjob&Date)

</div>
