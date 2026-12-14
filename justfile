set positional-arguments
# API keys (e.g. FRED_API_KEY) come from .env; never commit or print it
set dotenv-load

# Tiny Software Factory: just tsf <recipe>
mod? tsf '.tsf'

ollama_model := "qwen4-35b-a3b-obliterated-1m:latest"
deepseek_model := "deepseek/deepseek-flash"
openai_model := "openai-codex/gpt-6.2-sol"

# Model for the PM and every expert (they inherit it). Default: pi's own default model
# (defaultProvider/defaultModel in ~/.pi/agent/settings.json, i.e. what pi is logged into).
# Pick another with a short name as the first argument:
#   just pi-pm deepseek            → deepseek/deepseek-flash（按量付费）
#   just pi-pm openai              → openai-codex/gpt-6.2-sol（Codex 订阅）
#   just pi-pm ollama              → 本地模型
# Any other model: PI_MODEL=provider/id just pi-pm
# Ollama: experts run one at a time. Cloud models: up to 4 at once (COMMITTEE_CONCURRENCY overrides).
export PI_MODEL := env("PI_MODEL", "")

# `just` alone: this menu, by group
[private]
default:
    @just --list --unsorted

# ============================================================================
# 1. 投委会
# ============================================================================

[group('1 投委会')]
[doc('打开 ATW 投委会，同 just atw pi。可选模型 just pi-pm [ollama|openai|deepseek]')]
portfolio-manager *args:
    #!/usr/bin/env bash
    set -euo pipefail
    model=
    case "${1:-}" in ollama|local|deepseek|openai|codex) model=$1; shift ;; esac
    exec just pi-run ${model:+"$model"} -e extensions/atw-pi.ts -e extensions/ticker.ts -e extensions/voice.ts -e extensions/guide.ts -e extensions/market-data.ts --tools convene_committee,atw_context,atw_brief --no-mcp --skill skills/trader-mode --append-system-prompt skills/trader-mode/SKILL.md "$@"

alias pi-pm := portfolio-manager

[group('1 投委会')]
[doc('等同 just atw auto。对话研究请用 just atw pi。')]
trader-mode *args:
    @bun scripts/atw.ts auto "$@"

[group('1 投委会')]
[doc('ATW 议题、盘后复评、评分和研究方法，运行 just atw 查看命令')]
atw *args:
    @bun scripts/atw.ts "$@"


# ============================================================================
# 2. 自主运行（Agentic）
# ============================================================================

# macOS launchd, weekdays, US Eastern: 16:45 after-close job (data → option volume → watch), 08:45 brief
[group('2 自主运行')]
[doc('定时任务：just schedule install | status | uninstall | run（默认 status）')]
schedule cmd="status":
    @bun scripts/schedule.ts {{cmd}}

[group('2 自主运行')]
[doc('盘后监控，默认预览。保存与复评请使用 just atw after-close --apply --resume')]
watch *args:
    @bun scripts/atw.ts after-close "$@"

[group('2 自主运行')]
[doc('旧台账成绩单。查看 ATW 决策归因请用 just atw attribution')]
scorecard:
    @bun scripts/scorecard.ts

[group('2 自主运行')]
[doc('打开自主运行看板（浏览器）：状态、下次运行、等待复查、最近触发')]
dashboard:
    @bun scripts/calendar.ts --if-stale 6 || echo "（日历这次没有更新，用上次的）"
    @bun scripts/dashboard.ts --open

# SwiftBar menu-bar icon (brew install --cask swiftbar first)
[group('2 自主运行')]
[doc('菜单栏图标：just menubar install | uninstall（需要 SwiftBar）')]
menubar cmd="install":
    @bun scripts/menubar.ts {{cmd}}

[group('2 自主运行')]
[doc('盘中监控，默认预览。保存与复评请使用 just atw intraday --apply --resume')]
intraday *args:
    @bun scripts/atw.ts intraday "$@"

[group('2 自主运行')]
[doc('生成今日简报（不用大模型），存到 reports/briefs/')]
brief:
    @bun scripts/brief.ts

