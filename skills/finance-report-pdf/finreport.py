# -*- coding: utf-8 -*-
"""
finreport.py — 金融级中文 PDF 报告引擎（ReportLab）

视觉语言：券商研报 / Big-4 税务备忘录
  · 藏青压题带 + 左对齐标题块 + 元信息栅格
  · 开放式表格（无竖线）：藏青表头带（白字）、0.3pt 行分隔、0.8pt 藏青底线、隔行浅底
  · 数字列自动右对齐；小计/合计行自动加粗 + 上分隔线、脱离斑马纹
  · 页眉：左文档名 / 右密级，细线；页脚：左免责文字 / 右页码
  · 中文宋体正文 + 无衬线标题（Hiragino Sans GB）+ 拉丁/数字 Helvetica

内置一个受限 Markdown 渲染器 md_to_pdf()：标题/表格/引用/列表/段落 → 对应组件。
"""
import os, re
from reportlab.lib.pagesizes import A4, LETTER
from reportlab.lib.units import mm
from reportlab.lib import colors
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.enums import TA_LEFT, TA_CENTER, TA_RIGHT, TA_JUSTIFY
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (BaseDocTemplate, PageTemplate, Frame, Paragraph,
                                Spacer, Table, TableStyle, PageBreak, HRFlowable,
                                KeepTogether)

# ── 设计令牌 ────────────────────────────────────────────────────────────────
INK   = colors.HexColor("#1B1F24")
GRAY  = colors.HexColor("#5A6472")
NAVY  = colors.HexColor("#12315A")
STEEL = colors.HexColor("#3D5A80")
GOLD  = colors.HexColor("#8A6D1E")
RED   = colors.HexColor("#8C1F1F")
GREEN = colors.HexColor("#2F5D3A")
GRID  = colors.HexColor("#C9CFD8")
ZEBRA = colors.HexColor("#F3F5F8")
HAIR  = colors.HexColor("#9AA5B1")
BOXBG = colors.HexColor("#F6F7F9")

CONTENT_W = 180  # mm；A4 左右各 15mm，Letter 左右各约 18mm

# ── 字体 ────────────────────────────────────────────────────────────────────
def _register_fonts():
    """CJK 正文=宋体，CJK 粗体=宋体粗，标题无衬线=Hiragino Sans GB。
    绝不用 CID STSong-Light（拉丁度量缺陷，数字挤压）。"""
    reg = pdfmetrics.registerFont
    env = os.environ.get("FINREPORT_FONT")
    done = {"body": False, "sans": False}
    trials_body = ([(env, 0), (env, 4)] if env else []) + [
        ("/System/Library/Fonts/Supplemental/Songti.ttc", 4),        # Songti SC Regular
        ("/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc", 2),
        ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 2),
    ]
    trials_bold = [
        ("/System/Library/Fonts/Supplemental/Songti.ttc", 1),        # Songti SC Bold
        ("/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc", 2),
        ("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc", 2),
    ]
    trials_sans = [
        ("/System/Library/Fonts/Hiragino Sans GB.ttc", 0),           # W3
        ("/System/Library/Fonts/PingFang.ttc", 2),
    ]
    trials_sansb = [
        ("/System/Library/Fonts/Hiragino Sans GB.ttc", 1),           # W6
        ("/System/Library/Fonts/Supplemental/Songti.ttc", 1),
    ]
    def attempt(name, trials):
        for path, idx in trials:
            if not path or not os.path.exists(path):
                continue
            try:
                reg(TTFont(name, path, subfontIndex=idx))
                return True
            except Exception:
                continue
        return False
    if not attempt("FinCJK", trials_body):
        raise RuntimeError("finreport: 未找到可用中文字体（可设 FINREPORT_FONT 指定 .ttc/.ttf）")
    if not attempt("FinCJKb", trials_bold):
        pdfmetrics.registerFont(TTFont("FinCJKb", trials_body[0][0], subfontIndex=trials_body[0][1]))
    if not attempt("FinSans", trials_sans):
        _alias("FinSans", "FinCJK")
    if not attempt("FinSansB", trials_sansb):
        _alias("FinSansB", "FinCJKb")
    pdfmetrics.registerFontFamily("FinCJK", normal="FinCJK", bold="FinCJKb",
                                  italic="FinCJK", boldItalic="FinCJKb")
    pdfmetrics.registerFontFamily("FinSans", normal="FinSans", bold="FinSansB",
                                  italic="FinSans", boldItalic="FinSansB")

