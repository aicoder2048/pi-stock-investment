export type Topic = "event" | "market" | "earnings" | "valuation" | "backtest" | "review";

const companies: [string, RegExp][] = [
  ["NVDA", /英伟达|輝達|\b(?:nvidia|nvda)\b/i],
  ["AAPL", /苹果|蘋果|\b(?:apple|aapl)\b/i],
  ["TSLA", /特斯拉|\b(?:tesla|tsla)\b/i],
  ["MSFT", /微软|\b(?:microsoft|msft)\b/i],
  ["AMZN", /亚马逊|\b(?:amazon|amzn)\b/i],
  ["META", /脸书|\b(?:facebook|meta)\b/i],
];

export function marketFocus(question: string) {
  const q = question.normalize("NFKC");
  const change = /异动|波动|涨跌|下跌|上涨|暴跌|大跌|暴涨|大涨|\b(?:moves?|crash)\b/i.test(q);
  const price = change || /股价|价格|走势|趋势|技术面|技术分析|支撑|阻力|\b(?:price|trend|technicals?|support|resistance)\b/i.test(q);
  const attribution = price && /归因|attribution/i.test(q) && !/决议|决策|复盘|持仓|持有|decision|position/i.test(q);
  const event = change || attribution || /新闻|为什么|为何|催化|\b(?:why|news|events?|ceo|resign\w*|scandal|catalyst)\b/i.test(q);
  const macro = /宏观|行业|板块|利率|通胀|大环境|大盘|\b(?:macro|rates?|inflation|cpi|fomc|sector|industry)\b/i.test(q);
  const sentiment =
    /资金|情绪|拥挤|空头|做空|逼空|期权|恐慌|短线|短期|新股|新上市|\b(?:sentiment|flows?|shorts?|options?|crowded|ipo)\b/i.test(q);
  return { price, attribution, event, macro, sentiment };
}

const topics: [Topic, RegExp][] = [
  ["event", /合并|并购|谈判|收购|终止协议|事件|管理层|公告|治理|丑闻|辞职|离任|复任|调查|监管|合规|国会|听证|作证|证词|访谈|笔录|\b(?:ceo|cfo|resign\w*|scandal|merger|negotiations?|acquisition|governance|events?|interviews?|transcripts?|hearings?|testimony|testif\w*)\b/i],
  ["market", /行情|\bmarket\b/i],
  ["earnings", /财报|季报|年报|业绩|披露|指引|营收|现金流|盈利质量|\b(?:earnings|revenue|cash flow|fcf|guidance|filings?)\b/i],
  ["valuation", /估值|市盈率|贵吗|便宜|高估|低估|隐含|合理价|\b(?:valuation|value|valued|undervalued|overvalued|p\/?e|eps)\b/i],
  ["backtest", /回测|策略|交易方案|突破|历史验证|统计优势|\b(?:back[ -]?test(?:ing)?|strategy|strategies|breakout|trade plan)\b/i],
  ["review", /复盘|归因|复查|复评|持有|持仓|投资逻辑|假设|决议|决策|\b(?:review|thesis|position|holdings?|decision|attribution)\b/i],
];

const research =
  /研究|分析|投资|值得|基本面|看好|看待|怎么看|能买吗|\b(?:invest(?:ing|ment)?|research|analy[sz]e|analysis|fundamentals?)\b/i;
const execution =
  /下单|执行交易|建仓|清仓|加仓|减仓|买入|卖出|(?:帮我|请|直接|立即|马上)[买卖]|[买卖]\s*\d+|\b(?:buy|sell|execute|orders?)\b/i;
const jargon =
  /^(?:A|I|AI|EPS|FCF|P|E|PE|TTM|GAAP|USD|CEO|CFO|YOY|QOQ|FY\d*|Q[1-4]|ETF|CPI|FOMC|VIX|IPO|ROE|DCF|RSI|EMA|ATR|MACD|SMA|SEC|ATW|BT|AND|VS|THE|IS|FOR|MY|OF|IN|TO|ON)$/;

export function parseIntent(question: string): { symbol: string; topics: Topic[] } {
  const text = question.normalize("NFKC").trim();
  if (execution.test(text)) throw new Error("此入口仅做研究。可改问「请研究 NVDA 是否值得投资」。");
  const symbols = new Set(companies.filter(([, re]) => re.test(text)).map(([ticker]) => ticker));
  for (const [token] of text.matchAll(/\$?\b[A-Za-z][A-Za-z0-9]{0,9}(?:\.[A-Za-z0-9]{1,6}|-[A-Za-z])?\b/g)) {
    if (token.startsWith("$")) symbols.add(token.slice(1).toUpperCase());
    else if (token === token.toUpperCase() && !jargon.test(token) && !companies.some(([, re]) => re.test(token))) symbols.add(token);
  }
  if (symbols.size !== 1) throw new Error("请指定一只股票，用大写代码，例如「分析 NVDA 财报」。多只股票请分别提问。");
  const [symbol] = symbols;
  const selected = topics.filter(([, re]) => re.test(text)).map(([topic]) => topic);
  const focus = marketFocus(text);
  if (selected.includes("review") && focus.attribution) selected.splice(selected.indexOf("review"), 1);
  if (!selected.length && Object.values(focus).some(Boolean)) selected.push("market");
  if (!selected.length) {
    if (!research.test(text) && text.toUpperCase() !== symbol && text.toUpperCase() !== "$" + symbol)
      throw new Error("请说明研究目的，例如「研究 NVDA 估值」或「复盘 NVDA 决议」。");
    return { symbol, topics: ["market", "earnings", "valuation"] };
  }
  return { symbol, topics: [...new Set<Topic>(["market", ...selected])] };
}
