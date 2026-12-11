<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/roundtable-pi-dark.svg">
    <img src="assets/logo/roundtable-pi.svg" width="96" alt="圆桌派 Roundtable Pi">
  </picture>
</p>

# 圆桌派 Roundtable Pi

**基于 pi 的多专家投资委员会。**

投资组合经理（PM）主持投委会。PM 没有行情工具，只能召集专家；每位专家是一个独立的 pi 进程，用自己的工具拿数据（数字由工具算，不靠模型心算），专家之间看不到对方的报告。PM 汇总后给出投委会决议。

结论只是研究和决策辅助，不是投资建议；系统只给建议，从不下单。

## 三种用法

| 用法 | 命令 | 适合 |
|---|---|---|
| 对话 | `just pi-pm` | 自己提问、追问，来回讨论 |
| 一条命令 | `just review NVDA` | 不进界面，跑完一次投委会，出 PDF、通知、播报 |
| 自主运行（Agentic） | `just schedule install` | 投委会自己定下次什么时候再看、自己盯、自己重开会；你只看结果 |

## 安装

| 需要 | 安装 | 说明 |
|---|---|---|
| [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) | `npm i -g @earendil-works/pi-coding-agent` | 运行投委会的 agent 框架 |
| just、bun | `brew install just`；`curl -fsSL https://bun.sh/install \| bash` | 命令行入口、运行脚本和测试 |
| 一个模型（三选一） | 见下 | |
| uv、edge-tts（可选） | `curl -LsSf https://astral.sh/uv/install.sh \| sh`；`uv tool install edge-tts` | PDF 报告、语音播报 |

**模型**（第一次建议用云端，最省事）：

- **Codex 订阅**（推荐）：`pi auth login openai-codex`，然后 `just pi-pm openai`。
- **DeepSeek**（按量付费）：`pi auth login deepseek`，然后 `just pi-pm deepseek`。
- **本地 Ollama**（免费）：`just pi-pm ollama`。本地模型约 37 GB，**建议 64 GB 以上内存的 Apple Silicon Mac**。安装：`ollama pull robit/qwen4-35b-a3b-obliterated && ollama create qwen4-35b-a3b-obliterated-1m -f Modelfile`。内存不够可以换更小的模型：`PI_MODEL=ollama/<模型名> just pi-pm`。

然后：

```bash
git clone https://github.com/aicoder2048/pi-stock-investment.git && cd pi-stock-investment
bun install
cp .env.example .env      # 填 key，全部可选
just doctor               # 逐项检查，缺什么会告诉你怎么装
```

语音播报、通知和定时任务只支持 macOS；其他功能在 Linux 上也能用。

## 开始

```bash
just doctor            # 检查环境：缺什么、怎么装
just pi-pm openai      # 打开投委会（Codex）；不写模型就用 pi 的默认模型
```

进去后输入 `/guide` 随时看这份说明，`/doctor` 检查环境。

`.env`（私密，不要分享，`just` 启动时自动读入）：

| 变量 | 必需吗 | 用途 |
|---|---|---|
| `FRED_API_KEY` | 建议（免费） | 宏观策略师的利率、通胀、信用数据 |
| `POLYGON_API_KEY` | 可选（Massive 期权套餐） | 隐含波动率在过去一年的位置 |
| `MASSIVE_S3_ACCESS_KEY` / `MASSIVE_S3_SECRET_KEY` | 可选（Massive Flat Files） | 看跌 / 看涨成交量比在过去一年的位置；配置后先跑一次 `just options-volume`（下载约 1 GB，十几分钟） |
| `COMMITTEE_WATCH=off` | 可选 | 暂停自主运行（检查和简报） |

没有可选的 key，对应那一项显示"未启用"，其他分析照常。

## 成员