# ============================================================================
# 3. 专家（单独使用，不经过 PM）
# ============================================================================

# Technical analyst: $PI_MODEL + ta_* tools + analyst system prompt
[group('3 专家')]
[doc('技术分析师：just pi-ta [模型] -p "BTC 日线怎么看？"')]
technical-analysis *args:
    @just pi-run "$@" -e extensions/ta.ts --append-system-prompt skills/technical-analysis/SKILL.md

alias pi-ta := technical-analysis

# Fundamental analyst: $PI_MODEL + fa_* tools (Yahoo Finance)
[group('3 专家')]
[doc('基本面分析师：just pi-fa -p "NVDA 估值贵不贵？"')]
fundamental-analysis *args:
    @just pi-run "$@" -e extensions/fa.ts --append-system-prompt skills/fundamental-analysis/SKILL.md

alias pi-fa := fundamental-analysis

# News & catalyst analyst: $PI_MODEL + nw_* tools (moves + dated headlines, latest news, earnings, lock-ups)
[group('3 专家')]
[doc('新闻分析师：just pi-na -p "NVDA 最近为什么大跌？"')]
news-analysis *args:
    @just pi-run "$@" -e extensions/news.ts --append-system-prompt skills/news-analysis/SKILL.md

alias pi-na := news-analysis

# Macro strategist: $PI_MODEL + mc_* tools (FRED, FOMC + release calendar, sector rotation)
[group('3 专家')]
[doc('宏观策略师：just pi-mc -p "现在大环境顺风还是逆风？"')]
macro-strategy *args:
    @just pi-run "$@" -e extensions/macro.ts --append-system-prompt skills/macro-strategy/SKILL.md

alias pi-mc := macro-strategy

# Sentiment & positioning analyst: $PI_MODEL + sf_* tools (short interest, insiders, options, Fear & Greed, funding)
[group('3 专家')]
[doc('情绪 / 资金流分析师：just pi-se -p "NVDA 交易拥挤吗？"')]
sentiment-analysis *args:
    @just pi-run "$@" -e extensions/sentiment.ts --append-system-prompt skills/sentiment-analysis/SKILL.md

alias pi-se := sentiment-analysis

# Risk manager: $PI_MODEL + rm_* tools (holdings from the brief or portfolio.json)
[group('3 专家')]
[doc('风险经理：just pi-rm -p "账户 10 万，拟买 82 股 NVDA，止损 117.67，能批吗？"')]
risk-management *args:
    @just pi-run "$@" -e extensions/rm.ts --append-system-prompt skills/risk-management/SKILL.md

alias pi-rm := risk-management

# Red-team reviewer: no tools at all; reviews the drafted plan against the experts' reports the committee attaches
[group('3 专家')]
[doc('反方审查员（没有数据工具，通常由投委会召集）')]
red-team *args:
    @just pi-run "$@" --no-builtin-tools --no-mcp --no-skills --append-system-prompt skills/red-team/SKILL.md

alias pi-red := red-team

# Strategy validator: $PI_MODEL + bt_backtest (fixed-rule backtests)
[group('3 专家')]
[doc('策略验证师：just pi-bt -p "回测 NVDA 日线半神 MACD 背离做多"')]
strategy-validation *args:
    @just pi-run "$@" -e extensions/bt.ts --append-system-prompt skills/strategy-validation/SKILL.md

alias pi-bt := strategy-validation
alias bt := backtest

[group('3 专家')]
[doc('离线规则回测：just --no-dotenv backtest ema_cross fixtures/ema-cross.json --fast 5 --slow 10')]
backtest *args:
    @bun --no-env-file scripts/backtest.ts "$@"

# ============================================================================
# 4. 数据
# ============================================================================

# Market database (data/, 10 years of daily bars)
[group('4 数据')]
[doc('更新日线：just data（跟踪中的代码）| just data all（全部）| just data NVDA AAPL')]
data *symbols:
    @bun extensions/market-data.ts "$@"

