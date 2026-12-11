#!/usr/bin/env bash
# Read-only prerequisite check for the investment-committee project.
# Prints one line per item: ✅ ok / ⚠️ optional / ❌ needed, with the fix command.
# Never installs, starts, or changes anything.
set -u
# Project root = nearest directory at or above this script that has a justfile.
dir=$(cd "$(dirname "$0")" && pwd)
while [ "$dir" != "/" ] && [ ! -f "$dir/justfile" ]; do dir=$(dirname "$dir"); done
[ -f "$dir/justfile" ] || { echo "❌ 找不到项目根目录（没有 justfile）"; exit 1; }
cd "$dir" || exit 1
ROOT=$(pwd)
MODEL=$(sed -n 's/^ollama_model := "\(.*\)"/\1/p' justfile)
BASE=$(sed -n 's/^FROM //p' Modelfile 2>/dev/null)
need=0
ok()   { echo "✅ $1"; }
warn() { echo "⚠️  $1"; }
bad()  { echo "❌ $1"; need=1; }

echo "项目：$ROOT"
PI_DEFAULT=$(sed -n 's/.*"defaultProvider": *"\([^"]*\)".*/\1/p' "$HOME/.pi/agent/settings.json" 2>/dev/null)/$(sed -n 's/.*"defaultModel": *"\([^"]*\)".*/\1/p' "$HOME/.pi/agent/settings.json" 2>/dev/null)
USING=${PI_MODEL:-$PI_DEFAULT}
echo "默认模型：pi 的默认模型 ${PI_DEFAULT}（本地 Ollama：ollama/${MODEL:-?}，底座 ${BASE:-?}）"
echo "本次使用：${USING}（换模型：just pi-pm openai / deepseek / ollama）"
echo

command -v pi   >/dev/null && ok "pi $(pi --version 2>/dev/null)" || bad "没有 pi → npm i -g @earendil-works/pi-coding-agent"
command -v just >/dev/null && ok "just $(just --version | awk '{print $2}')" || bad "没有 just → brew install just"
command -v bun  >/dev/null && ok "bun $(bun --version)" || bad "没有 bun（跑测试用）→ curl -fsSL https://bun.sh/install | bash"
[ -d node_modules ] && ok "node_modules 已安装" || bad "依赖没装 → bun install"

PI_PKG=$(grep -o '"/[^"]*/pi-coding-agent"' tsconfig.json | head -1 | tr -d '"')
[ -n "$PI_PKG" ] && [ -d "$PI_PKG" ] && ok "tsconfig 指向的 pi 包存在" \
  || warn "tsconfig.json 里 pi 包路径不存在（只影响类型检查）→ 改成 \$(npm root -g)/@earendil-works/pi-coding-agent"

case "$USING" in *anthropic/*) bad "PI_MODEL=${USING} 是 anthropic 模型：项目会拒绝（在 pi 里按 Anthropic API 计费）→ 换成 ollama/、openai-codex/ 或 deepseek/";; esac

if ! command -v ollama >/dev/null; then
  case "$USING" in ollama/*) bad "没有 Ollama → https://ollama.com 下载安装";; *) warn "没有 Ollama（当前用云端模型，不影响）";; esac
elif ! curl -sf --max-time 3 http://localhost:11434/api/version >/dev/null; then
  case "$USING" in ollama/*) bad "Ollama 没在运行 → 打开 Ollama.app，或 ollama serve";; *) warn "Ollama 没在运行（当前用云端模型，不影响）";; esac
else
  ok "Ollama $(curl -s http://localhost:11434/api/version | sed 's/.*"version":"\([^"]*\)".*/\1/') 正在运行"
  if [ "$(uname)" = Darwin ]; then
    gb=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1073741824 ))
    case "$USING" in ollama/"$MODEL") [ "$gb" -lt 64 ] && warn "本机内存 ${gb} GB：默认本地模型约 37 GB，建议 64 GB 以上 → 改用 just pi-pm openai（Codex 订阅）或 PI_MODEL=ollama/更小的模型";; esac
  fi
  models=$(ollama list 2>/dev/null | awk 'NR>1{print $1}')
  if echo "$models" | grep -qx "$MODEL"; then ok "模型 $MODEL 已就绪"
  elif echo "$models" | grep -qx "$BASE"; then bad "缺 1M 上下文版本 → ollama create $MODEL -f Modelfile"
  else bad "缺模型 → ollama pull $BASE && ollama create $MODEL -f Modelfile"
  fi
fi

[ -f portfolio.json ] && ok "portfolio.json 存在（风险经理会读取持仓）" \
  || warn "没有 portfolio.json（可选）→ cp portfolio.example.json portfolio.json 后改成自己的持仓"
[ -f ticker.json ] && ok "ticker.json 存在（行情条自选）" || warn "没有 ticker.json（可选，/ticker add 代码 会自动创建）"

curl -sf --max-time 5 -A "Mozilla/5.0" "https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=1d&interval=1d" >/dev/null \
  && ok "Yahoo Finance 可访问（股票、ETF、VIX、行情条）" || warn "Yahoo Finance 访问不了：股票数据和行情条会失败"
curl -sf --max-time 5 "https://data-api.binance.vision/api/v3/ping" >/dev/null \
  && ok "Binance 可访问（加密货币 K 线）" || warn "Binance 访问不了：加密货币分析会失败"
curl -sf --max-time 5 -A "Mozilla/5.0" "https://news.google.com/rss/search?q=stock&hl=en-US&gl=US&ceid=US:en" >/dev/null \
  && ok "Google News 可访问（新闻分析师：异动日的新闻标题）" || warn "Google News 访问不了：新闻分析师查不到异动当天的新闻"

