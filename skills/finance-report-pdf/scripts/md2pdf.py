#!/usr/bin/env python3
"""md2pdf.py — Markdown → 金融级中文 PDF（finreport 引擎）。

用法（uv 自动装 reportlab，第一次会下载，之后走缓存）：
  uv run --with reportlab python skills/finance-report-pdf/scripts/md2pdf.py IN.md OUT.pdf \
      --title "标题" [--subtitle ...] [--meta ...] [--classification ...] [--footer ...] [--pagesize letter|a4]

- 文档里没有一级标题（# ）时，把 ## / ### 各提升一级（PM 的答复用 ## 作章节）。
- 先替换 PDF 字体里没有的字符（emoji、U+2212 等），再渲染。
"""
import argparse, os, re, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from finreport import Report, md_to_pdf  # noqa: E402

# 宋体 / Helvetica 缺字形的符号 → 安全替代（见 SKILL.md 技术要点 5、6）
REPLACE = {
    "−": "-", "⚠️": "！", "⚠": "！", "✅": "√", "✓": "√", "✔": "√", "❌": "×", "⛔": "×", "✗": "×",
    "⭐": "★", "◻": "□", "⇒": "→", "≫": "＞＞", "⏱️": "", "⏱": "", "️": "", "🔴": "●", "🟢": "●", "🟡": "●",
}
EMOJI = re.compile("[\U0001F300-\U0001FAFF\U00002600-\U000026FF\U00002700-\U000027BF]")


FENCE = re.compile(r"^```[ \t]*复查条件[ \t]*\n(.*?)^```[ \t]*$", re.S | re.M)


def conditions_table(m: re.Match) -> str:
    """The engine has no code blocks: the review-conditions fence becomes a section with a table."""
    rows = []
    for line in m.group(1).splitlines():
        if not line.strip():
            continue
        cond, _, note = line.partition("#")
        rows.append(f"| {cond.strip().replace('|', '/')} | {note.strip().replace('|', '/') or '—'} |")
    if not rows:
        return ""
    return "## 复查条件\n\n| 条件 | 说明 |\n|---|---|\n" + "\n".join(rows) + "\n"


def clean(md: str) -> str:
    md = FENCE.sub(conditions_table, md)
    for k, v in REPLACE.items():
        md = md.replace(k, v)
    md = EMOJI.sub("", md)
    if not re.search(r"^# ", md, re.M):
        md = re.sub(r"^(#{2,3}) ", lambda m: m.group(1)[1:] + " ", md, flags=re.M)
    return md


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--title", required=True)
    ap.add_argument("--subtitle")
    ap.add_argument("--meta")
    ap.add_argument("--classification", default="内部资料 · 不构成投资建议")
    ap.add_argument("--footer")
    ap.add_argument("--logo", help="PNG shown left of the header title")
    ap.add_argument("--pagesize", default="letter", choices=["letter", "a4"])
    a = ap.parse_args()
    with open(a.input, encoding="utf-8") as f:
        md = clean(f.read())
    os.makedirs(os.path.dirname(os.path.abspath(a.output)), exist_ok=True)
    tmp = a.output + ".part"
    r = Report(tmp, title=clean(a.title), subtitle=a.subtitle and clean(a.subtitle), meta=a.meta and clean(a.meta),
               classification=a.classification, footer=a.footer and clean(a.footer), header_title=clean(a.title),
               pagesize=a.pagesize, logo=a.logo if a.logo and os.path.exists(a.logo) else None)
    md_to_pdf(r, md)
    r.build(verbose=False)
    os.replace(tmp, a.output)  # never leave a half-written PDF under the final name
    print(a.output)


if __name__ == "__main__":
    main()
