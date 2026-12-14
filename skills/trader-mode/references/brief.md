# 向 ATW 交付研究简报

`just atw context` 返回的 contextId 锁定本地资料，symbol 必须一致。steps 从 1 开始编号，保留缺失项。接着依次编号 sources，再编号 tasks。daily 按交易日提供未复权收盘收益率小数，stock 减 spy 后乘 100 得到相差的百分点。有可靠开盘价时，split.gap 为相对前收的跳空，split.intraday 为开盘至收盘的收益。两段收益需复合计算。daily 共用行情步骤编号。快照只供本机使用，不要把它复制进交付文件。

以下示例假设只收到两项步骤，第 1 项是行情，第 2 项是缺失记录。第 3 项是从原文获取的补充材料，第 4 项是主 AI 的分析。简报和网址均为虚构。完整约束见 `just atw brief --schema`。

```json
{
  "contextId": "替换为本次编号",
  "symbol": "XYZ",
  "sources": [
    {"topic":"event","published":"2026-03-17","occurred":"2026-03-16","title":"委员会公布访谈记录","url":"https://example.org/transcript","detail":"原文确认访谈日期，未说明监管决定。","impact":"访谈次日才公布记录，无法据此解释前一天的价格。"}
  ],
  "tasks": [
    {"expert":"news","via":"host","round":1,"purpose":"核查访谈与公开日期","finding":"没有证据显示记录在访谈当日已公开。","refs":[1,3]}
  ],
  "gaps":["缺少首次公开的具体时刻。"],
  "conflicts":[],
  "stop":"已检查原始记录，未找到带时刻的版本。",
  "synthesis":{
    "answer":{"text":"可确认访谈发生，价格影响未定。","refs":[3]},
    "reason":{"text":"访谈与公开相隔一天。","refs":[3]},
    "challenge":{"text":"仍可能有更早的报道。","refs":[3,4]},
    "next":{"text":"若发现更早的公开消息，重新对齐行情。","refs":[1,3]},
    "trace":{
      "driver":{"text":"未能分离市场波动和事件影响。","refs":[1,3,4]},
      "hypotheses":[
        {"name":"事件影响","support":"存在访谈","against":"时点未明","test":"核对首次披露时刻","refs":[3]},
        {"name":"市场影响","support":"有同期基准","against":"缺少行业对照","test":"比较同业当日表现","refs":[1]}
      ],
      "weights":[{"ref":4,"use":"保留","why":"原文支持日期，不能证明因果。"}]
    }
  }
}
```

- 每个来源使用实际阅读的 HTTPS 原文，topic 选 event、earnings、valuation 或 market。published 是这份材料的公开日，occurred 仅填已发生且可确认的事件日。预定日期写到 detail。impact 说明该材料改变了什么、还有何局限。AI 报告、未经核实的传闻不能列作原始资料。
- tasks 按轮次排，从 1 开始，同轮可有多项。expert 取技能表中的链接名。via 选 host、agent 或 pi，据实区分主 AI、独立子代理和 Pi。refs 只能指向 steps 和 sources。补查另起一轮。无法交付的任务写入 gaps。stop 交代为何结束。
- answer 和 reason 都须引用切题的资料。trace.driver.refs 包含行情、已有披露、补充事件和每份新闻意见。weights 覆盖每份意见一次，use 选采纳、保留或不采纳。hypotheses 给出两到五种不同解释。若有 pastChecks，按序加入 trace.rechecks，每项包含 text 和 refs。
- 没有任何可用资料、有效分析或核心主张缺依据时将 synthesis 置为 null，写明 gaps 或 conflicts。系统保留取数阶段的原始缺口和冲突。冲突未解时不展示综合结论。以校验返回的 status 和 answer 为准。
