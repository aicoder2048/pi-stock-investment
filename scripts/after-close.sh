#!/bin/bash
# after-close.sh — the daily after-close job (launchd runs it; `just schedule run` runs it by hand).
#   1. update daily bars for every CSV in data/  (just data all)
#   2. add the new day of option volume, if Massive Flat Files keys are set
#   3. check the decision journal (just watch): convene the committee only for what triggered
#   then the recap: what today's macro events said and how the market closed (reports/briefs/<date>-close.html)
# A failed step is logged and the next one still runs. Output: logs/schedule/<date>-after-close.log
set -u
dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$dir" || exit 1
set -a; [ -f .env ] && . ./.env; set +a
if [ "${COMMITTEE_WATCH:-}" = "off" ]; then echo "$(date '+%F %T') 已关闭（COMMITTEE_WATCH=off）"; exit 0; fi
echo "━━ 收盘后任务 $(date '+%Y-%m-%d %H:%M %Z')"
fail=0
echo "── 1/3 更新日线"; just data all || fail=1
if [ -n "${MASSIVE_S3_ACCESS_KEY:-}" ] && [ -n "${MASSIVE_S3_SECRET_KEY:-}" ]; then
  echo "── 2/3 期权成交量（新的一天）"; just options-volume || fail=1
else
  echo "── 2/3 期权成交量：没有配置 Massive Flat Files，跳过"
fi
echo "── 3/3 检查决议台账"; just watch || fail=1
bun scripts/calendar.ts >/dev/null 2>&1 || true    # macro events and earnings dates
echo "── 收盘复盘"; bun scripts/brief.ts --close >/dev/null || echo "收盘复盘没有写成"
bun scripts/dashboard.ts >/dev/null 2>&1 || true   # refresh reports/dashboard.html
if [ "$fail" = 1 ] && [ "${COMMITTEE_NOTIFY:-}" != "off" ]; then
  osascript -e 'display notification "有一步没有完成，详情见 logs/schedule/" with title "投委会收盘后任务"' >/dev/null 2>&1
fi
echo "━━ 结束 $(date '+%H:%M')$([ "$fail" = 1 ] && echo "，有步骤失败")"
exit "$fail"