def _alias(new, old):
    f = pdfmetrics.getFont(old)
    pdfmetrics.registerFont(TTFont(new, f.face.filename,
                                   subfontIndex=getattr(f.face, "subfontIndex", 0)))

_register_fonts()

# ── 拉丁片段包 Helvetica（中文字体的数字/英文字距偏挤）─────────────────────────
_TAG = re.compile(r"(<[^>]+>)")
_LAT = re.compile(r"[A-Za-z0-9\$~\(\)\+\-–%\.,/:;@#&'\"=_\*\? ]+")

def latin(text):
    out = []
    for tok in _TAG.split(text):
        if tok.startswith("<"):
            out.append(tok)
            continue
        def wrap(m):
            s = m.group(0)
            return f'<font face="Helvetica">{s}</font>' if re.search(r"[A-Za-z0-9]", s) else s
        out.append(_LAT.sub(wrap, tok))
    return "".join(out)

# ── 段落样式（全部 wordWrap='CJK'，否则中英混排断行错误）───────────────────────
def _ps(name, **kw):
    kw.setdefault("wordWrap", "CJK")
    return ParagraphStyle(name, **kw)

S_TITLE = _ps("T",  fontName="FinSansB", fontSize=16.5, leading=22, textColor=INK)
S_SUBTL = _ps("St", fontName="FinSans",  fontSize=9.6,  leading=14, textColor=GRAY)
S_META  = _ps("Mt", fontName="FinCJK",   fontSize=8.2,  leading=12, textColor=GRAY)
S_H     = _ps("H",  fontName="FinSansB", fontSize=12,   leading=17, textColor=NAVY,
              spaceBefore=13, spaceAfter=5)
S_H2    = _ps("H2", fontName="FinSansB", fontSize=10.2, leading=15, textColor=STEEL,
              spaceBefore=9, spaceAfter=3.5)
S_H3    = _ps("H3", fontName="FinCJKb",  fontSize=9.7,  leading=14.5, textColor=INK,
              spaceBefore=7, spaceAfter=2.5)
S_BODY  = _ps("B",  fontName="FinCJK",   fontSize=9.6,  leading=15.4, textColor=INK,
              alignment=TA_JUSTIFY, spaceAfter=4.5)
S_IND   = _ps("I",  fontName="FinCJK",   fontSize=9.4,  leading=15,  textColor=INK,
              leftIndent=13, alignment=TA_JUSTIFY, spaceAfter=3.5)
S_LEAD  = _ps("Ld", fontName="FinCJK",   fontSize=10.2, leading=16.5, textColor=INK,
              alignment=TA_JUSTIFY, spaceAfter=5)
S_NOTE  = _ps("N",  fontName="FinCJK",   fontSize=8.2,  leading=13,  textColor=GRAY)
S_CELL  = _ps("C",  fontName="FinCJK",   fontSize=8.5,  leading=12.3, textColor=INK)
S_CELLR = _ps("Cr", fontName="FinCJK",   fontSize=8.5,  leading=12.3, textColor=INK,
              alignment=TA_RIGHT)
S_CELLC = _ps("Cc", fontName="FinCJK",   fontSize=8.5,  leading=12.3, textColor=INK,
              alignment=TA_CENTER)
S_CELLH = _ps("Ch", fontName="FinSansB", fontSize=8.5,  leading=12,  textColor=colors.white,
              alignment=TA_CENTER)
S_KVK   = _ps("Kk", fontName="FinCJKb",  fontSize=8.5,  leading=12.6, textColor=GRAY)
S_KVV   = _ps("Kv", fontName="FinCJK",   fontSize=8.5,  leading=12.6, textColor=INK)
S_BOX   = _ps("Bx", fontName="FinCJK",   fontSize=8.8,  leading=13.8, textColor=INK)

