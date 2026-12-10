# 投资委员会（pi 多专家投资分析）

投资组合经理（PM）主持投委会。PM 没有行情工具，只能召集专家；每位专家是一个独立的 pi 进程，用自己的工具拿实时数据，专家之间互相看不到对方的报告。PM 汇总后给出投委会决议。

结论只是研究和决策辅助，不是投资建议。

## 成员

| 专家 | 代号 | 负责 | 单独使用 |
|---|---|---|---|
| 投资组合经理 | （主持） | 拆解问题、写任务书、召集专家、起草方案送风控、汇总决策 | `just pi-pm` |
| 技术分析师 | `technical` | 趋势、关键价位、进出场时机、止损止盈；股票和加密货币 | `just pi-ta` |
| 基本面分析师 | `fundamental` | 估值、增长、盈利质量、财务健康、一致预期；只覆盖股票 / ETF | `just pi-fa` |
| 新闻分析师 | `news` | 近期大涨大跌的原因、最新新闻、财报日和财报跳空风险 | `just pi-na` |
| 风险经理 | `risk` | 审核方案放进组合后的风险，批准 / 缩仓 / 否决，给出最大数量 | `just pi-rm` |
| 宏观策略师 | `macro` | 大环境顺风还是逆风（利率、通胀、信用、美元，FRED 数据）、FOMC / CPI 等事件日期、板块轮动；需要 `.env` 里的 `FRED_API_KEY` | `just pi-mc` |
| 情绪 / 资金流分析师 | `sentiment` | 交易这个品种的人怎么下注、是否拥挤：做空、内部人、期权、恐惧贪婪指数、加密资金费率 | `just pi-se` |
| 反方审查员 | `redteam` | 拍板前找方案的漏洞：事实错误、报告之间的矛盾、被忽略的风险；没有数据工具 | `just pi-red` |
| 策略验证师 | `backtest` | 回测方案里的技术信号过去有没有优势 | `just pi-bt` |

流程：**研究会**（技术 + 基本面 + 新闻，按需加宏观和情绪）→ PM 起草方案 → **方案审核会**（风险经理 + 反方审查员，加上可选的策略验证师）→ PM 汇总决策。

## 开始

```bash
just doctor            # 检查环境：缺什么、怎么装
just pi-pm             # 打开投委会（本地 Ollama 模型）
```

界面：上方是投委会看板，输入框下方是行情条。进去后输入 `/guide` 可以随时看这份说明，`/doctor` 检查环境。

## 换模型

第一个参数选模型，专家自动跟 PM 用同一个模型。每个专家配方也能这样用。

```bash
just pi-pm                     # 本地 Ollama Qwen4（默认），专家依次运行
just pi-pm openai              # openai-codex/gpt-6.2-sol，Codex 订阅，专家最多 4 位同时运行
just pi-pm deepseek            # deepseek/deepseek-flash，按量付费，专家最多 4 位同时运行
just pi-ta openai -p "BTC 日线怎么看？"
PI_MODEL=openai-codex/gpt-6.2-astra just pi-pm   # 其他模型：写全名
COMMITTEE_CONCURRENCY=2 just pi-pm deepseek      # 手动设并发
```

- 不使用 `anthropic/*` 模型：在 pi 里按 Anthropic API 计费，项目会拒绝。
- 用云端模型时，任务书里的账户规模和持仓会发给该模型的提供商。

## 可以问的问题

- 新开仓：`我账户 10 万美元，NVDA 现在能买吗？如果能，买多少、止损放哪？`
- 已有持仓：`我账户 5 万美元，已经持有 0.3 个 BTC，成本 62000。现在要加仓还是止损？`
- 验证信号：`我想做 BTC 波段多单，用超级趋势翻多做进场信号可靠吗？`
- 为什么涨跌：`NVDA 最近为什么大跌？`
- 组合风险（先准备好 portfolio.json）：`看看我的持仓风险大不大，要不要减仓？`

不进界面、一次性出结果：`just pi-pm openai -p "NVDA 现在能买吗？"`

直接找某位专家（不经过 PM）：

```bash
just pi-ta -p "BTCUSDT 4 小时线的趋势和关键支撑阻力"
just pi-fa -p "NVDA 估值贵不贵？和 AMD、AVGO 比一下"
just pi-na -p "NVDA 最近为什么大跌？下次财报什么时候？"
just pi-rm -p "账户 10 万美元，拟做多 82 股 NVDA，进场 129.86，止损 117.67，能批吗？"
just pi-bt -p "回测 NVDA 日线半神 MACD 背离做多，止损 1 个 ATR，止盈 1.1R"
```

## 不进界面，一条命令跑完

```bash
just review NVDA                          # 默认问题：现在该怎么做；用 Codex 订阅
just review NVDA AAPL                     # 每个代码各开一次投委会，依次进行
just review NVDA -q "财报前要不要减仓？"    # 自己的问题
just review ollama NVDA                   # 换模型（ollama / deepseek / openai）
just review NVDA --context "收盘站上 701.45"  # 附上背景（例如上次决议的复查条件）
```

