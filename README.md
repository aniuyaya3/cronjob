<div align="center">

# 站点监控

**跑在 Cloudflare Workers 上的轻量站点可用性监控 —— 零服务器、零成本、5 分钟上线。**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![D1](https://img.shields.io/badge/D1-SQLite-003B57?logo=sqlite&logoColor=white)](https://developers.cloudflare.com/d1/)
[![tests](https://img.shields.io/badge/tests-42%20unit%20%2B%2083%20e2e-brightgreen)](#测试)
[![GitHub stars](https://img.shields.io/github/stars/aniuyaya3/cronjob?style=social)](https://github.com/aniuyaya3/cronjob/stargazers)

[界面](#界面) · [功能](#功能) · [部署](#部署) · [配置](#配置) · [API](#api) · [FAQ](#faq)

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

## 界面

**状态页**（公开）：每个监控一条 40 格心跳，悬停看当天成功率；顶部是四项汇总，30 秒自动刷新。

![状态页](docs/status.jpg)

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/console.jpg" alt="控制台">
      <br><b>控制台</b> · 拖拽排序、批量删除、测试 / 暂停 / 编辑
    </td>
    <td width="50%" align="center">
      <img src="docs/new-monitor.jpg" alt="新建监控">
      <br><b>新建监控</b> · cron 预设、重试、期望状态码、关键字
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/settings.jpg" alt="设置">
      <br><b>设置</b> · Telegram 推送、运行信息、密钥状态
    </td>
    <td width="50%" valign="top">
      <br>
      <b>还有一些细节</b>
      <ul align="left">
        <li>右上角太阳 / 月亮图标切换明暗主题</li>
        <li>状态页没有登录按钮，只有一个盾牌图标通往 <code>/admin</code></li>
        <li>手机端自适应，卡片自动堆叠</li>
        <li>心跳条：绿 = 当天全正常，黄 = 部分失败，红 = 全挂，深灰 = 没数据</li>
        <li>设置页可关掉「显示目标域名」，公开状态页只露名称和状态</li>
      </ul>
    </td>
  </tr>
</table>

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

- **只在状态跃迁时推送**：正常 → 失败推一条，失败 → 恢复再推一条，持续故障期间不重复轰炸
- **送达有兜底**：发送当次失败会立刻重试（0 / 1.5 / 4 秒），仍失败就留在队列里，由每分钟的定时任务补发，最多晚 1 分钟
- 可全局关闭推送；单个监控的 `alert` 关掉后，故障和恢复都不推
- 告警延迟下限就是检查间隔 —— 5 分钟一次就是最坏 5 分钟发现，这是监控本身的性质，跟推送逻辑无关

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

## 部署

### 准备

- 一个 Cloudflare 账号（免费版够用）
- 一个 [cron-job.org](https://cron-job.org) 账号（免费；只用 CF 定时模式可以不注册）
- Node.js 18+

### 1. 建 D1 库

```bash
npx wrangler d1 create cron
```

把输出里的 `database_id` 填进 `wrangler.toml` 的 `[[d1_databases]]`（仓库里那个是我自己的库，直接用会报错）。然后建表：

```bash
npm run db:init          # = wrangler d1 execute cron --remote --file=schema.sql
```

Worker 首次请求也会自动补表（`ensureSchema`），这一步只是保险，跳过也能跑。

### 2. 设置 secrets

```bash
npx wrangler secret put ADMIN_PASSWORD      # 登录密码
npx wrangler secret put SESSION_SECRET      # openssl rand -hex 32
npx wrangler secret put CRONJOB_API_KEY     # 用 cron-job.org 时必填，可留到后面再设
```

`ADMIN_USERNAME` 默认 `admin`，要改就在控制台加变量，别写进 `wrangler.toml`（原因见[配置](#配置)）。

### 3. 拿 cron-job.org 的 API key（可选）

登录 cron-job.org → 右上角 **Settings** → **API key** → 复制。

> 这个 key 有全部 job 的读写权限，只存在 Worker 的 secret 里，不要提交到仓库。

### 4. 部署

```bash
npm install
npm run deploy
```

部署完打开 `https://<你的 worker 域名>/login` 登录。控制台里能看到 Worker 域名，也可以用 `wrangler dev` 先在本地跑。

### 5. 添加第一个监控

1. 打开 `/login`，用户名默认 `admin`，密码是 `ADMIN_PASSWORD`
2. 新建监控：名称、目标 URL、cron 表达式（有预设）、超时、期望状态码、可选关键字
3. 选调度方式：
   - **cron-job.org 定时**（默认）：保存时自动在 cron-job.org 建 job
   - **CF 定时**：不碰 cron-job.org，由 Worker 每分钟派发
   - **直连 cron-job.org**：仅纳管已有任务
4. 保存后回状态页就能看到心跳条；点「立即测试」可以先手动跑一次

### 可选：Git 自动部署（Workers Builds）

不想每次手动 deploy，就在 Cloudflare 控制台 → Workers & Pages → 创建 → 连接 Git 仓库：

| 项 | 值 |
| --- | --- |
| Build command | `npm install` |
| Deploy command | `npx wrangler deploy` |

之后 push 到 `main` 就自动构建部署。注意这种方式**必须**让仓库里带着 `wrangler.toml`（构建机读它拿入口、绑定和 cron），所以那份文件不能转私有，`database_id` 也会随仓库公开 —— 它是资源标识不是密钥。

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

### 变量

非敏感变量两种放法，二选一：

- **控制台**：Settings → Variables and Secrets 里加，改完不用重新部署
- **`wrangler.toml` 的 `[vars]`**：跟着代码走，适合需要 review 的配置

`wrangler.toml` 顶部有 `keep_vars = true`，部署时保留控制台里手动加的变量。不加这行的话，`wrangler deploy` 会把 `[vars]` 当成**完整清单**：控制台加的明文变量会被删掉，`[vars]` 里写死的值会覆盖控制台（`ADMIN_USERNAME` 每次被写回 `admin` 就是这么来的）。secrets 不受影响，任何情况下都保留。

| 名称 | 默认 | 说明 |
| --- | --- | --- |
| `ADMIN_USERNAME` | `admin` | 登录用户名，改完旧用户名立即失效；建议在控制台设置 |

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
npm run test:e2e  # 83 项：真 workerd + 真 D1 + 假 cron-job.org / Telegram / Turnstile + 假靶站
```

---

## FAQ

**免费额度真的够用吗？**
够。10 个站每 5 分钟一次约 2880 次检查/天，占 Workers 免费额度的 3%、D1 写入的 6%。cron-job.org 的 API 配额只在点按钮时消耗，定时执行不消耗。

**能监控多少个站？**
技术上没有硬限制，CF 定时模式每分钟最多派发 20 个，更多就排队顺延；实际瓶颈是免费额度和自己的运维耐心。

**为什么不用 CF 的 cron 直接写死频率？**
`wrangler.toml` 里的 cron 是部署时固定的。这里只用一条 `* * * * *`，Worker 每分钟醒来后自己按各监控的 cron 命中派发，所以每个监控可以有独立的频率和时区。

**故障了多久会收到 Telegram？**
最长一个检查间隔（比如 5 分钟）加推送耗时。推送失败会自动重试并在 1 分钟内补发。

**cron-job.org 上的 job 被删了怎么办？**
控制台点「同步 cron-job.org」，被删的会标记「远端任务已消失」，点「重建」即可，本地历史保留。

**换 `SESSION_SECRET` 会不会让监控全挂？**
按[密钥轮换](#密钥轮换)的顺序走（先预置 NEXT → 重建远端任务 → 再换主密钥），全程没有失效窗口。

**能私有部署 / 自建域名吗？**
可以。`workers_dev = true` 时可先用 `*.workers.dev`，之后在 CF 里绑自定义域即可。

---

## License

[MIT](LICENSE) © 2026 aniuyaya3

---

<div align="center">

如果这个项目帮你省下了一台服务器，点个 ⭐ 就是最好的支持。

[![Star History Chart](https://api.star-history.com/svg?repos=aniuyaya3/cronjob&type=Date)](https://star-history.com/#aniuyaya3/cronjob&Date)

</div>