echo
echo "云端模型（可选，PI_MODEL=provider/model 时使用，专家最多 4 位同时运行）："
for m in openai-codex/gpt-6.2-astra deepseek/deepseek-flash; do
  st=$(pi auth check --model "$m" --no-refresh 2>/dev/null | tail -1)
  case "$st" in ready) ok "${m} 已登录";; *) warn "${m} 未就绪（${st:-unknown}）→ pi auth login ${m%%/*}";; esac
done
case "$USING" in
  ollama/*|*anthropic/*) ;;
  *) [ "$(pi auth check --model "$USING" --no-refresh 2>/dev/null | tail -1)" = ready ] && ok "本次使用的 ${USING} 已登录" || bad "本次使用的 ${USING} 未登录 → pi auth login ${USING%%/*}";;
esac

command -v uv >/dev/null && ok "uv 已安装（生成 PDF 报告）" || warn "没有 uv（PDF 报告用，可选）→ curl -LsSf https://astral.sh/uv/install.sh | sh"
command -v edge-tts >/dev/null && ok "edge-tts 已安装（投委会决议语音播报）" || warn "没有 edge-tts（语音播报用，可选）→ uv tool install edge-tts"
if [ -n "${POLYGON_API_KEY:-}" ]; then
  code=$(curl -s -o /dev/null -w "%{http_code}" -m 10 -H "Authorization: Bearer ${POLYGON_API_KEY}" "https://api.polygon.io/v3/snapshot/options/SPY?limit=1")
  [ "$code" = 200 ] && ok "Massive 期权数据可用（隐含波动率历史）" || warn "POLYGON_API_KEY 用不了期权快照（HTTP ${code}）：隐含波动率历史会显示没拿到，其他照常"
else
  echo "ℹ️  没有配置 Massive（可选）：隐含波动率历史显示\"未启用\"，其他分析不受影响"
fi
if launchctl print "gui/$(id -u)/com.ollamapi.committee.after-close" >/dev/null 2>&1; then ok "定时任务已安装（just schedule status 查看）"
else echo "ℹ️  定时任务没有安装（可选）：just schedule install"; fi
if [ -n "${MASSIVE_S3_ACCESS_KEY:-}" ] && [ -n "${MASSIVE_S3_SECRET_KEY:-}" ]; then
  n=$(ls "${ROOT:-.}/data/options-volume" 2>/dev/null | grep -c '\.csv$' || true)
  if [ "${n:-0}" -ge 60 ]; then ok "期权成交量历史：本地 ${n} 天（看跌看涨比历史）"
  else echo "ℹ️  期权成交量历史只有 ${n:-0} 天：运行一次 just options-volume 下载一年（可选）"; fi
else
  echo "ℹ️  没有配置 Massive Flat Files（可选）：看跌看涨比历史显示\"未启用\"，其他分析不受影响"
fi
if [ -n "${FRED_API_KEY:-}" ]; then
  code=$(curl -s -o /dev/null -w "%{http_code}" -m 10 "https://api.stlouisfed.org/fred/series?series_id=DGS10&file_type=json&api_key=${FRED_API_KEY}")
  [ "$code" = 200 ] && ok "FRED_API_KEY 有效（宏观数据）" || warn "FRED_API_KEY 无效或 FRED 暂时连不上（HTTP ${code}）"
else
  warn "没有 FRED_API_KEY（宏观数据用，可选）→ 在 .env 里加 FRED_API_KEY=…"
fi

if command -v python3 >/dev/null 2>&1 && [ -f "${ROOT}/scripts/futu_client.py" ]; then
  futu_json=$(python3 "${ROOT}/scripts/futu_client.py" --probe --force --json 2>/dev/null || true)
  if [ -n "$futu_json" ]; then
    futu_summary=$(FUTU_PROBE_JSON="$futu_json" python3 - <<'PY' 2>/dev/null || true
import json, os
d = json.loads(os.environ.get("FUTU_PROBE_JSON", "{}"))
enabled = d.get("enabled", "auto")
host = d.get("host", "127.0.0.1")
port = d.get("port", 11111)
if enabled == "off":
    print("INFO|Futu OpenD 已禁用（FUTU_ENABLED=off），使用默认外部数据源")
elif d.get("connected"):
    hk = d.get("hk_quote_right", "NONE")
    us = d.get("us_quote_right", "NONE")
    cn = d.get("cn_quote_right", "NONE")
    cr = "ON" if d.get("crypto_enabled") else "OFF"
    kl = int(d.get("history_kl_quota_remaining", 0))
    kmin = int(d.get("kline_quota_min", 20))
    sub = int(d.get("sub_quota_remaining", 0))
    print(f"OK|Futu OpenD ({host}:{port}) 已连接 · 权限 HK={hk} US={us} CN={cn} Crypto={cr} · 7天历史K线配额 {kl}（阈值 {kmin}）· 订阅配额 {sub}")
    if kl < kmin:
        print(f"WARN|Futu 7天历史K线剩余配额 ({kl}) 低于安全阈值 ({kmin})：非持仓标的将自动降级到外部数据源")
else:
    inst = d.get("futu_installed", False)
    hint = "（未安装 futu-api 可选依赖）" if not inst else "（本地 OpenD 未运行）"
    print(f"INFO|Futu OpenD ({host}:{port}) 未连接{hint}：可选功能，系统自动回退至 Yahoo / Binance")
PY
)
    while IFS='|' read -r lvl msg; do
      case "$lvl" in
        OK)   ok "$msg" ;;
        WARN) warn "$msg" ;;
        INFO) echo "ℹ️  $msg" ;;
      esac
    done <<< "$futu_summary"
  fi
fi

echo
[ $need = 0 ] && echo "结论：可以运行" || echo "结论：先处理上面的 ❌"
