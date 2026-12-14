import { basename } from "node:path";
import { describeRules, fmtR, timingSummary, type Backtest } from "../extensions/bt";
import type { Bar } from "../extensions/ta";

const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const price = (n: number) => String(+n.toPrecision(7));
const tone = (x: number) => x < 0 ? "loss" : "gain";

function distribution(b: Backtest) {
  if (!b.timing) return "";
  const totals = b.timing.controls.map(c => c.totalR);
  const actual = b.equity.totalR;
  const left = Math.min(actual, ...totals);
  const right = Math.max(actual, ...totals);
  if (left === right) return "<p>所有时点结果相同。</p>";
  const bins = Array<number>(32).fill(0);
  const scale = (v: number) => (v - left) / (right - left);
  for (const v of totals) bins[Math.min(31, Math.floor(scale(v) * 32))]++;
  const max = Math.max(...bins);
  const columns = bins.map((n,i) => {
    const h = 88 * n / max;
    return `<rect x="${i*25}" width="22" y="${96-h}" height="${h}" fill="#9dbabb"><title>${n} 组</title></rect>`;
  });
  const x = scale(actual)*800;
  return `<svg viewBox="-3 0 806 98" role="img" aria-label="移位对照分布，橙线为实际期末收益">${columns.join("")}<path d="M${x} 1V96" stroke="#c45622" stroke-width="4"/></svg>
  <div class="row"><span>${fmtR(left)}</span><strong style="color:#ab4418">橙线 · 实际期末 ${fmtR(actual)}</strong><span>${fmtR(right)}</span></div>`;
}