- PM 不会反问（没人回答），缺的信息按默认处理并在答复里写明：有 `portfolio.json` 就用它，没有就按 10 万美元空仓、单笔风险 1%。
- 结论打印在终端，PDF 存到 `reports/`，同时弹出 macOS 通知并语音播报。`COMMITTEE_VOICE=off`、`COMMITTEE_NOTIFY=off` 可以关掉。
- 一次完整投委会用云端模型约 5–8 分钟。
- 模型：固定用 Codex 订阅（`openai`），不跟随 `PI_MODEL`。要换就在代码前写 `ollama` / `deepseek`，或设 `REVIEW_MODEL=deepseek`；不接受按量计费的 Anthropic。

## 无人值守运行（定时任务）

```bash
just schedule install     # 一次性安装（macOS launchd），之后不用管
just schedule status      # 装了没有、上次运行结果、日志最后几行
just schedule uninstall   # 卸载
just schedule run         # 现在手动跑一次收盘后任务
just brief                # 现在生成一份今日简报
```

每个交易日（周一到周五，按美东时间，安装时换算成本机时区）：

| 时间（美东） | 做什么 | 用大模型吗 |
|---|---|---|
| 16:45 收盘后 | 更新 `data/` 全部日线 → 补期权成交量的新一天 → `just watch` 检查台账，触发了才开投委会 | 只有触发时（Codex 订阅） |
| 08:30 开盘前 | 今日简报：上次检查的结果、等待复查的事项和价格离每条线还有多远、未来 3 天的宏观事件；存到 `reports/briefs/`，弹出通知（不播报） | 不用 |

- 有事才找你：触发了复查，会弹出通知、播报结论、`reports/` 里多一份 PDF；没事就安静。
- Mac 睡眠时错过的任务，唤醒后会补跑；关机时不会。
- 安全阀：只给建议、不下单；每天最多开 3 次会（`WATCH_MAX_REVIEWS`）；在 `.env` 里写 `COMMITTEE_WATCH=off` 整体暂停；日志在 `logs/schedule/` 和 `journal/watch-log.jsonl`。
- 移动了项目目录、或换了时区，重新运行一次 `just schedule install`。

## 界面里的命令

| 命令 | 作用 |
|---|---|
| `/guide` | 显示这份说明 |
| `/doctor` | 检查环境 |
| `/experts` | 列出投委会成员和出场次数 |
| `/experts-grid 2` | 专家看板改成 2 列 |
| `/ticker status` | 行情条的每个报价和数据时间 |
| `/ticker add META AMZN` / `/ticker remove TSLA` | 加入 / 移出自选（存到 ticker.json）。可以一次多个，空格或逗号分隔；Yahoo 查不到的代码不会加入 |
| `/ticker off` / `/ticker on` | 关闭 / 打开行情条 |
| `/voice on` / `/voice all` / `/voice off` / `/voice status` | 语音播报：只播投委会决议（默认）/ 每个答复都播 / 关闭 / 查看 |
| `/report on` / `/report off` / `/report status` | 投委会决议自动存成 PDF（默认开启）/ 关闭 / 查看 |
| `/journal` / `/journal all` / `/journal close 编号 [原因]` | 决议台账：未结的复查事项 / 最近 30 条全部记录 / 手动关闭一条 |
| `/data status` | 市场数据库：每个代码的行数和日期范围 |
| `/data update` / `/data update all` / `/data update NVDA AAPL` | 更新跟踪中的代码（行情条、自选、持仓）/ data 里的全部 CSV / 指定代码 |

## 自动功能

打开 `just pi-pm` 就有，不用做任何设置。

**行情条**（界面底部）
- 显示大盘（SPY、QQQ、DIA、IWM、VIX）、BTC、ETH，以及你的自选和持仓，每 60 秒刷新。
- 用 `/ticker` 管理。

**语音播报**
- 投委会给出决议（`## 投委会决议`）时，用微软 Edge 的晓晓女声读出结论和执行计划的前几条，约 1 分钟。
- 跟进问题如果改变了建议，PM 会写 `## 投委会决议（更新）`，也会播报；普通的解释性回答不播。
- `/voice all` 每个答复都播开头一段，`/voice off` 关闭。
- 启动时就关掉：`COMMITTEE_VOICE=off just pi-pm`。换声音：`COMMITTEE_VOICE_NAME=zh-CN-YunxiNeural`。
- 要朗读的文字会发到微软的语音服务，只在 macOS 上播放。

**PDF 报告**
- 每次投委会决议自动存成一份 PDF，放在 `reports/`，例如 `120926-SPY-现在不一次买50股-153233.pdf`（月日年-代码-建议-时分秒）。
- 内容包括：你的问题、出席的专家、PM 的完整决议，排版用下面的 PDF 技能。
- 用 `/report off` 关闭；启动时就关掉：`COMMITTEE_REPORT=off just pi-pm`。