| 专家 | 代号 | 负责 | 单独使用 |
|---|---|---|---|
| 投资组合经理 | （主持） | 拆解问题、召集专家、起草方案、汇总决策 | `just pi-pm` |
| 技术分析师 | `technical` | 趋势、关键价位、进出场、止损止盈；股票和加密货币 | `just pi-ta` |
| 基本面分析师 | `fundamental` | 估值、增长、盈利质量、财务健康；股票 / ETF | `just pi-fa` |
| 新闻分析师 | `news` | 大涨大跌的原因、最新新闻、财报日和跳空风险、新股解禁 | `just pi-na` |
| 宏观策略师 | `macro` | 大环境顺风还是逆风、FOMC / CPI 等事件日期、板块轮动 | `just pi-mc` |
| 情绪 / 资金流分析师 | `sentiment` | 是否拥挤：做空、内部人、期权、恐惧贪婪指数、加密资金费率 | `just pi-se` |
| 风险经理 | `risk` | 方案放进组合后的风险，批准 / 缩仓 / 否决，给出最大数量 | `just pi-rm` |
| 反方审查员 | `redteam` | 拍板前找漏洞：事实错误、报告矛盾、被忽略的风险 | `just pi-red` |
| 策略验证师 | `backtest` | 回测方案里的技术信号过去有没有优势 | `just pi-bt` |

流程：**研究会**（技术 + 基本面 + 新闻，按需加宏观和情绪）→ PM 起草方案 → **审核会**（风险经理 + 反方审查员，可选策略验证师）→ PM 决议。

<p align="center"><img src="assets/screenshots/meeting-flow.png" width="720" alt="一次投委会的流程：你的问题 → PM 写任务书 → 研究会 → PM 起草方案 → 审核会 → 投委会决议"></p>

## 对话：`just pi-pm`

![圆桌派的 Pi 界面：上方是 PM 的决议和复查条件，下方是主持人和每位专家的状态卡片，底部是行情条](assets/screenshots/tui.png)

### 换模型

不给模型时用 pi 自己的默认模型（`~/.pi/agent/settings.json` 的 `defaultProvider`/`defaultModel`，即 pi 登录的那个）。第一个参数选模型，专家自动跟 PM 用同一个模型（每个专家配方也能这样用）：

```bash
just pi-pm                     # pi 的默认模型
just pi-pm ollama              # 本地 Ollama（免费，数据不出 Mac）
just pi-pm openai              # Codex 订阅（质量最好），专家同时运行
just pi-pm deepseek            # 按量付费
PI_MODEL=openai-codex/gpt-6.2-astra just pi-pm   # 其他模型写全名
```

不使用 `anthropic/*`（在 pi 里按 API 计费，项目会拒绝）。用云端模型时，任务书里的账户规模和持仓会发给该提供商。

### 可以问的问题

- 新开仓：`我账户 10 万美元，NVDA 现在能买吗？买多少、止损放哪？`
- 已有持仓：`已经持有 0.3 个 BTC，成本 62000，现在加仓还是止损？`
- 验证信号：`用超级趋势翻多做 BTC 进场信号可靠吗？`
- 为什么涨跌：`NVDA 最近为什么大跌？`
- 组合风险（先准备 `portfolio.json`）：`我的持仓风险大不大？`

直接找某位专家：`just pi-na -p "NVDA 最近为什么大跌？下次财报什么时候？"`

### 界面里的命令

| 命令 | 作用 |
|---|---|
| `/guide` | 显示这份说明 |
| `/doctor` | 检查环境（含可选 Futu OpenD 状态与配额） |
| `/sync` / `/sync --normalize 100000` | 从 Futu OpenD 同步实盘持仓到 `portfolio.json`（可选净值脱敏缩放） |
| `/experts` | 列出投委会成员和出场次数 |
| `/experts-grid 2` | 专家看板改成 2 列 |
| `/ticker status` | 行情条的每个报价和数据时间 |
| `/ticker add META AMZN` / `/ticker remove TSLA` | 加入 / 移出自选（可一次多个；查不到的代码不会加入） |
| `/ticker off` / `/ticker on` | 关闭 / 打开行情条 |
| `/voice on` / `/voice all` / `/voice off` / `/voice status` | 语音：只播决议（默认）/ 每个答复都播 / 关闭 / 查看 |
| `/report on` / `/report off` / `/report status` | 决议自动存 PDF（默认开）/ 关闭 / 查看 |
| `/journal` / `/journal all` / `/journal close 编号 [原因]` | 决议台账：等待复查的事项 / 最近 30 条 / 手动关闭一条 |
| `/data status` | 市场数据库：每个代码的行数和日期范围 |
| `/data update` / `/data update all` / `/data update NVDA AAPL` | 更新跟踪中的代码 / 全部 CSV / 指定代码 |

### 自动功能（不用设置）