# ── Report ──────────────────────────────────────────────────────────────────
class Report:
    """r = Report(path, title, ...); r.section(...); r.table(...); r.build()"""

    def __init__(self, path, title, subtitle=None, meta=None,
                 classification="内部资料", footer=None, header_title=None,
                 pagesize="a4", logo=None):
        """pagesize: "a4"（默认）或 "letter"（US Letter，用于美国打印）。
        两种纸张正文宽度都固定 180mm，Letter 只是左右边距加宽，所以表格列宽不用改。"""
        ps = str(pagesize).lower()
        if ps not in ("a4", "letter"):
            raise ValueError(f"pagesize 只支持 'a4' 或 'letter'，收到 {pagesize!r}")
        self.pagesize = LETTER if ps == "letter" else A4
        self.path = path
        self.title = title
        self.classification = classification
        self.footer = footer or (meta or "")
        self.header_title = header_title or title
        self.logo = logo  # optional PNG drawn left of the header title
        self.S = []
        self.S.append(HRFlowable(width="100%", thickness=2.6, color=NAVY,
                                 spaceBefore=0, spaceAfter=7))
        self.S.append(Paragraph(latin(title), S_TITLE))
        if subtitle:
            self.S.append(Spacer(1, 2))
            self.S.append(Paragraph(latin(subtitle), S_SUBTL))
        if meta:
            self.S.append(Spacer(1, 3))
            self.S.append(Paragraph(latin(meta), S_META))
        self.S.append(Spacer(1, 4))
        self.S.append(HRFlowable(width="100%", thickness=0.5, color=HAIR, spaceAfter=8))

    # 结构组件 ---------------------------------------------------------------
    def section(self, text, color=NAVY):
        st = S_H if color == NAVY else ParagraphStyle("Hx", parent=S_H, textColor=color)
        self.S.append(Paragraph(latin(text), st)); return self

    def subsection(self, text):
        self.S.append(Paragraph(latin(text), S_H2)); return self

    def h3(self, text):
        self.S.append(Paragraph(latin(text), S_H3)); return self

    def para(self, text, indent=False, lead=False):
        st = S_LEAD if lead else (S_IND if indent else S_BODY)
        self.S.append(Paragraph(latin(text), st)); return self

    def note(self, text):
        self.S.append(Paragraph(latin(text), S_NOTE)); self.S.append(Spacer(1, 3)); return self

    def bullets(self, items, marker="—"):
        for it in items:
            self.S.append(Paragraph(latin(f"{marker}　{it}"), S_IND))
        return self

    def kv(self, pairs, key_mm=30):
        """元信息栅格：细线分隔的两列。"""
        rows = [[Paragraph(latin(k), S_KVK), Paragraph(latin(v), S_KVV)] for k, v in pairs]
        t = Table(rows, colWidths=[key_mm * mm, (CONTENT_W - key_mm) * mm])
        t.setStyle(TableStyle([
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ("TOPPADDING", (0, 0), (-1, -1), 2.6),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 2.6),
            ("LEFTPADDING", (0, 0), (-1, -1), 0),
            ("RIGHTPADDING", (0, 0), (-1, -1), 4),
            ("LINEBELOW", (0, 0), (-1, -2), 0.3, colors.HexColor("#E3E7EC")),
        ]))
        self.S.append(t); self.S.append(Spacer(1, 6)); return self

    def note_box(self, text, accent=NAVY):
        """表下注释块 / 引用块：浅底 + 左侧 2pt 强调线。text 可为 str 或 list。"""
        items = [text] if isinstance(text, str) else list(text)
        cells = [[Paragraph(latin(x), S_BOX)] for x in items]
        t = Table(cells, colWidths=[CONTENT_W * mm])
        t.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, -1), BOXBG),
            ("LINEBEFORE", (0, 0), (0, -1), 2, accent),
            ("LEFTPADDING", (0, 0), (-1, -1), 9),
            ("RIGHTPADDING", (0, 0), (-1, -1), 8),
            ("TOPPADDING", (0, 0), (-1, 0), 6),
            ("TOPPADDING", (0, 1), (-1, -1), 2),
            ("BOTTOMPADDING", (0, -1), (-1, -1), 6),
            ("BOTTOMPADDING", (0, 0), (-1, -2), 2),
        ]))
        self.S.append(Spacer(1, 2)); self.S.append(t); self.S.append(Spacer(1, 6)); return self

    def callout(self, text, tone="info"):
        col = {"info": NAVY, "warn": GOLD, "alert": RED, "ok": GREEN}[tone]
        items = [text] if isinstance(text, str) else list(text)
        cells = [[Paragraph(latin(x), S_BOX)] for x in items]
        t = Table(cells, colWidths=[CONTENT_W * mm])
        t.setStyle(TableStyle([
            ("BOX", (0, 0), (-1, -1), 0.8, col),
            ("BACKGROUND", (0, 0), (-1, -1), colors.white),
            ("LEFTPADDING", (0, 0), (-1, -1), 9), ("RIGHTPADDING", (0, 0), (-1, -1), 9),
            ("TOPPADDING", (0, 0), (-1, 0), 6), ("BOTTOMPADDING", (0, -1), (-1, -1), 6),
        ]))
        self.S.append(Spacer(1, 3)); self.S.append(t); self.S.append(Spacer(1, 6)); return self

    # 表格 -------------------------------------------------------------------
    TOTAL_PAT = re.compile(r"(小计|合计|总计)")

    def table(self, header, rows, widths_mm=None, aligns=None, zebra=True, accent=NAVY):
        """开放式金融表格。aligns: 'L'/'R'/'C' per column（None=自动检测数字列右对齐）。"""
        ncol = len(header)
        rows = [list(r) + [""] * (ncol - len(r)) for r in rows]
        if aligns is None:
            aligns = _detect_aligns(header, rows)
        if widths_mm is None:
            widths_mm = _auto_widths(header, rows, aligns)
        total_rows = [i for i, r in enumerate(rows)
                      if any(self.TOTAL_PAT.search(re.sub(r"<[^>]+>", "", c)) for c in r[:2])]
        def cell(txt, ci, bold=False):
            st = {"L": S_CELL, "R": S_CELLR, "C": S_CELLC}[aligns[ci]]
            if bold and "<b>" not in txt:
                txt = f"<b>{txt}</b>"
            return Paragraph(latin(txt), st)
        data = [[Paragraph(latin(h), S_CELLH) for h in header]]
        for i, r in enumerate(rows):
            data.append([cell(c, ci, bold=(i in total_rows)) for ci, c in enumerate(r)])
        t = Table(data, colWidths=[w * mm for w in widths_mm], repeatRows=1)
        cmds = [
            ("BACKGROUND", (0, 0), (-1, 0), accent),
            ("VALIGN", (0, 0), (-1, 0), "MIDDLE"),
            ("VALIGN", (0, 1), (-1, -1), "TOP"),   # 多行单元格顶对齐——避免其余列悬浮在大片空白中
            ("TOPPADDING", (0, 0), (-1, 0), 4.6), ("BOTTOMPADDING", (0, 0), (-1, 0), 4.6),
            ("TOPPADDING", (0, 1), (-1, -1), 3.4), ("BOTTOMPADDING", (0, 1), (-1, -1), 3.4),
            ("LEFTPADDING", (0, 0), (-1, -1), 5), ("RIGHTPADDING", (0, 0), (-1, -1), 5),
            ("LINEBELOW", (0, 0), (-1, 0), 0.7, accent),
            ("LINEBELOW", (0, 1), (-1, -2), 0.3, GRID),
            ("LINEBELOW", (0, -1), (-1, -1), 0.8, accent),
        ]
        if zebra:
            for i in range(len(rows)):
                if i % 2 == 1 and i not in total_rows:
                    cmds.append(("BACKGROUND", (0, i + 1), (-1, i + 1), ZEBRA))
        for i in total_rows:
            cmds.append(("LINEABOVE", (0, i + 1), (-1, i + 1), 0.7, accent))
            cmds.append(("BACKGROUND", (0, i + 1), (-1, i + 1), colors.white))
        t.setStyle(TableStyle(cmds))
        self.S.append(Spacer(1, 2)); self.S.append(t); self.S.append(Spacer(1, 5)); return self

    # 杂项 -------------------------------------------------------------------
    def spacer(self, h=6): self.S.append(Spacer(1, h)); return self
    def rule(self):
        self.S.append(HRFlowable(width="100%", thickness=0.5, color=HAIR,
                                 spaceBefore=6, spaceAfter=8)); return self
    def page_break(self): self.S.append(PageBreak()); return self

    def build(self, verbose=True):
        w, h = self.pagesize
        side = (w - CONTENT_W * mm) / 2          # A4 = 15mm；Letter ≈ 18mm
        doc = BaseDocTemplate(self.path, pagesize=self.pagesize,
                              leftMargin=side, rightMargin=side,
                              topMargin=19 * mm, bottomMargin=17 * mm,
                              title=self.title, author="内部分析")
        frame = Frame(side, 17 * mm, w - 2 * side, h - 36 * mm, id="f",
                      leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0)
        def decor(canv, _doc):
            canv.saveState()
            canv.setFillColor(GRAY); canv.setStrokeColor(HAIR); canv.setLineWidth(0.5)
            canv.setFont("FinSans", 7.5)
            tx = side
            if self.logo:
                s = 4.2 * mm
                canv.drawImage(self.logo, side, h - 11.9 * mm, s, s, mask="auto")
                tx = side + s + 1.8 * mm
            canv.drawString(tx, h - 11 * mm, self.header_title)
            canv.drawRightString(w - side, h - 11 * mm, self.classification)
            canv.line(side, h - 12.6 * mm, w - side, h - 12.6 * mm)
            canv.line(side, 13 * mm, w - side, 13 * mm)
            canv.setFont("FinCJK", 7.3)
            canv.drawString(side, 9 * mm, self.footer)
            canv.setFont("Helvetica", 7.5)
            canv.drawRightString(w - side, 9 * mm, "- %d -" % canv.getPageNumber())
            canv.restoreState()
        doc.addPageTemplates([PageTemplate(id="p", frames=[frame], onPage=decor)])
        doc.build(_keep_headings_with_next(self.S))
        if verbose:
            print("SAVED:", self.path)
        return self