**决议台账**
- 每次投委会决议都会记进 `journal/decisions.json`（PDF 关掉也照记），包括建议、PDF 位置和 PM 写在决议末尾的"复查条件"，例如：
  ```
  收盘 > 745                            # 收复 745
  日期 >= 2026-12-11 且 收盘 > 701.45   # CPI 公布后站上 701.45
  到期 2027-01-08
  ```
- 每一行是一个触发条件，任一满足就该复查；只收程序能判断的条件（收盘价高于 / 低于、某日之后），"出现底背离"这类要判断的留在决议文字里。没写到期默认 30 天。
- 同一个代码出了新决议，旧的未结事项自动标为"被新决议取代"。
- `/journal` 查看未结事项，`/journal close 编号 原因` 手动关闭（例如已经按计划买了、或不再关注）。

**收盘后检查（`just watch`）**
- 不用大模型：先更新相关代码的日线，再逐条比对台账里的复查条件。
- 一行条件在**从不满足变成满足**的那天触发（决议时已经成立的不算）；Mac 关机错过几天也没关系，会看决议之后的每一根日线。
- 触发了：这条标为"已触发"，然后自动跑 `just review 代码`，把上次的执行计划和触发原因作为背景交给投委会，出新决议、PDF、通知、播报。没触发：什么都不做。过了到期日：标为"已过期"。
- `just watch --dry-run` 只列出会触发什么，不改台账、不开会。
- 安全阀：每天最多开 3 次会（`WATCH_MAX_REVIEWS`），`COMMITTEE_WATCH=off` 整体关闭，记录在 `journal/watch-log.jsonl`。

**市场数据库更新**
- 打开投委会时，后台自动更新行情条、自选和持仓里代码的日线（见下面的 `data/`）。
- 启动时不想更新：`COMMITTEE_DATA_AUTO=off just pi-pm`。

**命令打错的提示**
- 输入不存在的 `/命令`（例如把 `/ticker` 打成 `/ticket`），会提示最接近的正确命令，这句话不会发给投委会。

## 文件

- `portfolio.json`：你的账户规模和持仓（格式见 `portfolio.example.json`）。风险经理在任务书没写持仓时会读它，行情条也会显示其中的代码。
- `data/`：市场数据库，每个代码一个日线 CSV（如 `data/NVDA.csv`、`data/BTCUSDT.csv`），只保留最近 10 年、只存已收盘的 K 线。专家需要日线时先读这里，缺的当场补齐。打开投委会时自动更新行情条、自选和持仓里的代码；终端里用 `just data`（跟踪中的代码）、`just data all`（全部 CSV）或 `just data AMD TSLA`（指定代码）。日内周期和超过 10 年的历史照旧现场下载。
- `reports/`：每次投委会决议的 PDF，命名 `<月日年>-<代码-建议>-<时分秒>.pdf`。
- `journal/decisions.json`：决议台账（每条决议的建议、复查条件、状态），用 `/journal` 查看。
- `committee-logs/`：每位专家每次运行的完整记录，会一直累积，可以定期清理。
- `.env`：API key 等私密设置，`just` 启动时自动读入。不要分享这个文件。
  - `FRED_API_KEY`（免费）：宏观策略师的利率、通胀等数据。
  - `POLYGON_API_KEY`（可选，Massive 期权套餐）：情绪 / 资金流分析师的"隐含波动率历史位置"。没有它，这一项显示"未启用"，其他分析不受影响。
  - `MASSIVE_S3_ACCESS_KEY` / `MASSIVE_S3_SECRET_KEY`（可选，Massive Flat Files）："看跌 / 看涨成交量比的历史位置"。配置后先运行一次 `just options-volume` 下载一年历史（约 1 GB，十几分钟）。
- `data/iv/`：隐含波动率历史的缓存（用 Massive 时才有），每天增量更新。
- `data/options-volume/`：每个交易日每个标的的看涨 / 看跌期权成交量（用 Massive Flat Files 时才有），一天一个小文件，一年约 13 MB。

## PDF 技能

`skills/finance-report-pdf/` 是从 Claude Code 移植来的 PDF 技能，可以把 Markdown 做成专业 PDF：

```bash
just pdf openai -p "/skill:finance-report-pdf 把 notes.md 做成 PDF 放到 reports/"
```

## 需要知道的事

- 耗时：本地模型每位专家 1–3 分钟，一次完整投委会 3–5 分钟；云端模型专家同时运行，约 1–2 分钟。
- 数据来源：股票、ETF、VIX 和行情条来自 Yahoo Finance（可能延迟）；宏观数据来自 FRED，FOMC 日期来自美联储官网；期权、做空、内部人来自 Yahoo（配置了 Massive 时，隐含波动率的历史位置来自 Massive 期权数据），每日卖空量来自 FINRA，恐惧贪婪指数来自 CNN 和 alternative.me，加密资金费率来自 OKX；加密货币 K 线来自 Binance；新闻来自 Google News 和 Yahoo Finance RSS（只有标题和摘要）。只用已收盘的 K 线。

## 测试

```bash
just test                 # 离线测试 + 类型检查
TA_LIVE=1 just test       # 加上访问 Yahoo / Binance / Google News 的在线测试
```
