<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/roundtable-pi-dark.svg">
    <img src="assets/logo/roundtable-pi.svg" width="96" alt="圆桌派 Roundtable Pi">
  </picture>
</p>

# 圆桌派 Roundtable Pi

**基于 pi 的多专家投资委员会。**

AI 研究经理按问题和证据选择专家，投资经理解释取舍。Skills 提供研究方法。ATW 核对资料、保存简报、执行正式审查和跟踪决议。系统不下单。

## 从研究到复评

1. 运行 `just atw pi`（同 `just pi-pm`），直接问「研究 NVDA 最近两周的异动，核查听证记录，区分经营变化、市场和资金情绪的影响」。
2. 查看判断、来源和未解问题。要把本次简报送审，在同一会话输入 `/atw:review NVDA --follow`。研究和评估会调用模型，可能计费。没有有效组合时只提供研究判断。
3. 在 Pi 输入 `/atw:dashboard` 查分工、证据和决议。终端里用 `just atw dashboard --open` 打开同一个看板。用 `just atw after-close` 预览盘后复评和评分。手动执行时需显式开启保存和模型调用。

[统一工作流图](docs/atw-workflows.html) · [PDF](docs/atw-workflows.pdf) · [命令和监控迁移](docs/atw-cli.md)

**在 Codex 中委托研究** [安装本地插件](docs/atw-skills.md#在-codex-委托研究)后输入 `$atw:trader-mode 研究 NVDA 最近两周的异动及长期影响`。AI 选择专家、核查原文、按需补查，将依据和判断交给 ATW 校验并保存。详见[AI 主导研究](docs/atw-skills.md#在-codex-委托研究)。

**在终端委托研究** 先用 `just atw plan "请研究 NVDA 是否值得投资"` 离线预览分工。用 `just trader-mode "请研究 NVDA 是否值得投资" --open` 委托研究。它等同于 `just atw auto`。AI 研究经理按证据选人，计划无效时由程序按规则派工。有新线索时最多追加两轮调查。投资经理解释涨跌、比较可能原因并说明每份专家意见的取舍。会调用配置的模型，可能计费。加 `--data-only` 只联网取数和计算。详见[自主研究指南](docs/atw-cli.md#自主研究)和[技能目录与验证方法](docs/atw-skills.md)。

**只查本地** 运行 `just atw ask --open`，按提示输入“请研究 NVDA 是否值得投资”。默认检查本地证据，生成中文简报并打开看板。需要基本面、新闻或技术专家时运行 `just atw ask --experts --open`，问题会发送给配置的模型，可能计费。

运行 `just atw demo` 离线体验行情校验、财报复评和估值情景，打开 `reports/atw-p1-demo.html` 查看虚构案例。运行 `just atw dashboard --open` 打开本地 ATW 工作台。跟踪同一议题的多次判断、补查收盘条件和评分，请看 [ATW 命令指南](docs/atw-cli.md)。运行 `just atw methods` 查看可手动选择的研究方法。用 `just atw backtest trading/examples/assessment-bt.json` 预览日线回测，用 `just atw attribution` 查看决议的市场、个股和仓位归因。

## 安装

已有独立运行目录时，按[版本发布和更新指南](docs/atw-release.md)同步指定版本。

| 需要 | 安装 | 说明 |
|---|---|---|
| [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) | `npm i -g @earendil-works/pi-coding-agent` | 运行投委会的 agent 框架 |
| just、bun | `brew install just`；`curl -fsSL https://bun.sh/install \| bash` | 命令行入口、运行脚本和测试 |
| 一个模型（三选一） | 见下 | |
| uv、edge-tts（可选） | `curl -LsSf https://astral.sh/uv/install.sh \| sh`；`uv tool install edge-tts` | PDF 报告、可选的在线语音 |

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

进去后输入 `/atw:guide` 随时看这份说明，`/atw:doctor` 检查环境。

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
| 投资组合经理 | PM · 主席 | 比较不同解释、给出研究判断，送审后按组合约束拟案 | `just atw pi` |
| 研究经理 | RM | 按证据选择研究专家，组织补查和简报质检 | 同一会话 |
| 技术分析师 | `technical` | 趋势、关键价位、进出场、止损止盈；股票和加密货币 | `just pi-ta` |
| 基本面分析师 | `fundamental` | 估值、增长、盈利质量、财务健康；股票 / ETF | `just pi-fa` |
| 新闻分析师 | `news` | 大涨大跌的原因、最新新闻、财报日和跳空风险、新股解禁 | `just pi-na` |
| 宏观策略师 | `macro` | 大环境顺风还是逆风、FOMC / CPI 等事件日期、板块轮动 | `just pi-mc` |
| 情绪 / 资金流分析师 | `sentiment` | 是否拥挤：做空、内部人、期权、恐惧贪婪指数、加密资金费率 | `just pi-se` |
| 风险经理 | `risk` | 方案放进组合后的风险，批准 / 缩仓 / 否决，给出最大数量 | `just pi-rm` |
| 反方审查员 | `redteam` | 拍板前找漏洞：事实错误、报告矛盾、被忽略的风险 | `just pi-red` |
| 策略验证师 | `backtest` | [核对并回测可重复的技术规则](docs/backtesting.md) | `just pi-bt` |

AI 研究经理按问题选择专家，投资经理比较各方依据。你决定是否送审。正式草案必须经过风控和反方审核。回测只适用于有明确交易规则的假设。见[研究、评估与复盘流程图](docs/atw-workflows.pdf)。

## 用 `just atw pi` 打开投委会

Pi 启动时已加载 Trader Mode，直接输入研究问题即可。也可用 `/atw:trader-mode 研究 TSLA` 明确要求在当前会话主持单股研究。两种方式都不会自动送审。

输入 `/atw:experts` 查看当前阶段、团队分工和研究专家的出场记录。PM 和研究经理是同一会话承担的两项职责。启动时列出全体成员，实际派工取决于问题和证据。

- **自主研究**由研究经理从五位研究专家中选人。PM 解释采用哪些证据、有哪些分歧。
- **简报交付**后，如果 Pi 提供送审命令，由你在同一会话输入。继续追问不会自动发起评估。
- **正式评估**由 ATW 组织。只有明确的可回测规则才交给回测引擎。有效草案交给风险经理和反方审查员。没有有效组合时只交付研究判断。

`just pi-pm` 和旧的 `just pi-run --skill skills/trader-mode -e extensions/committee.ts` 都进入同一流程。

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

- 事件归因。问「NVDA 最近两周为什么下跌？哪些事件有原始公告支持？」
- 估值。问「MSFT 当前估值隐含多高的盈利增长？哪些假设最影响判断？」
- 反证。追问「如果主要原因是行业整体走弱，还有什么证据支持公司自身风险？」

直接找某位专家：`just pi-na -p "NVDA 最近为什么大跌？下次财报什么时候？"`

### 界面里的命令

输入 `/atw:` 查看补全。直接提问即可委托研究，也可以指定研究重点。带问题的技能命令会发给当前模型，可能计费。只输入技能名可查看用法。

| 研究重点 | Pi 技能 |
|---|---|
| 主持完整研究 | `/atw:trader-mode 研究 NVDA` |
| 核对证据、综合判断 | `/atw:research-manager`、`/atw:portfolio-manager` |
| 基本面、技术走势 | `/atw:fundamental-analysis`、`/atw:technical-analysis` |
| 新闻、资金情绪、宏观 | `/atw:news-analysis`、`/atw:sentiment-analysis`、`/atw:macro-strategy` |

简报保存或评估结束时，Pi 会提示你用 `/atw:dashboard` 打开研究看板。暂不能送审时，可到看板核查证据缺口和专家分歧。输入命令才会打开浏览器。

Pi 里的专家网格默认常驻两列。设为 1 到 4 列会恢复全员显示，窗口较窄时自动减少列数。项目把偏好保存在本机 `.atw-ui.json`。旧命令如 `/experts-grid 2` 和 `/atw-review NVDA` 仍可用。

| 命令 | 作用 |
|---|---|
| `/atw:guide` | 显示这份说明 |
| `/atw:doctor` | 检查环境 |
| `/atw:dashboard` | 用本地记录刷新并打开统一研究看板。不会调用模型、更新行情或启动评估 |
| `/atw:experts` | 查看当前阶段、全体角色、出场记录和审查条件 |
| `/atw:experts-grid 2` | 显示全员，优先排成 2 列 |
| `/atw:experts-grid active`、`/atw:experts-grid off` | 只显示工作中的专家、隐藏网格 |
| `/atw:ticker status` | 行情条的每个报价和数据时间 |
| `/atw:ticker add META AMZN` / `/atw:ticker remove TSLA` | 加入 / 移出自选（可一次多个；查不到的代码不会加入） |
| `/atw:ticker off` / `/atw:ticker on` | 关闭 / 打开行情条 |
| `/atw:voice brief`、`/atw:voice full` | 研究与评估摘要（默认）、详细播报 |
| `/atw:voice decision`、`/atw:voice changes` | 仅正式决议、仅变化和风险提醒 |
| `/atw:voice test`、`/atw:voice replay`、`/atw:voice status` | 试听、重播本会话最近的简报或评估、查看设置 |
| `/atw:voice all`、`/atw:voice off` | 连普通回答也读、关闭并停止播报 |
| `/atw:voice local`、`/atw:voice edge` | Mac 本地合成、微软在线合成 |
| `/atw:watchlist` | 查看研究跟踪。用 `/atw:watchlist add NVDA` 跟踪最新简报，用 `/atw:watchlist stop NVDA` 停止 |
| `/atw:review` | 输入 `/atw:review NVDA` 评估本会话刚交付的简报。加 `--follow` 预约决议后的复评 |
| `/atw:data status` | 市场数据库：每个代码的行数和日期范围 |
| `/atw:data update` / `/atw:data update all` / `/atw:data update NVDA AAPL` | 更新跟踪中的代码 / 全部 CSV / 指定代码 |

### 自动功能（不用设置）

- **行情条**（底部）：大盘、BTC、ETH、你的自选和持仓，每 60 秒刷新。
- **语音播报**　默认播报研究和评估摘要。Mac 在本地合成，输入 `/atw:voice edge` 可切换微软晓晓，播报文字会发送给微软。
- **PDF 报告**：每次决议存到 `reports/`，如 `120926-SPY-观望-173626.pdf`。`COMMITTEE_REPORT=off` 关闭。
- **议题账本**　正式评估写入 `.atw-review/ledger.sqlite`，对话简报单独保存。旧 `/report` 与 `/journal` 命令已退出这个会话。
- **数据更新**：打开时后台更新跟踪代码的日线。`COMMITTEE_DATA_AUTO=off` 关闭。
- **命令打错提示**：输入 `/atw:ticket` 这类不存在的命令，会提示最接近的命令，不会发给投委会。

## 一条命令运行 ATW 评估

[查看统一工作流图](docs/atw-workflows.html) · [PDF](docs/atw-workflows.pdf)

```bash
just atw review NVDA
just atw review NVDA AAPL
just atw review NVDA -q "财报前要不要减仓？"
just atw review NVDA --context "收盘站上 701.45"
just atw review ollama NVDA
```

`just review` 已退役，请使用 `just atw review`。每只股票单独评估。终端显示判断和派工理由，议题写入 ATW 账本，更新 `reports/atw.html`。默认尝试生成 PDF，在 macOS 上通知和播报。可用 `COMMITTEE_REPORT=off`、`COMMITTEE_NOTIFY=off`、`COMMITTEE_VOICE=off` 分别关闭。

评估时看板显示当前步骤、用时与本轮进度。`/atw:experts` 可查看分工。没有 `portfolio.json` 时只交付研究判断。有有效持仓记录并形成合规草案时，风控和反方独立审查。快捷评估默认不设监控。加 `--follow` 后按第 5 和第 20 个交易日复评。自定义条件请用 [ATW 结构化议题](docs/atw-cli.md)。

## ATW 定时值守

盘中、收盘、简报和看板读取同一个 ATW 账本。只有已建立监控条件的决议才会触发检查。普通研究和未成案的评估不会自动添加监控。

| 美东时间 | 系统行为 |
|---|---|
| 工作日 08:45 | 今日简报展示正在跟踪的条件和前一次盘后检查。 |
| 常规交易时段 10:30 至 15:30，每小时 | 越过价格线时提醒。当前价格仍越线至少 2% 时，当日每条决议最多安排一次紧急核查。只提供研究意见，收盘仍独立判断。 |
| 工作日 16:45 | 更新日线，补查尚未检查的收盘，记录命中并按需复评和评分。多个条件同日命中同一决议只建一个任务。 |

```sh
just schedule status          # 查看定时任务
just atw intraday             # 只预览。休市时跳过
just atw watchlist            # 查看研究假设、反证和下次核查时间
just atw events NVDA          # 联网预览受监控股票的重大事件与到期核查，不调用模型
just atw after-close          # 只预览盘后命中与到期评分
just dashboard                # 打开统一工作台，必要时刷新事件日历
just atw dashboard --open     # 用本地数据生成并打开同一个工作台
```

新安装用 `just schedule install` 在当前项目目录启用。只在一个目录安装。定时任务默认遇到复评会调用 Pi，可能计费。`ATW_WATCH=ledger` 只记录命中、提醒与待办，`COMMITTEE_WATCH=off` 暂停定时值守。手动命令需加 `--apply` 才保存，加 `--apply --resume` 才调用模型。盘中报价可能延迟。没有有效持仓时只交付研究意见。

[重大事件监控](docs/atw-cli.md#跟踪重大事件)默认关闭。即使没有交易方案，也能用 `just atw watchlist add NVDA` 跟踪已交付的研究。设置 `ATW_RESEARCH_WATCH=auto` 让后续合格研究自动加入。设置 `ATW_EVENTS=notify` 让盘中和盘后任务查询公开新闻和披露、提醒并排队，或用 `ATW_EVENTS=resume` 自动调用模型复核，可能计费。每只股票每个美东日最多新建一次事件或研究假设复核。复核保留原决议和价格条件。

要停止跟踪单个议题，先用 `just atw list` 找到编号，再用 `just atw close CASE_ID`。历史决议和评分保留。要看任务日志，打开 `logs/schedule/`。原来的 `journal/` 仅用于历史查阅与一次性导入。

## 命令一览（just）

所有命令都在项目目录里用 `just` 运行。**直接敲 `just` 会按下面的分组列出全部命令和一句话说明。**

两个通用规则：
- **选模型**：Pi 专家命令，第一个参数可以写 `ollama`、`openai`（Codex 订阅）或 `deepseek`，不写就用 pi 的默认模型（`just atw review` 也一样），例如 `just pi-pm openai`、`just pi-ta openai -p "…"`。
- **一次性提问**：加 `-p "问题"`，不进界面，答完就退出。

| 分组 | 命令 | 作用 |
|---|---|---|
| 投委会 | `just atw pi` | 打开投委会对话，同 `just pi-pm` |
| | `just atw review NVDA` | 不进界面跑一次投委会，出 PDF、通知、播报 |
| 自主运行 | `just schedule install` / `status` / `uninstall` / `run` | 安装 / 查看 / 卸载定时任务，或手动跑一次收盘后任务 |
| | `just atw intraday` / `just atw after-close` | 盘中和盘后预览 |
| | `just brief` | 生成今日简报 |
| | `just dashboard` | 打开 ATW 工作台，查看研究、监控、投委会与复盘 |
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
| `ticker.json` | 你的自选（用 `/atw:ticker` 管理） | 否 |
| `portfolio.json` | 你的账户和持仓，手工维护（格式见 `portfolio.example.json`）；没有时仅交付研究判断 | 否 |
| `.env` | API key | 否 |
| `data/` | 日线数据库（10 年、只存已收盘 K 线，缺的自动补）；`just data` / `just data all` / `just data AMD TSLA` 手动更新 | 否 |
| `data/iv/`、`data/options-volume/` | 隐含波动率和期权成交量历史（用 Massive 时才有；`just options-volume` 补齐） | 否 |
| `reports/` | 决议 PDF（盘中紧急复查的在 `reports/intraday/`）、每日简报、工作台 `atw.html` 和兼容入口 `dashboard.html` | 否 |
| `.atw-review/` | ATW 账本、研究资料与复评记录 | 否 |
| `journal/` | 只读历史记录 | 否 |
| `committee-logs/`、`logs/` | 专家运行记录和定时任务日志，可定期清理 | 否 |

换一台机器 clone 后：`cp .env.example .env` 填好 key，跑 `just doctor`；数据会自动下载，期权成交量历史要再跑一次 `just options-volume`。

## 其他

- **使用指南（PDF）**：`docs/圆桌派使用指南.pdf`，源文件见 `docs/user-guide.md`。
- **PDF 技能**：`skills/finance-report-pdf/` 能把 Markdown 做成专业 PDF：`just pdf openai -p "/skill:finance-report-pdf 把 notes.md 做成 PDF 放到 reports/"`。
- **数据来源**：行情、财报、期权、做空、内部人来自 Yahoo Finance（可能延迟）；宏观来自 FRED 和美联储官网；每日卖空量来自 FINRA；恐惧贪婪指数来自 CNN 和 alternative.me；加密 K 线来自 Binance、资金费率来自 OKX；新闻来自 Google News 和 Yahoo RSS（只有标题和摘要）；期权历史来自 Massive（可选）。只用已收盘的 K 线。
- **许可证**：MIT，见 `LICENSE`。
- **测试**：`just test`（离线测试 + 类型检查）；`TA_LIVE=1 just test`（加上在线测试）。
