set positional-arguments
# API keys (e.g. FRED_API_KEY) come from .env; never commit or print it
set dotenv-load

ollama_model := "qwen4-35b-a3b-obliterated-1m:latest"

# Model for the PM and every expert (they inherit it). Default: the local Ollama model.
# Pick another with a short name as the first argument:
#   just pi-pm deepseek            → deepseek/deepseek-flash（按量付费）
#   just pi-pm openai              → openai-codex/gpt-6.2-sol（Codex 订阅）
#   just pi-pm ollama              → 本地模型（默认，可省略）
# Any other model: PI_MODEL=provider/id just pi-pm
# Ollama: experts run one at a time. Cloud models: up to 4 at once (COMMITTEE_CONCURRENCY overrides).
export PI_MODEL := env("PI_MODEL", "ollama/" + ollama_model)

# Run pi; an optional first argument ollama | deepseek | openai picks the model, the rest goes to pi
pi-run *args:
    #!/usr/bin/env bash
    set -euo pipefail
    case "${1:-}" in
      ollama|local) PI_MODEL="ollama/{{ollama_model}}"; shift ;;
      deepseek)     PI_MODEL="deepseek/deepseek-flash"; shift ;;
      openai|codex) PI_MODEL="openai-codex/gpt-6.2-sol"; shift ;;
    esac
    case "$PI_MODEL" in *anthropic/*) echo "⛔ 不使用 anthropic/* 模型（在 pi 里按 Anthropic API 计费）：$PI_MODEL" >&2; exit 1;; esac
    case "$PI_MODEL" in ollama/*) curl -sf http://localhost:11434/api/version >/dev/null || { echo "Ollama 没在运行：先 'ollama serve' 或打开 Ollama.app" >&2; exit 1; };; esac
    export PI_MODEL
    # --no-context-files: keep any AGENTS.md / CLAUDE.md out of the committee processes
    exec pi --model "$PI_MODEL" --no-context-files "$@"

# Technical analyst: $PI_MODEL + ta_* tools + analyst system prompt (add -p "..." for one-shot)
technical-analysis *args:
    @just pi-run "$@" -e extensions/ta.ts --append-system-prompt prompt-engineering/technical-analyst.md

alias pi-ta := technical-analysis

# Fundamental analyst: $PI_MODEL + fa_* tools (Yahoo Finance) + analyst system prompt
fundamental-analysis *args:
    @just pi-run "$@" -e extensions/fa.ts --append-system-prompt prompt-engineering/fundamental-analyst.md

alias pi-fa := fundamental-analysis

# Risk manager: $PI_MODEL + rm_* tools (holdings from the brief or portfolio.json) + risk prompt
risk-management *args:
    @just pi-run "$@" -e extensions/rm.ts --append-system-prompt prompt-engineering/risk-manager.md

alias pi-rm := risk-management

# News & catalyst analyst: $PI_MODEL + nw_* tools (moves + dated headlines, latest news, earnings calendar)
news-analysis *args:
    @just pi-run "$@" -e extensions/news.ts --append-system-prompt prompt-engineering/news-analyst.md

alias pi-na := news-analysis

# Macro strategist: $PI_MODEL + mc_* tools (FRED rates / inflation / credit, FOMC + data release calendar, sector rotation)
macro-strategy *args:
    @just pi-run "$@" -e extensions/macro.ts --append-system-prompt prompt-engineering/macro-strategist.md

alias pi-mc := macro-strategy

# Sentiment & positioning analyst: $PI_MODEL + sf_* tools (short interest, FINRA short volume, insiders, options, Fear & Greed, OKX funding)
sentiment-analysis *args:
    @just pi-run "$@" -e extensions/sentiment.ts --append-system-prompt prompt-engineering/sentiment-analyst.md

alias pi-se := sentiment-analysis

# Run the committee without the UI: just review NVDA · just review NVDA AAPL · just review ollama NVDA
# · just review NVDA -q "问题" · --context "背景". PDF in reports/, decision printed, spoken and notified.
# Defaults to the Codex subscription (openai) unless PI_MODEL or a model alias is given.
review *args:
    @bun scripts/review.ts "$@"

# After-close check of the decision journal: closes vs. the review conditions; convenes the committee
# (just review) only for what triggered. --dry-run lists what would trigger and changes nothing.
# COMMITTEE_WATCH=off disables it; WATCH_MAX_REVIEWS (default 3) caps committee runs a day.
watch *args:
    @bun scripts/watch.ts "$@"

# Pre-open brief (no model): open journal items and how far price is from each line, macro events
# in the next 3 days → reports/briefs/<date>.md + a silent notification
brief:
    @bun scripts/brief.ts

# Unattended schedule (macOS launchd, weekdays, US Eastern): 16:45 after-close job (data → option
# volume → watch), 08:30 brief. just schedule install | status | uninstall | run
schedule cmd="status":
    @bun scripts/schedule.ts {{cmd}}

# Optional (Massive Flat Files keys in .env): one year of daily call / put option volume for every
# US underlying → data/options-volume/ (~1 GB to download once, ~13 MB kept). Later runs add new days.
options-volume days="380":
    @bun extensions/options-volume.ts {{days}}

# Red-team reviewer: no tools at all; reviews the drafted plan against the experts' reports the committee attaches
red-team *args:
    @just pi-run "$@" --no-builtin-tools --no-mcp --no-skills --append-system-prompt prompt-engineering/red-team.md

alias pi-red := red-team

# Strategy validator: $PI_MODEL + bt_backtest (fixed-rule backtests) + validator prompt
strategy-validation *args:
    @just pi-run "$@" -e extensions/bt.ts --append-system-prompt prompt-engineering/strategy-validator.md

alias pi-bt := strategy-validation

# Portfolio manager = investment-committee chair: its only tool is convene_committee (+ ticker bar, voice, PDF reports, decision journal, /guide)
portfolio-manager *args:
    @just pi-run "$@" -e extensions/committee.ts -e extensions/ticker.ts -e extensions/voice.ts -e extensions/report.ts -e extensions/journal.ts -e extensions/guide.ts -e extensions/market-data.ts --tools convene_committee --no-mcp --no-skills --append-system-prompt prompt-engineering/portfolio-manager.md

alias pi-pm := portfolio-manager

# Market database (data/, 10 years of daily bars): just data = tracked symbols · just data all = every CSV · just data NVDA AAPL
data *symbols:
    @bun extensions/market-data.ts "$@"

# Check the environment: what is installed, logged in and reachable, with the fix for anything missing
doctor:
    @bash scripts/doctor.sh

# Pi with the finance-report-pdf skill: just pdf openai -p "/skill:finance-report-pdf 把 notes.md 做成 PDF"
pdf *args:
    @just pi-run "$@" --skill skills/finance-report-pdf

# Run the tests + type check (TA_LIVE=1 just test also hits Yahoo / Binance / Google News)
test:
    bun test
    bunx tsc --noEmit
