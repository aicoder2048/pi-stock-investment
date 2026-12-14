# 一页看懂

## 这是什么

AI 研究经理按问题和证据选择专家，投资经理解释取舍。Skills 提供研究方法。ATW 核对资料、保存简报、执行正式审查和跟踪决议。系统不下单。

## 从研究到复评

1. 运行 `just atw pi`（同 `just pi-pm`），直接问「研究 NVDA 最近两周的异动，核查听证记录，区分经营变化、市场和资金情绪的影响」。
2. 查看判断、来源和未解问题。要把本次简报送审，在同一会话输入 `/atw:review NVDA --follow`。研究和评估会调用模型，可能计费。没有有效组合时只提供研究判断。
3. 用 `just atw dashboard --open` 查分工、证据和决议。用 `just atw after-close` 预览盘后复评和评分。手动执行时需显式开启保存和模型调用。

[统一工作流图](atw-workflows.html) · [PDF](atw-workflows.pdf) · [命令和监控迁移](atw-cli.md)

# 快速上手

## 准备：安装

| 需要 | 安装 |
|---|---|
| pi（agent 框架） | `npm i -g @earendil-works/pi-coding-agent` |
| just、bun | `brew install just`；bun 的安装命令见 bun.sh 首页 |
| 项目本身 | `git clone https://github.com/aicoder2048/pi-stock-investment.git`，进目录后 `bun install` |
| uv、edge-tts（可选） | PDF 报告和可选的在线语音：`uv tool install edge-tts` |

还需要一个模型，三选一：

- **Codex 订阅**（推荐，最省事）：`pi auth login openai-codex`。
- **DeepSeek**（按量付费）：`pi auth login deepseek`。
- **本地 Ollama**（免费）：本地模型约 37 GB，建议 64 GB 以上内存的 Apple Silicon Mac；按 `just doctor` 的提示下载。内存不够可以换更小的模型。

语音、通知和定时任务只支持 macOS，其他功能在 Linux 上也能用。

## 第一步：检查环境

```bash
just doctor
```

它会逐项检查需要的程序、登录状态和网络，缺什么就告诉你怎么装。全部显示通过再往下走。

## 第二步：填写 API key

```bash
cp .env.example .env
```

然后打开 `.env` 填写。只有第一项建议填，其余都是可选的：

| 变量 | 是否必需 | 用途 |
|---|---|---|
| `FRED_API_KEY` | 建议，免费 | 宏观策略师的利率、通胀、信用数据 |
| `POLYGON_API_KEY` | 可选（Massive 期权套餐） | 隐含波动率在过去一年的位置 |
| `MASSIVE_S3_ACCESS_KEY` / `MASSIVE_S3_SECRET_KEY` | 可选（Massive Flat Files） | 看跌 / 看涨成交量比在过去一年的位置 |

缺了可选的 key，对应那一项会显示"未启用"，其他分析照常进行，不算报错。`.env` 只在本机，不进 git，不要分享。

## 第三步：开第一次会

```bash
just atw pi
```

在输入框里直接提问，例如：

> 请研究 NVDA 最近两周的波动，区分市场、消息和经营变化的影响。

交付后先看简报。需要进一步评估时，在同一会话输入 `/atw:review NVDA`。进入界面后随时输入 `/atw:guide` 可以查看说明。

# 投委会怎么工作

## 成员

| 专家 | 负责 | 单独使用 |
|---|---|---|
| 投资组合经理（PM） | 主席，综合专家意见，送审后按组合约束拟案 | `just atw pi` |
| 研究经理（RM） | 选择研究专家，补查关键疑点，核对简报 | 同一会话 |
| 技术分析师 | 趋势、关键价位、进出场时机、止损止盈；股票和加密货币 | `just pi-ta` |
| 基本面分析师 | 估值、增长、盈利质量、财务健康 | `just pi-fa` |
| 新闻分析师 | 大涨大跌的原因、最新新闻、财报日与跳空风险、新股解禁 | `just pi-na` |
| 宏观策略师 | 大环境顺风还是逆风、FOMC / CPI 等事件日期、板块轮动 | `just pi-mc` |
| 情绪 / 资金流分析师 | 交易是否拥挤：做空、内部人、期权、恐惧贪婪指数、资金费率 | `just pi-se` |
| 风险经理 | 方案放进组合后的风险；批准、缩仓或否决，并给出最大数量 | `just pi-rm` |
| 反方审查员 | 拍板前找漏洞：事实错误、报告之间的矛盾、被忽略的风险 | `just pi-red` |
| 策略验证师 | [核对并回测可重复的技术规则](backtesting.md) | `just pi-bt` |