- **行情条**（底部）：大盘、BTC、ETH、你的自选和持仓，每 60 秒刷新。
- **语音播报**：出决议时用晓晓女声读结论和执行计划（macOS；文字会发给微软语音服务）。`COMMITTEE_VOICE=off` 关闭。
- **PDF 报告**：每次决议存到 `reports/`，如 `120926-SPY-观望-173626.pdf`。`COMMITTEE_REPORT=off` 关闭。
- **决议台账**：每次决议记进台账（见下面"自主运行"）。
- **数据更新**：打开时后台更新跟踪代码的日线。`COMMITTEE_DATA_AUTO=off` 关闭。
- **命令打错提示**：输入 `/ticket` 这类不存在的命令，会提示最接近的命令，不会发给投委会。

## 一条命令：`just review`

```bash
just review NVDA                               # 默认问题：现在该怎么做
just review NVDA AAPL                          # 每个代码各开一次，依次进行
just review NVDA -q "财报前要不要减仓？"         # 自己的问题
just review NVDA --context "收盘站上 701.45"    # 附上背景
just review ollama NVDA                        # 换模型（ollama / deepseek / openai）
```

- 默认用 **pi 的默认模型**（和其他命令一样）；也可设 `REVIEW_MODEL=ollama`。
- PM 不会反问；缺的信息按默认处理并写明：没有 `portfolio.json` 就按 10 万美元空仓、单笔风险 1%。
- 结论打印在终端，PDF 存 `reports/`，弹出通知并播报（`COMMITTEE_NOTIFY=off`、`COMMITTEE_VOICE=off` 可关）。
- 用时：Codex 约 2–5 分钟，本地 Ollama 约 7 分钟。

<p align="center"><img src="assets/screenshots/report.png" width="600" alt="投委会决议 PDF：问题、参会专家、决议、专家意见摘要和复查条件"></p>

## 自主运行（Agentic）

对话模式下，投委会只在你提问时工作。自主运行让它**自己决定什么时候需要再看一次**：每份决议都带着"什么情况下要重新评估"，系统每天收盘后自己检查，条件满足就自己重开投委会，新决议再定下一轮条件。你不用发起，也不用盯盘。

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400, "nodeSpacing": 40, "rankSpacing": 50}}}%%
flowchart LR
    D["投委会决议<br/>PM + 专家"] --> J["复查条件记进台账<br/>PM 自己写"]
    J --> W["每天收盘后程序检查<br/>不用大模型"]
    W --> C{"条件满足？"}
    C -- 否 --> Z["安静，明天再查"]
    Z --> W
    C -- 是 --> R["自动重开投委会<br/>带上次的计划和触发原因"]
    R -- "新决议 + PDF + 通知 + 播报" --> D
    classDef llm fill:#DCEBFA,stroke:#0B5CAB,stroke-width:2px,color:#0B2545
    classDef prog fill:#EEF1F4,stroke:#6E7781,stroke-width:1px,color:#1F2328
    classDef gate fill:#FDF3E1,stroke:#B7791F,stroke-width:1px,color:#1F2328
    class D,R llm
    class J,W,Z prog
    class C gate