_HEADING_STYLES = ("H", "Hx", "H2", "H3")

def _keep_headings_with_next(story):
    """标题不落在页底：把连续的标题（含间隔 Spacer）与其后第一个内容块绑成 KeepTogether。
    内容块是大表格时 KeepTogether 放不下会自动退化为正常分页，不会卡死。"""
    out, i, n = [], 0, len(story)
    while i < n:
        f = story[i]
        if isinstance(f, Paragraph) and f.style.name in _HEADING_STYLES:
            group = [f]; j = i + 1
            while j < n and (isinstance(story[j], Spacer) or
                             (isinstance(story[j], Paragraph) and story[j].style.name in _HEADING_STYLES)):
                group.append(story[j]); j += 1
            if j < n and not isinstance(story[j], PageBreak):
                group.append(story[j]); j += 1
            out.append(KeepTogether(group)); i = j
        else:
            out.append(f); i += 1
    return out

# ── 表格自动布局 ─────────────────────────────────────────────────────────────
_NUMCELL = re.compile(r"^[~≈约]?[\(（]?[\-–]?\$?[\d][\d,\.]*\s*[%MKB万亿股笔]?[\)）]?$")
_DATECELL = re.compile(r"^\d{4}([/\-年]\d{0,2}){0,2}")

def _strip_markup(s):
    return re.sub(r"<[^>]+>", "", s).strip()

