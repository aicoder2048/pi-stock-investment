---
name: finance-report-pdf
description: 生成金融级专业中文 PDF（投资分析、投委会决议、尽调、税务备忘录等正式财务文书）。券商研报风格：藏青压题带、开放式表格、数字右对齐、页眉密级、页脚免责与页码。支持 Markdown 一条命令出 PDF（scripts/md2pdf.py）和 Python 程序化排版（finreport.py）。用户要"做成 PDF / 出报告 / 打印版"时使用。
---

> 本技能从 Claude Code 的 finance-report-pdf 技能移植。`<本技能目录>` 指这个 SKILL.md 所在的目录（在本项目里是 `skills/finance-report-pdf`）。需要 uv 和 macOS 自带字体（宋体、冬青黑体）。
> 投委会的决议会由 `extensions/report.ts` 自动生成 PDF 到 `reports/`，不需要手动调用本技能；本技能用于其他需要 PDF 的场合。


# 金融级中文 PDF 报告

ReportLab 程序化排版。视觉语言对标券商研报 / Big-4 税务备忘录：**克制、开放式表格、数字说话**。

## 快速开始（uv 零安装）

Markdown 文件直接出 PDF（最常用）：

```bash
uv run --with reportlab python <本技能目录>/scripts/md2pdf.py IN.md OUT.pdf --title "标题" --meta "编制 2026-12-09" --pagesize letter
```

写 Python 精排时：

```bash
uv run --with reportlab python build.py
```

```python
import sys, os
sys.path.insert(0, "<本技能目录>")   # 即本 SKILL.md 所在目录
from finreport import Report, md_to_pdf, NAVY, GOLD, RED, GREEN

r = Report("/path/out.pdf",
           title="居民申报口径 · 应税事件总表",
           subtitle="离岸信托与个人两轨道：事件 · 税基 · 税额 · 滞纳金",
           meta="编制 2026-08-22 ｜ 内部分析稿",
           classification="内部资料 · 不构成税务或法律意见",   # 页眉右上密级
           footer="离岸信托税务分析 ｜ 2026-08-22",            # 页脚左侧（右侧自动页码）
           header_title="居民申报口径 · 应税事件总表",          # 页眉左侧
           pagesize="a4")                                       # 或 "letter"（美国打印；正文仍 180mm，只加宽边距）

# 路线 A：整篇受限 Markdown 直接渲染（标题/表格/引用/列表自动映射）
md_to_pdf(r, open("doc.md").read(),
          table_widths={3: [10, 30, 18, 30, 40, 12, 40]},   # 按表序号覆盖自动列宽（合计=180）
          table_aligns={3: list("LLCRRCR")})                # 覆盖自动对齐
# 路线 B：程序化精排
r.section("一、核心结论")
r.para("……", lead=True)
r.table(["事件", "税基", "税率", "应税额"], [["…", "$4,961,121", "20%", "$992,224"]])
r.note_box("注：S-1 为券商逐笔确切数……")
r.callout("窗口截止 2026/10/22，打包不得分期。", tone="warn")
r.build()
```

## 视觉规范（默认即成品）

| 元素 | 规范 |
|---|---|
| 标题块 | 2.6pt 藏青压题带 + 左对齐 16.5pt 标题 + 灰色副题/元信息 + 细线 |
| 表格 | **开放式**：无竖线；藏青表头带（白字、无衬线）；0.3pt 行分隔；0.8pt 藏青底线；隔行浅底 |
| 数字列 | 自动检测（≥60% 单元格为数值/货币/百分比）→ **右对齐**；短枚举列居中 |
| 小计/合计行 | 首两列含"小计/合计/总计"→ 自动加粗 + 上分隔线 + 脱离斑马纹 |
| 元信息表 | 空表头的两列 Markdown 表 → 无框栅格（键粗灰 / 值正文） |
| 引用块 | 浅底 + 左侧 2pt 藏青线（表下注释、方法学说明） |
| 页眉 | 左文档名 / 右密级，0.5pt 细线 |
| 页脚 | 左免责文字 / 右 "- N -" 页码，细线 |
| 字体 | 正文宋体（Songti.ttc #4）、粗体宋体（#1）、标题 Hiragino Sans GB、拉丁/数字 Helvetica |

克制原则：一份文档 callout ≤3 处；结构靠表格与留白，不靠颜色堆叠。

## 必须遵守的技术要点（血泪换来）

1. **绝不用 CID 字体 `STSong-Light`**——拉丁度量缺陷，数字挤成一团。模块已用 TTFont 加载宋体 TTC。
2. **拉丁片段自动包 Helvetica**（`latin()`，所有组件已内置）——中文字体渲染数字/英文字距偏挤。
3. **所有样式 `wordWrap='CJK'`**——否则中英混排在错误位置断行。已默认。
4. **列宽合计 = 180mm**（A4 左右各 15mm；`pagesize="letter"` 时左右各约 18mm，正文宽度不变）。覆盖 `widths_mm` 时务必校验。
9. **标题不会落在页底**：`build()` 自动把标题与其后第一个内容块绑在一起（KeepTogether），不用手动 `page_break()`。
5. **U+2212（−）替换为 ASCII `-`**——Helvetica base14 无此字形。喂内容前先做。
6. **emoji 与缺字形符号先行替换**：⚠️→！ ✅/✓→√ ❌/⛔→× ⭐→★ ◻→□ ⇒→→ ≫→＞＞ ·→—。
   宋体安全：① ② ③ □ ■ ● ★ ▲ → ｜ — – ≥ ≤ ≈ × √ 全角标点。
7. **生成后必须用 Read 工具读回 PDF 抽查**：方框（缺字形）、挤字、串列、右缘溢出，文本层检查抓不到。
8. **单元格是数据位，不是段落位**：任何单元格 ≤ 约 45 显示单位（CJK 记 2）；更长的说明移到表下 `note_box`（注① 注②…编号引用）。一格散文会把整行拉高、其余列悬浮在大片空白里。引擎有两道止损——散文主导列自动获得大部分列宽、正文行顶对齐（VALIGN TOP）——但止损不是授权，作者侧先把段落移出去。

## 受限 Markdown 渲染器的映射

`# ` → section（藏青）；`## ` → subsection；`### `/独行粗体 → 三级标题；表格 → `table()`（空表头 → `kv()` 元信息栅格）；`> ` 引用 → `note_box()`；`- ` 列表 → 缩进段；`---` → 细线。链接只保留文字；单行内 `**粗体**` 与 `` `代码` ``（转 Helvetica 藏青）。**跨行粗体不处理**（源码级歧义，宁可保留星号也不吞标题）。

## 常见问题

- **表格串列/太挤**：用 `table_widths={表序号: [...]}` 覆盖；序号按文档内出现顺序从 0 计（含元信息表）。
- **非 macOS 字体**：内置 Noto 回退链；或 `FINREPORT_FONT=/path/font.ttc` 指定。
- **数字列没右对齐**：用 `table_aligns` 显式指定 `list("LLCRRCR")`。