# Optional (Massive Flat Files keys): daily call / put option volume for every US underlying → data/options-volume/
# First run downloads ~1 GB (a year); later runs add only the new days.
[group('4 数据')]
[doc('期权成交量历史（可选，Massive）：首次下载一年约 1 GB，之后只补新的一天')]
options-volume days="380":
    @bun extensions/options-volume.ts {{days}}

# ============================================================================
# 5. 维护和工具
# ============================================================================

# Check the environment: what is installed, logged in and reachable, with the fix for anything missing
[group('5 维护')]
[doc('检查环境：缺什么、怎么装')]
doctor:
    @bash scripts/doctor.sh

[group('5 维护')]
[doc('ATW 离线演示：首次生成模拟决议，再次运行复用结果')]
atw-demo:
    @bun --no-env-file scripts/atw-demo.ts

# Run the tests + type check (TA_LIVE=1 just test also hits Yahoo / Binance / Google News)
[group('5 维护')]
[doc('运行测试和类型检查（TA_LIVE=1 加上在线测试）')]
test:
    {{ if os() == "macos" { "TMPDIR=/tmp " } else { "" } }}bun test
    bunx tsc --noEmit

# Pi with the finance-report-pdf skill
[group('5 维护')]
[doc('把 Markdown 做成专业 PDF：just pdf openai -p "/skill:finance-report-pdf 把 notes.md 做成 PDF"')]
pdf *args:
    @just pi-run "$@" --skill skills/finance-report-pdf

# Run pi; an optional first argument ollama | deepseek | openai picks the model (default: pi's own), the rest goes to pi
[group('5 维护')]
[doc('直接运行 pi（其他命令都通过它），第一个参数可选模型')]
pi-run *args:
    #!/usr/bin/env bash
    set -euo pipefail
    case "${1:-}" in
      ollama|local) PI_MODEL="ollama/{{ollama_model}}"; shift ;;
      deepseek)     PI_MODEL="{{deepseek_model}}"; shift ;;
      openai|codex) PI_MODEL="{{openai_model}}"; shift ;;
    esac
    route_legacy_committee_to_atw() {
      local legacy=0
      local -a rest=()
      while (( $# )); do
        case "$1" in
          --) break ;;
          -e|--extension)
            if [[ ${2:-} -ef extensions/committee.ts ]]; then legacy=1; shift 2; continue; fi ;;
          --skill)
            if [[ ${2:-} -ef skills/trader-mode || ${2:-} -ef skills/trader-mode/SKILL.md ]]; then shift 2; continue; fi ;;
          -t|--tools)
            if [[ ${2:-} == convene_committee ]]; then shift 2; continue; fi ;;
        esac
        rest+=("$1")
        shift
      done
      if (( legacy )); then exec just portfolio-manager ${rest[@]+"${rest[@]}"} "$@"; fi
    }
    route_legacy_committee_to_atw "$@"
    case "$PI_MODEL" in *anthropic/*) echo "⛔ 不使用 anthropic/* 模型（在 pi 里按 Anthropic API 计费）：$PI_MODEL" >&2; exit 1;; esac
    case "$PI_MODEL" in ollama/*) curl -sf http://localhost:11434/api/version >/dev/null || { echo "Ollama 没在运行：先 'ollama serve' 或打开 Ollama.app" >&2; exit 1; };; esac
    # No model given: pi uses its own default. Refuse it too when that default is anthropic.
    if [ -z "$PI_MODEL" ] && grep -q '"defaultProvider": *"anthropic"' "$HOME/.pi/agent/settings.json" 2>/dev/null; then
      echo "⛔ pi 的默认模型是 anthropic/*（按 Anthropic API 计费）：用 just pi-pm openai 或改 ~/.pi/agent/settings.json" >&2; exit 1
    fi
    export PI_MODEL
    # --no-context-files: keep any AGENTS.md / CLAUDE.md out of the committee processes
    if [ -n "$PI_MODEL" ]; then exec pi --model "$PI_MODEL" --no-context-files "$@"; fi
    exec pi --no-context-files "$@"