def _dlen(s):
    t = _strip_markup(s)
    return sum(2 if ord(c) > 0x2E7F else 1 for c in t)

def _detect_aligns(header, rows):
    aligns = []
    for ci in range(len(header)):
        vals = [_strip_markup(r[ci]) for r in rows if _strip_markup(r[ci]) not in ("", "—", "－")]
        if vals:
            num = sum(1 for v in vals
                      if _NUMCELL.match(v.replace("＋", "+").replace(" ", ""))
                      or v in ("□", "◻"))
            if num / len(vals) >= 0.6:
                aligns.append("R"); continue
            dat = sum(1 for v in vals if _DATECELL.match(v))
            if dat / len(vals) >= 0.6:
                aligns.append("C"); continue
            if all(len(v) <= 4 for v in vals) and len(vals) >= 2:
                aligns.append("C"); continue
        aligns.append("L")
    return aligns

def _auto_widths(header, rows, aligns):
    """R/C 列（数字、日期、短枚举）按内容定宽、不参与压缩——数字与日期绝不断行；
    L 列（长文本）按内容比例分享剩余宽度。"""
    ncol = len(header)
    maxd = [max([_dlen(header[ci])] + [_dlen(r[ci]) for r in rows]) for ci in range(ncol)]
    widths = [0.0] * ncol
    fixed_idx = [i for i in range(ncol) if aligns[i] != "L"]
    flex_idx = [i for i in range(ncol) if aligns[i] == "L"]
    for i in fixed_idx:
        widths[i] = min(44.0, maxd[i] * 1.7 + 5.0)     # ≈8.5pt 字宽 + 双侧 padding
    fixed_sum = sum(widths[i] for i in fixed_idx)
    min_flex = 16.0
    avail = CONTENT_W - fixed_sum
    if flex_idx and avail < min_flex * len(flex_idx):   # 固定列过宽 → 等比压回
        scale = (CONTENT_W - min_flex * len(flex_idx)) / fixed_sum
        for i in fixed_idx:
            widths[i] *= scale
        avail = CONTENT_W - sum(widths[i] for i in fixed_idx)
    if flex_idx:
        weights = [max(6, min(maxd[i], 44)) for i in flex_idx]
        # 散文主导列：内容比其余弹性列都长一倍以上 → 放宽上限，让它吃掉多数宽度，
        # 压缩行高（根治"一列拉爆全表"的空白浪费）。仍以表下 note_box 移出段落为正解。
        if len(flex_idx) >= 2:
            mx = max(maxd[i] for i in flex_idx)
            rest = [maxd[i] for i in flex_idx if maxd[i] != mx]
            if rest and mx >= 2 * max(rest):
                weights = [min(maxd[i], 120) if maxd[i] == mx else max(6, min(maxd[i], 26))
                           for i in flex_idx]
        wsum = sum(weights)
        for i, wt in zip(flex_idx, weights):
            widths[i] = max(min_flex, avail * wt / wsum)
    f = CONTENT_W / sum(widths)
    return [round(w * f, 1) for w in widths]