export function renderBacktest(b: Backtest, bars: Bar[], path: string, sha: string) {
  const e = b.equity;
  const data = bars.slice(b.start);
  const time = (i: number) => new Date(bars[i].t).toISOString().slice(0,16).replace("T", " ").replace(" 00:00", "");
  const first = time(b.start);
  const last = time(bars.length-1);
  const name = path === "fixtures/ema-cross.json" ? "合成样本" : basename(path);
  let peak = 0;
  const dd = e.curve.map(v => { peak = Math.max(peak, v); return v - peak; });
  const hi = e.curve.reduce((a,v) => Math.max(a,v), 0);
  const lo = e.curve.reduce((a,v) => Math.min(a,v), 0);
  const y = (v: number) => 160 - (v-lo)*144/(hi-lo || 1);
  const line = (series: number[], height: (v: number) => number) =>
    series.map((v,i) => (i*800/(series.length-1)).toFixed(2) + "," + height(v).toFixed(2)).join(" ");
  const cards = [
    ["期末净值变化", fmtR(e.totalR), "已平仓 " + fmtR(b.all.totalR)],
    ["收盘最大回撤", e.maxDrawdownR.toFixed(2)+"R", "平仓回撤 "+b.all.maxDrawdownR.toFixed(2)+"R"],
    ["相对移位中位数", b.timing ? fmtR(b.timing.differenceR) : "—", b.timing ? "高于 "+b.timing.betterCount+" / "+b.timing.controls.length+" 组" : "无可用对照"],
    ["已平仓笔数", String(b.all.n), "最近 30% 区间内 "+b.recent.n+" 笔"],
  ];
  const trades = b.sim.trades.map(t => `<tr><td>${time(t.signal)}</td><td>${time(t.entryIdx)}</td><td>${price(t.entry)}</td><td>${price(t.stop)}</td><td>${price(t.target)}</td><td>${time(t.exitIdx)}</td><td>${price(t.exit)}</td><td>${t.reason}</td><td class="${tone(t.r)}">${fmtR(t.r)}</td></tr>`);
  const open = b.sim.open;
  const warning = [
    b.timing && b.timing.differenceR <= 0 && "实际期末未超过移位中位数。",
    b.all.avgR > 0 && b.doubleCost.avgR <= 0 && "费用翻倍后平仓均值非正。",
    e.maxNotionalPct > 100 && "最高入场金额超过初始资金，请检查可用资金。",
  ].filter(Boolean).join(" ");
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(name)} · 规则回测</title><style>
*{box-sizing:border-box}body{margin:auto;max-width:1080px;padding:40px 26px 64px;background:#f5f6f2;color:#142e34;font:15px/1.65 system-ui,sans-serif;font-variant-numeric:tabular-nums}
header{border-top:4px solid #153b40;padding-top:15px}h1,h2,p{margin:0 0 10px}h1{font-size:clamp(26px,4vw,42px);line-height:1.25;overflow-wrap:anywhere}h2{font-size:19px}
.row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}.row,small,footer{font-size:13px;color:#506365}
section,article{background:white;border:1px solid #d9e1de;border-radius:12px;padding:23px;margin-top:16px}
label,summary{font-weight:650}summary{cursor:pointer}.tag{background:#f9e8ce;color:#773809;padding:4px 12px;border-radius:5px;font-size:15px}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}article{padding:16px}article b{display:block;font-size:27px}svg{display:block;width:100%;margin:12px 0 2px}#chart{cursor:crosshair;touch-action:pan-y}
.gain{color:#006c5c}.loss{color:#ab4418}table{width:100%;border-collapse:collapse;font-size:14px;white-space:nowrap}td,th{text-align:right;padding:8px;border-bottom:1px solid #e0e6e2}td:first-child,th:first-child{text-align:left}th{color:#4f6569}tr:hover{background:#f2f7f7}.scroll{overflow:auto}footer{margin-top:18px;overflow-wrap:anywhere}ul{padding-left:20px}
@media(max-width:720px){body{padding:20px 12px}.grid{grid-template-columns:1fr 1fr}section,article{padding:14px}article b{font-size:23px}}
</style>
<header><div class="row"><strong>圆桌派　/　规则回测</strong><span>${first} 至 ${last} · UTC</span></div>
<h1>${escape(name)}　${b.rules.strategy} · ${b.rules.side===1?"做多":"做空"}</h1>
<p><strong class="tag">${b.verdict.verdict}</strong>　${b.verdict.reason}</p>
${warning ? '<strong class="loss">'+warning+'</strong>':""}</header>
<div class="grid">${cards.map(([label,value,sub])=>`<article><small>${label}</small><b>${value}</b><small>${sub}</small></article>`).join("")}</div>
<section><div class="row"><h2>逐根净值与回撤</h2><output id="point">在图上移动或轻触查看收盘估值</output></div>
<svg id="chart" viewBox="0 0 800 238" role="img" aria-label="累计净值曲线与收盘回撤">
<line x2="800" y1="${y(0)}" y2="${y(0)}" stroke="#92a5a3" stroke-dasharray="5 4"/>
<polyline points="${line(e.curve,y)}" stroke="#017568" stroke-width="2" fill="none"/>
<polygon points="0,174 ${line(dd,v=>174-60*v/(e.maxDrawdownR||1))} 800,174" fill="#f1c6af"/>
<line id="cursor" y2="238" stroke="#25474c" visibility="hidden"/></svg>
<div class="row"><span>${first}</span><span class="gain">累计 R · ${fmtR(lo)} 至 ${fmtR(hi)}</span><span class="loss">回撤 · 0 至 −${e.maxDrawdownR.toFixed(2)}R</span><span>${last}</span></div>
<p>按收盘价扣除预计出场费，实际出场当根使用成交结果。不含盘中浮亏峰值。持仓 ${e.heldBars} / ${data.length} 根，最高入场名义金额占初始资金 ${e.maxNotionalPct.toFixed(1)}%。</p></section>
<section><h2>换个进场时间，结果如何？</h2><p>${timingSummary(b)}</p>${distribution(b)}
<small>循环平移原始信号，再用相同的规则和费用逐笔模拟。持仓时间和笔数可能变化。对照共享数据，排名不能证明择时能力。</small></section>
<section><h2>费用与参数敏感性</h2><p>每边费用 ${b.rules.costPct}%，平仓平均每笔 ${fmtR(b.all.avgR)}。费用翻倍后为 ${fmtR(b.doubleCost.avgR)}。九组中 ${b.gridPositive} 组满 30 笔且均值为正。</p>
<div class="scroll"><table><tr><th>止损 ATR / 止盈 R</th>${b.grid.slice(0,3).map(g=>'<th>'+g.targetR.toFixed(3)+'</th>').join("")}</tr>
${[0,3,6].map(i=>'<tr><td>'+b.grid[i].stopAtr.toFixed(3)+'</td>'+b.grid.slice(i,i+3).map(g=>'<td>'+fmtR(g.avgR)+' · '+g.n+' 笔</td>').join("")+'</tr>').join("")}</table></div></section>
<section><details open><summary>执行规则与假设</summary><ul>${describeRules(b.rules).split("\n").map(s=>"<li>"+escape(s.slice(2))+"</li>").join("")}</ul>
<p>未模拟滑点、分红、借券及资金限制。仅评价单一规则，不能验证整份投委会决议。</p></details></section>
<section><h2>逐笔核对</h2><p>跳过 ${b.sim.skipped} 个越过止损的信号。${b.sim.pending?"末根信号等待开盘。":""}
${open ? `未平仓 · ${time(open.entryIdx)} 入场 ${price(open.entry)}，止损 ${price(open.stop)}，目标 ${price(open.target)}，期末 ${fmtR(e.openR)}。`:"期末空仓。"}</p>
<div class="scroll"><table><tr>${["信号","入场","价格","止损","目标","出场","价格","原因","净 R"].map(s=>"<th>"+s+"</th>").join("")}</tr>${trades.join("")}</table></div></section>
<footer>数据文件　${escape(path)}　·　预热 ${b.start} 根　·　测试 ${data.length} 根<br>SHA-256　${sha}</footer>
<script>
const times=${JSON.stringify(data.map(d=>d.t))},curve=${JSON.stringify(e.curve)},drawdown=${JSON.stringify(dd)};
const chart=document.getElementById("chart"),cursor=document.getElementById("cursor");
chart.onpointermove=chart.onpointerdown=ev=>{
  const box=chart.getBoundingClientRect(), x=Math.min(1,Math.max(0,(ev.clientX-box.left)/box.width)), i=Math.round(x*(times.length-1));
  cursor.setAttribute("x1",800*x);cursor.setAttribute("x2",800*x);cursor.setAttribute("visibility","visible");
  document.getElementById("point").textContent=new Date(times[i]).toISOString().slice(0,16).replace("T"," ")+" UTC　累计 "+curve[i].toFixed(2)+"R　回撤 "+(-drawdown[i]).toFixed(2)+"R";
};
</script></html>`;
}