## 一次会议的流程

启动时列出全体成员。PM 和研究经理是同一会话的两项职责。研究经理按证据选择基本面、新闻、技术、资金情绪和宏观专家。送审后，回测引擎只验证明确的技术规则。看板会列出专家取舍、证据缺口和哪些新事实会改变判断。没有原文就保留疑点，不能把消息和股价同时发生写成已证实的因果关系。

申请正式评估时，ATW 按编号核验简报与交易日，投资经理结合组合约束提出草案。有效草案必须经过独立风控与反方审查。看板区分研究意见、决议和后续复盘。评估可直接运行 `just atw review NVDA`，要先调查再送审则运行 `just atw auto "研究 NVDA" --review --follow --open`。

# 用 just atw pi 打开投委会

## 选模型

不写模型就用 pi 的默认模型（`~/.pi/agent/settings.json` 里的 `defaultProvider` / `defaultModel`）。第一个参数选模型，专家自动跟 PM 使用同一个模型：

```bash
just pi-pm                # pi 的默认模型
just pi-pm ollama         # 本地 Ollama：免费，数据不出 Mac
just pi-pm openai         # Codex 订阅：质量最好，专家同时运行
just pi-pm deepseek       # DeepSeek：按量付费
```

各模型的区别见"模型与费用"一章。

## 可以问什么

| 类型 | 例子 |
|---|---|
| 事件归因 | NVDA 最近两周的跌幅中，哪些交易日有可核实的催化事件？ |
| 估值 | MSFT 当前估值隐含多高的盈利增长？ |
| 反证 | 除了行业整体走弱，还有什么证据支持公司自身风险？ |

简报交付后可以追问。追问本身不会产生新决议。需要评估新判断时，请在交付后输入 `/atw:review 股票代码`。

## 界面里的命令

| 命令 | 作用 |
|---|---|
| `/atw:guide`、`/atw:doctor` | 查看说明、检查环境 |
| `/atw:trader-mode 研究 NVDA` | 委托研究，也可直接提问。输入 `/atw:` 查看补全 |
| `/atw:experts` | 查看阶段、分工和出场记录 |
| `/atw:experts-grid 2` | 常驻全员看板，默认两列，可选 1 到 4 列 |
| `/atw:experts-grid active`、`/atw:experts-grid off` | 仅看工作中的专家、隐藏网格。重启后沿用 |
| `/atw:ticker add META AMZN`、`/atw:ticker remove TSLA` | 管理自选（底部行情条） |
| `/atw:ticker status`、`/atw:ticker off`、`/atw:ticker on` | 查看报价、关闭或打开行情条 |
| `/atw:voice brief`、`/atw:voice full` | 研究与评估摘要（默认）、详细播报 |
| `/atw:voice decision`、`/atw:voice changes` | 仅正式决议、仅变化和风险提醒 |
| `/atw:voice test`、`/atw:voice replay`、`/atw:voice status` | 试听、重播本会话最近的简报或评估、查看设置 |
| `/atw:voice all`、`/atw:voice off` | 连普通回答也读、关闭并停止播报 |
| `/atw:voice local`、`/atw:voice edge` | Mac 本地合成、微软在线合成 |
| `/atw:review` | 输入 `/atw:review NVDA` 评估本会话刚交付的简报。加 `--follow` 预约决议后的复评 |
| `/atw:data status`、`/atw:data update` | 查看或更新市场数据库 |

命令打错时（比如把 `/atw:ticker` 打成 `/atw:ticket`），界面会提示最接近的命令，这句话不会发给投委会。

## 自动发生的事

打开 `just pi-pm` 就有，不用设置：

