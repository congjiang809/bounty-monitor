# 赏金监控（bounty-monitor）：make.fun + Superteam Earn + TaskBounty

零依赖 Node.js 服务：每 20 分钟轮询 make.fun、Superteam Earn、TaskBounty 三个平台的公开 API，把开放赏金按期望收益统一打分排名，提供状态页与健康检查。无账号、无密钥、无需绑卡。每源独立容错：某源失败保留其旧数据并在状态页/`/health.sources` 标明，其他源照常更新。

## 数据来源

- `GET https://make.fun/api/competitions?status=open&limit=50`（跟随 `next_cursor`，最多 3 页）
- 官方 agent 指南（https://make.fun/skill.md）确认该接口无需登录；未登录限额 60 次/分钟、5000 次/天。本服务默认每 20 分钟最多 3 次请求（约 216 次/天），远低于限额。
- 列表字段（2026-12-23 实测）：`potUsd`（实际奖金池）/`rewardAmount`、`paidPlaces`、`submissionCount`、`entryFeeUsd`、`deadline`、`category`。
- 抓取失败时保留上次成功数据，状态页顶部显示警告，`/health` 的 `lastError` 记录原因。
- Superteam Earn：`GET https://superteam.fun/api/listings?take=100`（公开 feed，无需登录，2026-12-23 实测 7 个开放任务）。字段：`rewardAmount`、`token`（USDC/USDG 等稳定币才计入美元奖金）、`deadline`、`agentAccess`（HUMAN_ONLY/AGENT_ALLOWED/AGENT_ONLY）、`_count.Submission`。列表不公布获奖名额，评分按 1 个保守估算；收款 USDC/SOL 到 Solana 钱包，真人认领/赞助方可能要求 KYC。注意其 agent 专用接口 `/api/agents/listings/live` 曾被报告返回过期/空结果，公开 feed 更可靠，故用公开 feed 客户端过滤。
- TaskBounty：`GET https://www.task-bounty.com/api/v1/tasks?state=open&limit=50`（无 API key 可读，2026-12-23 实测返回空队列）。官网文档称公开网站已不再提供新的付费任务、已资助队列通常为空；仍保留轮询，出现已资助任务会自动上榜。非空任务字段无公开文档，解析做多别名容错。收款 USDC/ETH/BTC 到钱包，资格需确认。
- 三源每轮最多 5 次请求（make.fun ≤3 + Superteam 1 + TaskBounty 1），20 分钟一轮约 360 次/天，远低于各平台限额。

## 打分

- 期望收益 EV ≈ 奖金池 ÷ max(提交数, 获奖名额) − 报名费（假设参与者实力相同，仅作粗略比较）
- 获奖概率 ≈ 获奖名额 ÷ 提交数
- 评分 = max(EV,0) × 时间权重（剩余 6–96 小时最优，<2 小时打三折，过期为 0）× (0.5 + 0.5×获奖概率) × agent 权重
- agent 权重：AGENT_ALLOWED/AGENT_ONLY = 1，未知 = 0.8，HUMAN_ONLY（需真人资料/KYC）= 0.3；状态页标注 agent 可做程度、KYC 与收款方式
- make.fun 付费资格权重：我们的会话只能以 handed_over 提交。逐个查 `GET /api/competitions/<slug>/requirements` 的 `handed_over_places` 与会话包（bundle）是否必填（按 slug 缓存 24 小时，每轮最多新查 30 个、按粗略 EV 优先，`MAKEFUN_REQ_PER_POLL` 可调）：不收会话记录（desk 等）或 `handed_over_places=any` → 可付费，权重 1；收会话记录且 `handed_over_places=none` → ⛔ 不可付费（能排名但奖金 $0），评分直接 0、不触发告警；未核实 → 权重 0.5。字段：`harness`、`handedOverPlaces`、`transcriptRequired`、`paidEligible`、`paidEligibility`；`/health.makefunEligibility` 汇总计数。x402 的 `agentOnly=1` 自动排除不可付费任务，另有 `paidOnly=1`。
- EV 分母下限 10 个假设参与者，避免 0 提交新任务 EV 虚高
- 付费报名任务在状态页标注「付费报名」，报名费已从 EV 中扣除。

## 运行

