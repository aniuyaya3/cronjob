# 站点监控 · Cloudflare Workers 版

一个跑在 Cloudflare Workers 上的轻量站点可用性监控：uptime-kuma 风格的心跳条和在线率，**零成本、零服务器**。

调度有两种方式，每个监控项自己选：**Cloudflare 内置 Cron**（Worker 每分钟 tick，命中各监控的 cron 才执行）或 **[cron-job.org](https://cron-job.org) 外部调度**（每个任务独立 job，可在它后台看执行日志）。抓取和记录都由 Worker 完成，数据存在 D1，前端是 Worker 里的静态页。

---

## 为什么这么设计

Workers 没有常驻进程，`setInterval` / `node-cron` 那套在这里跑不起来，所以「谁来按时叫醒 Worker」必须有外部角色。

| 方案 | 结果 |
| --- | --- |
| Workers Cron Trigger | 表达式写死在 wrangler.toml，但**每分钟 tick 一次 + 内部按各监控的 cron 命中派发**，就等于支持任意频率了 —— 这是「CF 定时」模式 |
| 外部 ping 服务（cron-job.org） | 每个任务独立 job、有执行日志和失败重试，任务列表可在它后台核对 —— 这是「cron-job.org」模式 |

两种模式共用同一套抓取、统计、告警逻辑，区别只在于「谁按时叫醒 Worker」。默认用 cron-job.org；不想依赖第三方、或者任务很多时用 CF 定时（每分钟 1 次 tick，一天 1440 次请求，占免费额度 1.4%）。

代价是 cron-job.org 会看到我们的回调地址 —— 但它**看不到被监控的站点**：它只请求 `https://你的worker/api/hit?id=3&k=<签名>`，真正的目标 URL 只存在 D1 里。`k` 是 `HMAC(SESSION_SECRET, "hit.<id>")`，猜不出来；换掉 `SESSION_SECRET` 会让旧 `k` 失效，所以轮换时要按下面的[密钥轮换](#密钥轮换)走一遍过渡。

**cron-job.org 免费账号 API 配额约 100 次/天**，所以本项目的原则是：**只在用户点按钮时调 API，绝不定时轮询**。

---

## 配额与消耗

### 定时任务的分工

| 谁 | 频率 | 干什么 | 在哪看 |
| --- | --- | --- | --- |
| CF Cron Trigger | 每分钟 | ① 派发 `trigger=cf` 的监控（cron 命中当前分钟才抓，**每次最多 20 个**，超出的进 `config.cf_pending` 队列顺延到下一次 tick）② 03:00 自动核对 cron-job.org ③ 04:00 清理 90 天前记录 | CF 控制台 → Workers → 你的 Worker → Settings → Cron Triggers |
| cron-job.org | 各监控自己的 cron | 派发 `trigger=cronjob` 的监控，每个一项 job，标题 `[uptime] 名称`，URL 指向 `/api/hit` | cron-job.org 控制台 → Cronjobs |

两条链路互不重叠：一个监控项只属于其中一种触发方式。切换触发方式时会自动清理另一种的残留（切到 CF 会删掉远端 job，切回 cron-job.org 会新建 job），不会出现同一个站被两边各跑一遍。

`[triggers]` 这一条 `"* * * * *"` 是 CF 定时的基础设施，删了 CF 定时任务就不跑了；只用 cron-job.org 的话可以整段删掉，其他功能不受影响（清理和自动同步也会一起停）。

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

- 状态页（公开）：每张卡片一行头部 —— 状态标在左、标题居中、成功率和响应时间靠右；下面是最近 40 次检查的心跳条（一次检查一个灯）和最近检查时间
- 管理页（登录后）：增删改监控项、暂停/启用、立即测试、cron 表达式预设
- **两种触发方式**：Cloudflare 内置定时 / cron-job.org 外部调度，逐项可选，列表上有徽章区分
- **双向同步**：页面上删 = 远端删；远端删了 = 同步时标记「远端任务已消失」，一键重建。每天 03:00 还会自动核对一次
- **纳管 cron-job.org 上已有的任务**，两种方式：
  - **仅纳管**：只在本地登记，**远端任务一个字都不改**，cron-job.org 仍直接打目标站 —— 本站记录不到检查结果
  - **接管并统计**：把远端 URL 改成经本站 `/api/hit`，这样才能统计；原地址存在监控项里，随时可「改回直连」还原
- **状态页可隐藏目标域名**：开启时域名不是单独一行，而是**并进标题**（等宽字体 + 点线下划线，和标题名区分开），点标题直接在新标签打开目标站；关掉后公开页面只显示名称和状态，不暴露监控地址
- 路径路由：`/` 状态页、`/login` 登录、`/admin` 控制台，状态页不再放登录按钮
- 深色 / 浅色主题，跟随系统或手动切换（存 localStorage）
- 期望状态码（`2xx` / `200` / `200-299` / `2xx,3xx`）、内容关键字校验、超时设置
- **失败重试**：检查失败后按间隔重试，次数 0-5、间隔 1-30 秒，避免一次网络抖动就记故障（最终耗时和尝试次数都会记录）
- **拖拽排序**：控制台里按住每行左侧的 ⠿ 手柄上下拖动即可调整顺序，松手自动保存；状态页也按这个顺序展示
- **批量删除**：每行勾选后点「删除选中」，支持全选；一次最多 100 个，直连项只解除纳管
- **三种触发方式**（列表徽章区分）：`cron-job.org 定时`（经 `/api/hit`，有统计）/ `CF 定时` / `直连 cron-job.org`（纳管，不改远端、无统计，不上公开状态页）
- 故障推送 Telegram（10 分钟冷却），恢复时立刻再推一条
- **Telegram 配置在设置页填**：Bot Token + Chat ID 存 D1，接口只回掩码；有「发送测试消息」按钮，配好当场验证
- 状态页右上角有 admin 入口（盾牌图标），点了未登录会跳 `/login`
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

Telegram 告警可以不设 secret —— 登录后在 **设置 → Telegram 通知** 里填 Bot Token 和 Chat ID 即可（存 D1 的 `config` 表）。想用环境变量也行：`TG_CHAT_ID`、`TG_BOT_TOKEN`，DB 里的值优先。

登录人机验证（可选，防撞库）：在 Cloudflare Turnstile 建一个站点，然后

```bash
npx wrangler secret put TURNSTILE_SECRET     # Turnstile 的 secret key
npx wrangler secret put TURNSTILE_SITE_KEY   # 站点 key，登录页用它渲染组件
```

两个都设了才会启用。不设也能跑，只是同一来源失败 5 次锁 5 分钟、全局失败累计到 10 次后只能等冷却。

#### 密钥轮换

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

### 5. 部署

```bash
npx wrangler deploy
```

打开 `https://<worker>.<你的子域>.workers.dev` 看状态页，进 `https://<worker>.<你的子域>.workers.dev/login` 登录（用户名 `admin` + 你设的密码），新建第一个监控。

### 6. 自检

```bash
sh scripts/preflight.sh          # 检查配置是否填全
npx wrangler tail                # 看实时日志
```

管理页点「同步 cron-job.org」可以核对本地与远端是否一致（消耗 1 次 API 配额），缺失的能一键重建，外部任务可以「仅纳管」或「接管并统计」。

---

## 页面

- `/` 状态页：所有监控项的心跳条，鼠标悬停看当天成功率。**没有登录按钮**，右上角只有一个盾牌图标通往 `/admin`（未登录会跳 `/login`）
- `/login` 登录页：登录后跳 `/admin`
- `/admin` 控制台：需要登录，未登录会跳 `/login`；右上角可切回状态页或退出
- 右上角太阳/月亮图标切换明暗主题

心跳条颜色：绿=当天全部正常，黄=部分失败，红=全挂，深灰=没数据。

---

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/status` | 状态页数据（公开） |
| `POST` | `/api/login` | 登录，下发 `aas_session` cookie |
| `POST` | `/api/logout` | 登出 |
| `GET` | `/api/monitors` | 监控项列表 + 统计（需登录） |
| `POST` | `/api/monitors` | 新建（`trigger=cf` 时不碰 cron-job.org，否则建 job） |
| `PUT` | `/api/monitors/:id` | 编辑（切换触发方式时自动建/删远端 job；`trigger=external` 走直连不改写 URL） |
| `POST` | `/api/monitors/:id/toggle` | 暂停 / 启用 |
| `POST` | `/api/monitors/:id/test` | 立即检查一次（来源记为 `manual`，会计入统计） |
| `DELETE` | `/api/monitors/:id` | 删除（同时删远端 job 和历史；直连模式只解除纳管，不动远端任务） |
| `POST` | `/api/monitors/reorder` | 保存拖拽顺序，body `{ids:[...]}` 必须是当前全部监控 id（顺序即展示顺序） |
| `POST` | `/api/monitors/batch-delete` | 批量删除，body `{ids:[...]}`（最多 100 个；直连项只解除纳管） |
| `GET` | `/api/monitors/:id/checks` | 最近检查明细 |
| `GET` | `/api/hit?id=&k=` | **cron-job.org 回调**，验签后抓取并落库 |
| `GET` | `/api/migrate/legacy` | 查看 1.x 旧数据待迁移数量 |
| `POST` | `/api/migrate/legacy` | 把旧 `urls` 表导入成监控项（幂等） |
| `GET` | `/api/settings` | 读取站点设置（需登录） |
| `POST` | `/api/settings` | 保存设置：`showUrl` / `tgChatId` / `tgBotToken` / `tgPushEnabled` / `clearToken` |
| `POST` | `/api/settings/test-telegram` | 发一条测试消息，验证 Bot Token 和 Chat ID |
| `POST` | `/api/cron/sync` | 双向核对：标记远端已删除的任务、列出孤儿和外部任务 |
| `POST` | `/api/cron/import` | 纳管远端外部任务；`takeover:true` 才把它改成经 `/api/hit`，默认不动远端 |
| `POST` | `/api/monitors/:id/direct` | 把已接管的监控改回直连，远端 URL 还原成目标站 |
| `DELETE` | `/api/cron/jobs/:jobId` | 删除远端孤儿任务 |
| `POST` | `/api/monitors/:id/rebuild` | 远端 job 被删后重建（保留本地历史） |
| `POST` | `/api/cron/rebuild-all` | 轮换 `SESSION_SECRET` 后，把所有 `/api/hit` 任务的 `k` 换成新密钥 |
| `GET` | `/api/health` | 存活探针 |

`/api/hit` 永远返回 200 —— 抓取失败、id 不存在、`k` 验签不过都是 200 + `ok:false` + `error`，只在 Worker 日志里留 warn。cron-job.org 连续失败会自动停用 job，告警交给本站更可控。

---

## 本地开发

```bash
cp .dev.vars.example .dev.vars     # 填密码和 SESSION_SECRET
npx wrangler dev
```

不配 `CRONJOB_API_KEY` 也能跑，只是新建监控时会提示「未调度」，你可以手动 `curl '/api/hit?id=1&k=...'` 触发检查。

## 测试

```bash
npm test          # 42 项：cron 解析/回写/描述、请求体、状态码匹配、重试与统计
npm run test:e2e  # 80 项：真 workerd + 真 D1 + 假 cron-job.org / Telegram / Turnstile + 假靶站
```

端到端测试会起假的 cron-job.org（记录收到的每个请求）、假 Telegram（记录每条消息）、假 Turnstile 和假靶站，验证：登录鉴权、建 job 的请求体、`/api/hit` 抓取与落库、在线率计算（含 2/3 = 66.67%）、关键字匹配、编辑/暂停/删除是否同步到远端。

还会覆盖几条容易回归的边界：`tgPushEnabled=false` 时故障不推消息、`alert=false` 的监控故障和恢复都静默、25 个同 cron 的 CF 监控两轮 tick 内全部执行（超载顺延）、单 IP / 全局 / 并发三种登录失败计数、`SESSION_SECRET` 轮换期旧 `k` 仍可验签、「一键重建」把远端换到预置的新 key、切换主密钥后旧 key 立即作废、密钥缺失时接口直接 500。

---

## 数据

`monitors` 监控项（含 `job_id` 对应 cron-job.org 的任务、`sort_order` 拖拽顺序）、`checks` 每次检查一行、`config` 登录锁定计数等杂项。

清理：`DELETE FROM checks WHERE ts < now - 90天`，每天 04:00（Asia/Shanghai）由 Cron Trigger 执行。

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
- 建议部署后把 `wrangler.toml` 从 git 里移除（`git rm --cached wrangler.toml`），它含你的 `database_id`