# ── 受限 Markdown 渲染器 ─────────────────────────────────────────────────────
def _inline(s):
    s = s.replace("<br>", "\x00").replace("<br/>", "\x00").replace("<br />", "\x00")
    s = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    s = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r"\1", s)                    # 链接只留文字
    s = re.sub(r"\*\*([^*\n]+?)\*\*", r"<b>\1</b>", s)                  # 单行内粗体
    def _code(m):                                                       # 行内代码：
        t = m.group(1)                                                  # 纯 ASCII 才换 Helvetica，
        if all(ord(c) < 0x80 for c in t):                               # 含中文只着色（宋体无缺字形）
            return f'<font face="Helvetica" color="#3D5A80">{t}</font>'
        return f'<font color="#3D5A80">{t}</font>'
    s = re.sub(r"`([^`\n]+)`", _code, s)
    return s.replace("\x00", "<br/>")

def _split_row(line):
    return [c.strip() for c in line.strip().strip("|").split("|")]

def md_to_pdf(r, md, table_widths=None, table_aligns=None):
    """把受限 Markdown 渲染进 Report。
    table_widths / table_aligns: {表序号(0起): [...]} 覆盖自动布局。"""
    lines = md.splitlines()
    i, ti = 0, 0
    n = len(lines)
    while i < n:
        ln = lines[i]
        s = ln.strip()
        if not s:
            i += 1; continue
        if s.startswith("|"):                                            # 表格块
            block = []
            while i < n and lines[i].strip().startswith("|"):
                block.append(lines[i].strip()); i += 1
            if len(block) >= 2 and re.match(r"^\|[\s:\-|]+\|$", block[1]):
                header = [_inline(c) for c in _split_row(block[0])]
                rows = [[_inline(c) for c in _split_row(x)] for x in block[2:]]
                rows = [rw for rw in rows if any(_strip_markup(c) for c in rw)]
                if all(not _strip_markup(h) for h in header):            # 空表头 → 元信息栅格
                    pairs = [(rw[0], rw[1] if len(rw) > 1 else "") for rw in rows]
                    r.kv(pairs)
                else:
                    r.table(header, rows,
                            widths_mm=(table_widths or {}).get(ti),
                            aligns=(table_aligns or {}).get(ti))
                ti += 1
            else:
                for x in block:
                    r.para(_inline(x))
            continue
        if s.startswith("> "):                                           # 引用 → 注释块
            buf = []
            while i < n and lines[i].strip().startswith(">"):
                buf.append(lines[i].strip().lstrip(">").strip()); i += 1
            r.note_box(_inline(" ".join(x for x in buf if x)))
            continue
        if re.match(r"^-{3,}$", s):
            r.rule(); i += 1; continue
        if s.startswith("# "):
            r.section(_inline(s[2:])); i += 1; continue
        if s.startswith("## "):
            r.subsection(_inline(s[3:])); i += 1; continue
        if s.startswith("### "):
            r.h3(_inline(s[4:])); i += 1; continue
        if re.match(r"^[-*]\s+", s):
            r.para(_inline(re.sub(r"^[-*]\s+", "", s)), indent=True); i += 1; continue
        if re.match(r"^\d+[\.、）\)]\s*", s):
            r.para(_inline(s), indent=True); i += 1; continue
        if re.match(r"^\*\*[^*]+\*\*[：:]?$", s):                        # 独行粗体 → 三级标题
            r.h3(_inline(s)); i += 1; continue
        r.para(_inline(s)); i += 1
    return r