```

蓝色环节用大模型，灰色环节是普通程序；大部分日子里只有灰色环节在跑。

**谁做什么**

| | 系统自己做 | 你做 |
|---|---|---|
| 决定盯什么 | PM 在每份决议末尾写复查条件（价格线、事件日期、到期日） | 想让它盯一只新股票，就 `just review 代码` 或在对话里问一次 |
| 盯盘 | 每个交易日收盘后更新数据、逐条检查，开盘前出简报 | 不用 |
| 开会 | 条件满足就召集专家，按正常流程（研究 → 方案 → 风控 + 反方审查）出新决议 | 不用 |
| 收尾 | 新决议取代旧的；触发、过期的条目自动结案 | 情况变了（已经买了、不再关注）才 `/journal close` |
| 交易 | **从不下单** | 看了决议，自己决定 |

**边界**

- 只盯台账里有的代码，不会主动寻找新机会（下一阶段）。
- 不知道你实际买卖了什么，除非你更新 `portfolio.json`。
- 自主程度有边界：用 pi 的默认模型（目前是 Codex 订阅），拒绝 `anthropic/*`；把 pi 的默认改成按量计费的模型，无人值守的复查也会跟着按量计费；`COMMITTEE_WATCH=off` 随时暂停。

### 决议台账和复查条件

每条决议的末尾，PM 会写"复查条件"，记进 `journal/decisions.json`：

```
收盘 > 735.21                 # 反弹站稳，复查
收盘 < 714.55                 # 下行风险，复查
日期 >= 2026-12-11            # CPI 公布后复查
到期 2027-01-09
```

- 每行一个触发条件，任一满足就重开投委会；只收程序能判断的（收盘价高于 / 低于、某个交易日之后）。
- 一行在**从不满足变成满足**的那天触发；决议时已经成立的不算。
- 同一代码出了新决议，旧的自动标为"被新决议取代"；没写到期默认 30 天。
- 你不用管理台账。只有你的情况变了（已经买了、不再关注），才用 `/journal close 编号 原因` 关掉一条。

### 看它在做什么：看板和菜单栏

```bash
just dashboard            # 在浏览器打开看板
just menubar install      # 菜单栏图标（先 brew install --cask swiftbar）
```

![圆桌派看板：顶部一句话结论，左栏每只股票离触发线多远，中间 24 小时表盘，右栏更远的日程和值守记录](assets/screenshots/dashboard.png)

- **看板**（`reports/dashboard.html`，只在本机）："事件表盘"。顶部一句话结论（有没有要你处理的事、接下来最可能发生什么），下面一条行情滚动条。左栏：在盯的每只股票离上下触发线多远，以及它的下一件事（复查日等）；中栏：一块 24 小时表盘，指针是现在，绿色弧线倒数到下一次自动运行，未来 24 小时的事（简报、值守、CPI 等宏观事件、复查日）按时间挂在外圈；右栏：24 小时以后的事（宏观事件、所盯股票的财报日和除息日，60 天内）和最近两次值守的记录。表盘内圈是过去 24 小时已经发生的事（宏观事件结果、简报、值守、决议），外圈是接下来的事；鼠标悬停看详情，点一下打开结果（多条时固定浮窗再选）。中心有"刚公布"的结果入口。右上角可切换浅色 / 深色 / 水墨三套配色，看板、简报和成绩单共用，记在浏览器里。日历缓存在 `data/calendar.json`，简报和收盘后值守会刷新它。每次定时任务跑完自动更新，页面每 5 分钟自动重新载入。
- **菜单栏图标**：绿色对勾 = 正常；橙色铃铛 = 最近 3 天有自动复查、出了新决议；红色三角 = 有问题要处理。数字是等待复查的条数。点开能看到每条事项、点 PDF、打开看板。每 5 分钟刷新。

### 定时任务

```bash
just schedule install     # 一次性安装（macOS launchd）
just schedule status      # 上次运行结果和日志
just schedule uninstall   # 卸载
just schedule run         # 现在手动跑一次收盘后任务
just watch --dry-run      # 只看会触发什么，不改台账、不开会
just brief                # 现在生成一份今日简报
```

每个交易日（美东时间，安装时换算成本机时区）：

| 时间（美东） | 做什么 | 用大模型吗 |
|---|---|---|
| 10:30–15:30 每小时 | 盘中检查（`just intraday`）：价格线盘中被越过 → 提醒；"盘中"硬线被碰到或越过收盘线 2% 以上 → 简化版投委会紧急复查，报告存 `reports/intraday/` | 只在紧急复查时（pi 默认模型） |
| 16:45 | 更新日线 → 补期权成交量 → `just watch` 检查台账，触发了才跑 `just review`（带上次的计划和触发原因）→ 收盘复盘：今天公布的宏观事件的实际数值和收盘涨跌（`reports/briefs/<日期>-close.html`） | 只在触发时（pi 默认模型） |
| 08:45 | 今日简报：已公布宏观事件的结果（FRED 实际值对比上一期、当天涨跌）、等待复查的事项、价格离每条线多远、未来 3 天宏观事件；存 `reports/briefs/` 的 `.md` 和 `.html`，看板里可直接点开，只弹通知 | 不用 |

- 有事才找你：自动复查的建议和上次不一样（比如观望 → 减仓），才弹通知、播报；建议没变只记账、存 PDF，看板上写"建议不变"。
- 决议成绩单：`just scorecard`（看板右下角也有入口）把每条决议和之后 5、20 个交易日的实际涨跌对照。买入涨了算对，减仓跌了算对，观望没错过大涨（5 日 >3%、20 日 >5%）算对。
- Mac 睡眠错过的任务唤醒后补跑；关机时不跑。
- 安全阀：`COMMITTEE_WATCH=off` 暂停；日志在 `logs/schedule/`。
- 移动了项目目录或换了时区，重新 `just schedule install`。

## 命令一览（just）

所有命令都在项目目录里用 `just` 运行。**直接敲 `just` 会按下面的分组列出全部命令和一句话说明。**

两个通用规则：
- **选模型**：凡是会用到大模型的命令，第一个参数可以写 `ollama`、`openai`（Codex 订阅）或 `deepseek`，不写就用 pi 的默认模型（`just review` 也一样），例如 `just pi-pm openai`、`just pi-ta openai -p "…"`。
- **一次性提问**：加 `-p "问题"`，不进界面，答完就退出。

| 分组 | 命令 | 作用 |
|---|---|---|
| 投委会 | `just pi-pm` | 打开投委会对话（全名 `portfolio-manager`） |
| | `just review NVDA` | 不进界面跑一次投委会，出 PDF、通知、播报 |
| 自主运行 | `just schedule install` / `status` / `uninstall` / `run` | 安装 / 查看 / 卸载定时任务，或手动跑一次收盘后任务 |
| | `just watch` | 检查决议台账，触发了才开会；`--dry-run` 只看不做 |
| | `just brief` | 生成今日简报 |
| | `just dashboard` | 打开自主运行看板 |
| | `just menubar install` / `uninstall` | 菜单栏图标（需要 SwiftBar） |
| 专家 | `just pi-ta` · `pi-fa` · `pi-na` · `pi-mc` · `pi-se` · `pi-rm` · `pi-red` · `pi-bt` | 单独找技术 / 基本面 / 新闻 / 宏观 / 情绪 / 风险 / 反方 / 策略验证，不经过 PM |
| 数据 | `just data` / `just data all` / `just data NVDA` | 更新日线：跟踪中的代码 / 全部 / 指定代码 |
| | `just options-volume` | 期权成交量历史（可选，Massive） |
| 维护 | `just doctor` | 检查环境，缺什么、怎么装 |
| | `just test` | 测试和类型检查 |
| | `just pdf` | 把 Markdown 做成专业 PDF |
| | `just pi-run` | 直接运行 pi（其他命令都通过它） |

## 文件和目录

| 位置 | 内容 | 进 git 吗 |
|---|---|---|
| `ticker.json` | 你的自选（用 `/ticker` 管理） | 否 |
| `portfolio.json` | 你的账户和持仓，手工维护（格式见 `portfolio.example.json`）；没有就按空仓 | 否 |
| `.env` | API key | 否 |
| `data/` | 日线数据库（10 年、只存已收盘 K 线，缺的自动补）；`just data` / `just data all` / `just data AMD TSLA` 手动更新 | 否 |
| `data/iv/`、`data/options-volume/` | 隐含波动率和期权成交量历史（用 Massive 时才有；`just options-volume` 补齐） | 否 |
| `reports/` | 决议 PDF（盘中紧急复查的在 `reports/intraday/`）、每日简报、看板 `dashboard.html` | 否 |
| `journal/` | 决议台账和检查记录 | 否 |
| `committee-logs/`、`logs/` | 专家运行记录和定时任务日志，可定期清理 | 否 |

换一台机器 clone 后：`cp .env.example .env` 填好 key，跑 `just doctor`；数据会自动下载，期权成交量历史要再跑一次 `just options-volume`。

## 其他

- **使用指南（PDF）**：`docs/圆桌派使用指南.pdf`，14 页，适合从头读一遍；源文件 `docs/user-guide.md`，改完用 techdoc-pdf 重新生成。
- **PDF 技能**：`skills/finance-report-pdf/` 能把 Markdown 做成专业 PDF：`just pdf openai -p "/skill:finance-report-pdf 把 notes.md 做成 PDF 放到 reports/"`。
- **数据来源**：行情、财报、期权、做空、内部人来自 Yahoo Finance（可能延迟）；宏观来自 FRED 和美联储官网；每日卖空量来自 FINRA；恐惧贪婪指数来自 CNN 和 alternative.me；加密 K 线来自 Binance、资金费率来自 OKX；新闻来自 Google News 和 Yahoo RSS（只有标题和摘要）；期权历史来自 Massive（可选）。只用已收盘的 K 线。
- **许可证**：MIT，见 `LICENSE`。
- **测试**：`just test`（离线测试 + 类型检查）；`TA_LIVE=1 just test`（加上在线测试）。