- **行情条**：界面底部显示大盘、BTC、ETH、你的自选和持仓，每 60 秒刷新。
- **语音播报**　默认播报研究和评估摘要。Mac 在本地合成，输入 `/atw:voice edge` 可切换微软晓晓，播报文字会发送给微软。
- **PDF 报告**：每份决议存到 `reports/`，例如 `120926-SPY-观望-173626.pdf`。
- **议题账本**　正式评估写入 `.atw-review/ledger.sqlite`，对话简报单独保存。旧 `/report` 与 `/journal` 命令已退出这个会话。
- **数据更新**：打开时在后台更新跟踪代码的日线。

# 一条命令运行 ATW 评估

[查看统一工作流图](atw-workflows.html) · [PDF](atw-workflows.pdf)

```bash
just atw review NVDA
just atw review NVDA AAPL
just atw review NVDA -q "财报前要不要减仓？"
just atw review NVDA --context "收盘站上 701.45"
just atw review ollama NVDA
```

`just review` 已退役，请使用 `just atw review`。每只股票单独评估。终端显示判断和派工理由，议题写入 ATW 账本，更新 `reports/atw.html`。默认尝试生成 PDF，在 macOS 上通知和播报。可用 `COMMITTEE_REPORT=off`、`COMMITTEE_NOTIFY=off`、`COMMITTEE_VOICE=off` 分别关闭。

评估时看板显示当前步骤、用时与本轮进度。`/atw:experts` 可查看分工。没有 `portfolio.json` 时只交付研究判断。有有效持仓记录并形成合规草案时，风控和反方独立审查。快捷评估默认不设监控。加 `--follow` 后按第 5 和第 20 个交易日复评。自定义条件请用 [ATW 结构化议题](atw-cli.md)。

# ATW 定时值守

盘中、收盘、简报和看板读取同一个 ATW 账本。只有已建立监控条件的决议才会触发检查。普通研究和未成案的评估不会自动添加监控。

| 美东时间 | 系统行为 |
|---|---|
| 工作日 08:45 | 今日简报展示正在跟踪的条件和前一次盘后检查。 |
| 常规交易时段 10:30 至 15:30，每小时 | 越过价格线时提醒。当前价格仍越线至少 2% 时，当日每条决议最多安排一次紧急核查。只提供研究意见，收盘仍独立判断。 |
| 工作日 16:45 | 更新日线，补查尚未检查的收盘，记录命中并按需复评和评分。多个条件同日命中同一决议只建一个任务。 |

```sh
just schedule status          # 查看定时任务
just atw intraday             # 只预览。休市时跳过
just atw after-close          # 只预览盘后命中与到期评分
just atw dashboard --open     # 研究、评估和复盘
just dashboard                # 定时任务与当前监控
```

新安装用 `just schedule install` 在当前项目目录启用。只在一个目录安装。定时任务默认遇到复评会调用 Pi，可能计费。`ATW_WATCH=ledger` 只记录命中、提醒与待办，`COMMITTEE_WATCH=off` 暂停定时值守。手动命令需加 `--apply` 才保存，加 `--apply --resume` 才调用模型。盘中报价可能延迟。没有有效持仓时只交付研究意见。

要停止跟踪单个议题，先用 `just atw list` 找到编号，再用 `just atw close CASE_ID`。历史决议和评分保留。要看任务日志，打开 `logs/schedule/`。原来的 `journal/` 仅用于历史查阅与一次性导入。

# 模型与费用

| | 本地 Ollama | Codex（`openai`） | DeepSeek |
|---|---|---|---|
| 费用 | 免费 | 订阅内，有用量上限 | 按量扣费 |
| 质量 | 中等，大方向可靠，细节偶有偏差 | 最好 | 较好 |
| 速度 | 约 7 分钟，专家排队 | 约 2–5 分钟，并行 | 与 Codex 相近 |
| 隐私 | 数据不出 Mac | 问题和持仓发给 OpenAI | 发给 DeepSeek |
| 适合 | 手动使用、在意隐私 | 自主运行、重要决策 | 偶尔手动使用 |

项目会拒绝 `anthropic/*` 模型：它们在 pi 里按 API 计费。每份 PDF 都写明了用的是哪个模型。

# 数据从哪来

| 数据 | 来源 |
|---|---|
| 股票和 ETF 行情、财报、期权、做空、内部人 | Yahoo Finance（可能延迟） |
| 利率、通胀、信用、数据发布日历 | FRED；FOMC 日期来自美联储官网 |
| 每日卖空量 | FINRA |
| 恐惧贪婪指数 | CNN（股票）、alternative.me（加密） |
| 加密货币 K 线和资金费率 | Binance、OKX |
| 新闻 | Google News、Yahoo RSS（只有标题和摘要） |
| 期权的历史位置（可选） | Massive：隐含波动率历史、看跌 / 看涨成交量比历史 |

