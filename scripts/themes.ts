/**
 * themes.ts — the three colour themes every page shares (dashboard, brief, scorecard):
 *
 *   dark   深色：the default, warm near-black
 *   light  浅色：warm paper white
 *   ink    水墨：rice paper, ink greys, cinnabar for what needs you, dai-green for our runs; serif headings
 *
 * The choice lives in localStorage ("rtp-theme"), so switching on one page switches them all.
 * Pages use the variables below; THEME_HEAD goes first in <head> so there is no flash.
 */

const vars = {
  dark: "--bg:#0e0e0d;--panel:#0e0e0d;--card:#151514;--ink:#e9e6df;--ink2:#8e8a83;--ink3:#55524d;--line:#2a2926;--line2:#1f1e1c;--accent:#86c2a3;--accent-soft:rgba(134,194,163,.12);--warn:#ec6a4f;--warn-soft:rgba(236,106,79,.12);--serif:inherit;color-scheme:dark",
  light: "--bg:#f5f3ee;--panel:#f5f3ee;--card:#fbfaf7;--ink:#1c1b19;--ink2:#6f6b64;--ink3:#a8a39a;--line:#dcd8cf;--line2:#e7e3da;--accent:#3d8a67;--accent-soft:rgba(61,138,103,.10);--warn:#c4442c;--warn-soft:rgba(196,68,44,.09);--serif:inherit;color-scheme:light",
  ink: '--bg:#ebe5d8;--panel:#ebe5d8;--card:#f1ece1;--ink:#1d1b18;--ink2:#5d5850;--ink3:#9a9385;--line:#c9c0ad;--line2:#dbd3c2;--accent:#3e6461;--accent-soft:rgba(62,100,97,.12);--warn:#a8332a;--warn-soft:rgba(168,51,42,.10);--serif:"Songti SC","STSong","Noto Serif CJK SC",serif;color-scheme:light',
};

export const THEMES = [
  { id: "light", name: "浅色" },
  { id: "dark", name: "深色" },
  { id: "ink", name: "水墨" },
] as const;

/** CSS: dark by default; data-theme on <html> picks the others. */
export const THEME_CSS = `:root{${vars.dark}}
:root[data-theme="light"]{${vars.light}}
:root[data-theme="ink"]{${vars.ink}}
html{background:var(--bg)}
:root[data-theme="ink"] body{background-attachment:fixed;background-image:radial-gradient(ellipse at 20% 0%,rgba(0,0,0,.035),transparent 60%),radial-gradient(ellipse at 90% 100%,rgba(0,0,0,.04),transparent 55%)}
.rtp-theme{display:inline-flex;border:1px solid var(--line);border-radius:999px;padding:2px;gap:2px}
.rtp-theme button{all:unset;cursor:pointer;font-size:11.5px;padding:2px 10px;border-radius:999px;color:var(--ink2)}
.rtp-theme button:hover{color:var(--ink)}
.rtp-theme button[aria-pressed="true"]{background:var(--ink);color:var(--bg)}`;

/** First thing in <head>: apply the saved theme before anything paints. */
export const THEME_HEAD = `<script>try{const t=localStorage.getItem("rtp-theme");if(t&&t!=="dark")document.documentElement.dataset.theme=t}catch{}</script>`;

/** The switcher: three buttons; the click handler is THEME_JS. */
export const THEME_SWITCH = `<span class="rtp-theme" role="group" aria-label="配色">${THEMES.map((t) => `<button type="button" data-theme-set="${t.id}" aria-pressed="false">${t.name}</button>`).join("")}</span>`;

export const THEME_JS = `<script>{
  const root = document.documentElement;
  const mark = () => { const cur = root.dataset.theme || "dark"; for (const b of document.querySelectorAll("[data-theme-set]")) b.setAttribute("aria-pressed", String(b.dataset.themeSet === cur)); };
  for (const b of document.querySelectorAll("[data-theme-set]")) b.addEventListener("click", () => {
    const t = b.dataset.themeSet;
    if (t === "dark") delete root.dataset.theme; else root.dataset.theme = t;
    try { localStorage.setItem("rtp-theme", t); } catch {}
    mark();
  });
  window.addEventListener("storage", (e) => { if (e.key === "rtp-theme") { if (!e.newValue || e.newValue === "dark") delete root.dataset.theme; else root.dataset.theme = e.newValue; mark(); } });
  mark();
}</script>`;