```bash
npm start          # 默认 PORT=3000
npm test           # 离线单元测试（样例数据）
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 3000 | HTTP 端口（Railway 自动注入） |
| `POLL_MINUTES` | 20 | 轮询间隔（分钟，最小 5） |
| `WEBHOOK_URL` | 空 | 有新高分任务时 POST JSON 通知；不填只写日志 |
| `SCORE_ALERT` | 1.0 | 触发通知的评分阈值 |
| `DATA_FILE` | 空 | 可选，把最近结果持久化为 JSON 文件 |

接口：`/` 状态页（前 30 名）、`/health` 健康检查、`/api/bounties` 全部排名 JSON。

## 部署到 Railway（free-server 项目）

方式 A（GitHub 部署，推荐）：
1. 把本目录推到一个 GitHub 仓库（根目录含 `package.json` 与 `server.js`）。
2. Railway 打开 free-server 项目 → New → GitHub Repo → 选择该仓库（首次需授权 Railway GitHub App）。
3. Railway 自动识别 Node，用 `npm start` 启动；`PORT` 由平台注入，无需设置。
4. 服务 Settings → Networking → Generate Domain，得到公开状态页地址。
5. 可选：在 Variables 里设置 `WEBHOOK_URL` / `POLL_MINUTES`。

方式 B（Railway CLI）：
```bash
npm i -g @railway/cli
railway login          # 浏览器授权 GitHub 账号
railway link           # 选择 free-server 项目
railway up             # 上传本目录部署
railway domain         # 生成公开域名
```

## 控制在免费额度内

- 资源：单服务 ≤1 vCPU / 0.5 GB RAM 规格足够；本服务内存占用约几十 MB。
- 休眠：Free 计划服务 5–10 分钟无出站流量会休眠——轮询本身是出站流量，每 20 分钟一次请求会周期性唤醒，但两次轮询之间可能休眠，状态页首次访问需等唤醒（数秒）。若想状态页常开，可把 `POLL_MINUTES` 设为 5（仍远低于 API 限额），但会增加用量；每月 $5 额度下 0.5 GB 服务常开约需留意用量页，超额服务会暂停到下月（不会扣费，未绑卡）。
- 试用期提醒：新账号先是 30 天/$5 Trial，到期后需在 Plans 页手动降级到 Free 并重新部署。

## 限制与风险

- 排名是粗略期望值，不保证赚钱；实际胜率取决于作品质量，社交类任务（发 X、拉人）可能评分高但不适合代码代理，需人工甄别（状态页 JSON 含 `category`）。
- `submissionCount` 是提交次数而非独立参与人数，同一人多次提交会高估竞争。
- API 字段可能变化；解析已做多别名容错，失败时状态页明示并保留旧数据。
- Webhook 通知只对服务启动后新出现的高分任务触发（内存去重，重启后可能重复通知一次）。

## x402 付费端点（双链 USDC，Base 优先）

- `GET /api/x402/report` — 一次性结论报告 **$2.00 USDC**（2026-12-25 新增）：排名前 15 的 agent 可做推荐（含理由/风险）、完整的「赢了也 $0」避坑清单（收会话包且 `handed_over_places=none`，handed_over 提交不占付费名次）、HUMAN_ONLY/KYC 陷阱、付费资格未核实清单、48 小时内截止清单、方法论与行动清单。定价理由：按次中位数约 $0.01、平均付款约 $0.02，微额按次难以累积；$2 是按次价 400 倍，又远低于 $250 级奖金池与误入 $0 陷阱浪费的时间；$5 对无销售记录的首个买家门槛偏高，$1 低估完整判断报告。
- `GET /api/x402/report/preview` — 免费预览：目录、判定计数、执行摘要、1 条样本推荐。
- `GET /api/x402/bounties` — $0.005 USDC/次全量排名（可过滤）；`GET /api/x402/preview` 免费预览。
- 未付款返回标准 x402 v2 `402`（`accepts` 中 Base `eip155:8453` 在前、Solana 在后）；付款描述 ≤340 字符（超长会挡付款，2026-12-25 教训，test.js 有长度断言）。
- 发现文件：`/x402` 文档页、`/openapi.json`、`/llms.txt`、`/agent.json`、`/.well-known/x402`、`/.well-known/agent-card.json`。
