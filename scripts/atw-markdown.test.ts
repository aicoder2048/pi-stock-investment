import { expect, test } from "bun:test";
import { renderOpinion } from "./atw-markdown";

test("expert sections render Chinese conclusions and evidence as headings and lists", () => {
  const html = renderOpinion(
    "## 结论\n\n**结论：** 同比 **+20.4%**，仍待核对。\n\n### 下一步\n\n- **核对财报**\n- 查附注\n\n1. 核实现金流",
  );
  expect(html).toContain("<h3>结论</h3>");
  expect(html).toContain("<strong>结论：</strong> 同比 <strong>+20.4%</strong>，");
  expect(html).toContain("<h4>下一步</h4>");
  expect(html).toContain("<ul><li><strong>核对财报</strong></li><li>查附注</li></ul>");
  expect(html).toContain("<ol><li>核实现金流</li></ol>");
});

test("evidence table has a scroll container and column headers", () => {
  const html = renderOpinion("| 日期 | 证据 |\n|---|---|\n| 12 月 | **待核对** |");
  expect(html).toContain('class="scroll"');
  expect(html).toContain("<table><thead><tr><th>日期</th><th>证据</th></tr></thead>");
  expect(html).toContain("<tbody><tr><td>12 月</td><td><strong>待核对</strong></td></tr></tbody></table>");
});

test("expert-authored HTML, entities, links, images and code are inert", () => {
  const raw = [
    "<script>alert(1)</script>",
    "## <svg/onload=alert(1)>",
    "&#60;img src=x onerror=alert(1)&#62;",
    "![预览](https://example.com/beacon) [来源](javascript:alert) <https://example.com/>",
    "`</code><script>`",
    "```html\n</pre><iframe>\n```",
    "|风险|\n|---|\n|</table><img src=x>|",
  ].join("\n\n");
  const html = renderOpinion(raw);
  expect(html).not.toMatch(/<(?:script|img|svg|iframe|a\b)|javascript:|beacon/i);
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain("预览 来源");
  expect(html).toContain("&lt;/pre&gt;&lt;iframe&gt;");
});

test("a bold percentage next to Chinese text is readable", () => {
  expect(renderOpinion("从 **62.0%**降至 **56.4%**。")).toContain("<strong>62.0%</strong>");
});