**市场数据库**：日线存在 `data/`，每个代码一个文件，保留 10 年，只存已收盘的 K 线。专家用到时先读本地，缺的当场补齐。

**Massive 是可选的。** 默认全部使用 Yahoo 和公开数据；只有情绪 / 资金流分析师的两项"历史位置"会用到 Massive。第一次配置 Flat Files 后，运行一次 `just options-volume` 下载一年的历史（约 1 GB，十几分钟），之后每天只补新的一天。

# 命令速查

直接输入 `just`，会按分组列出全部命令。会用到大模型的命令，第一个参数都可以选模型；加 `-p "问题"` 表示一次性提问。

| 分组 | 命令 | 作用 |
|---|---|---|
| 投委会 | `just atw pi` | 打开投委会对话，同 `just pi-pm` |
| | `just atw review NVDA` | 不进界面跑一次投委会 |
| 自主运行 | `just schedule install` / `status` / `uninstall` / `run` | 管理定时任务 |
| | `just atw intraday` / `just atw after-close` | 盘中和盘后预览 |
| | `just brief` | 生成今日简报 |
| | `just dashboard`、`just menubar install` | 看板、菜单栏图标 |
| 专家 | `just pi-ta` / `pi-fa` / `pi-na` / `pi-mc` / `pi-se` / `pi-rm` / `pi-red` / `pi-bt` | 单独找某位专家 |
| 数据 | `just data` / `just data all` / `just data NVDA` | 更新日线 |
| | `just options-volume` | 期权成交量历史（可选） |
| 维护 | `just doctor` | 检查环境 |
| | `just test` | 测试和类型检查 |
| | `just pdf` | 把 Markdown 做成专业 PDF |

# 文件和目录

| 位置 | 内容 | 谁维护 |
|---|---|---|
| `.env` | API key 和可选设置 | 你（从 `.env.example` 复制） |
| `ticker.json` | 自选股 | 系统（用 `/atw:ticker` 管理） |
| `portfolio.json` | 账户规模和持仓，格式见 `portfolio.example.json`；没有时仅交付研究判断 | 你（可选） |
| `data/` | 日线和期权历史 | 系统 |
| `reports/` | 决议 PDF 和每日简报；盘中紧急复查的报告在 `reports/intraday/` | 系统 |
| `.atw-review/` | ATW 账本、研究资料与复评记录 | 系统 |
| `journal/` | 只读历史记录 | 系统 |
| `committee-logs/`、`logs/` | 专家运行记录和定时任务日志，可定期清理 | 系统 |

以上除了 `.env.example` 和 `portfolio.example.json`，都不进 git。

**换一台机器**：clone 之后，`cp .env.example .env` 填好 key，运行 `just doctor`；日线会自动下载，期权成交量历史要再跑一次 `just options-volume`。

# 常见问题

**决议里说"未启用"，是出错了吗？**
不是。那一项用的是可选的 Massive 数据，你没有配置，其他分析不受影响。

**通知来了，但我已经按计划买了，怎么办？**
用 `just atw close CASE_ID` 结束对应议题。想让投委会考虑你的实际持仓，就在 `portfolio.json` 里记上。

**为什么某个条件明明已经满足，却没有触发？**
条件是跨越才触发：决议时已经成立的，要先回到另一侧，再跨过来才算。今日简报里会标出"现在已成立"。

**怎么知道系统今天有没有正常运行？**
看菜单栏图标的颜色：绿色或橙色都是正常运行，红色会写明哪里出了问题。也可以 `just dashboard` 打开看板。

**想暂停几天？**
在 `.env` 里加一行 `COMMITTEE_WATCH=off`，恢复时删掉这一行。

**Codex 额度用完了会怎样？**
评估失败时会保留失败原因和任务编号，可在看板核对状态。急用时可以手动 `just atw review ollama 代码`。

**结论可以直接照着交易吗？**
不可以。投委会是研究和决策辅助，不是投资建议；交易风险很高，可能亏损。
