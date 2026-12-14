/**
 * schedule.ts — macOS launchd jobs for the unattended committee.
 *
 *   just schedule install    install / reinstall both jobs
 *   just schedule status     installed? local times, last exit code, last log lines
 *   just schedule uninstall  remove both jobs
 *   just schedule run        run the after-close job now (same script launchd runs)
 *
 * Jobs (weekdays, US Eastern, converted to this Mac's time zone at install):
 *   after-close 16:45  scripts/after-close.sh: update data → option volume → ATW after-close
 *   brief       08:45  scripts/brief.ts: the pre-open brief (notification only; 15 minutes after the 8:30 releases so FRED has them)
 *   intraday    10:30, 11:30 … 15:30  scripts/intraday.ts: hourly while the market is open (alerts; urgent reviews)
 *
 * launchd runs a job missed while the Mac slept when it wakes; not when it was shut down.
 * The PATH of the installing shell is stored in the job, so bun / just / pi / edge-tts resolve.
 * Install again after moving the project or changing the Mac's time zone.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../extensions/market-data";

export interface Job {
  name: "after-close" | "brief" | "intraday";
  et: { hour: number; minute: number }; // the first run of the day
  more?: { hour: number; minute: number }[]; // later runs the same day
  what: string;
  args: string[];
}

export const JOBS: Job[] = [
  { name: "after-close", et: { hour: 16, minute: 45 }, what: "收盘后：更新数据 → 期权成交量 → 检查台账", args: ["/bin/bash", join(ROOT, "scripts/after-close.sh")] },
  { name: "brief", et: { hour: 8, minute: 45 }, what: "开盘前：今日简报（只通知）", args: [process.execPath, join(ROOT, "scripts/brief.ts")] },
  {
    name: "intraday",
    et: { hour: 10, minute: 30 },
    more: [11, 12, 13, 14, 15].map((hour) => ({ hour, minute: 30 })),
    what: "盘中：每小时看一次价格线（提醒；越线明显才紧急开会）",
    args: [process.execPath, join(ROOT, "scripts/intraday.ts")],
  },
];

/** Every run of a job in a day, US Eastern. */
export const runTimes = (j: Job) => [j.et, ...(j.more ?? [])];

export const label = (j: Job) => `com.ollamapi.committee.${j.name}`;
const agentsDir = () => join(homedir(), "Library", "LaunchAgents");
export const plistPath = (j: Job) => join(agentsDir(), `${label(j)}.plist`);
export const logDir = (root = ROOT) => join(root, "logs", "schedule");

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

/** Minutes east of UTC of a time zone at an instant. */
function offset(tz: string, at: Date): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return Math.round((wall - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/** A US Eastern wall time in another zone, on the date of `at`. Weekday shift: -1, 0 or +1. */
export function fromEastern(hour: number, minute: number, tz: string, at = new Date()): { hour: number; minute: number; dayShift: number } {
  const m = hour * 60 + minute + offset(tz, at) - offset("America/New_York", at);
  const dayShift = Math.floor(m / 1440);
  const r = ((m % 1440) + 1440) % 1440;
  return { hour: Math.floor(r / 60), minute: r % 60, dayShift };
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type Local = { hour: number; minute: number; dayShift: number };

export function plist(j: Job, local: Local | Local[], env: { PATH: string }, root = ROOT): string {
  const cal = (Array.isArray(local) ? local : [local])
    .flatMap((t) =>
      [1, 2, 3, 4, 5].map((d) => `      <dict><key>Weekday</key><integer>${(d + t.dayShift + 7) % 7}</integer><key>Hour</key><integer>${t.hour}</integer><key>Minute</key><integer>${t.minute}</integer></dict>`),
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label(j)}</string>
  <key>ProgramArguments</key>
  <array>
${j.args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(env.PATH)}</string></dict>
  <key>StartCalendarInterval</key>
  <array>
${cal}
  </array>
  <key>StandardOutPath</key><string>${xml(join(logDir(root), `${j.name}.log`))}</string>
  <key>StandardErrorPath</key><string>${xml(join(logDir(root), `${j.name}.log`))}</string>
</dict>
</plist>
`;
}

// ============================================================================
// Commands
// ============================================================================

const uid = () => String(process.getuid?.() ?? spawnSync("id", ["-u"]).stdout.toString().trim());
const launchctl = (...a: string[]) => spawnSync("launchctl", a, { encoding: "utf8" });
const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const hhmm = (t: { hour: number; minute: number }) => `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`;
const WEEK = "日一二三四五六";

function install() {
  mkdirSync(agentsDir(), { recursive: true });
  mkdirSync(logDir(), { recursive: true });
  const PATH = (process.env.PATH ?? "").split(":").filter((p) => p && !p.includes("/tmp/")).join(":");
  for (const j of JOBS) {
    const local = fromEastern(j.et.hour, j.et.minute, tz());
    const locals = runTimes(j).map((t) => fromEastern(t.hour, t.minute, tz()));
    launchctl("bootout", `gui/${uid()}/${label(j)}`); // ignore "not loaded"
    writeFileSync(plistPath(j), plist(j, locals, { PATH }));
    const r = launchctl("bootstrap", `gui/${uid()}`, plistPath(j));
    const days = [1, 2, 3, 4, 5].map((d) => WEEK[(d + local.dayShift + 7) % 7]).join("");
    console.log(
      r.status === 0
        ? `✅ ${j.name}：美东 ${runTimes(j).map(hhmm).join("、")} = 本地（${tz()}）周${days} ${locals.map(hhmm).join("、")} · ${j.what}`
        : `❌ ${j.name} 没装上：${(r.stderr || r.stdout).trim()}`,
    );
  }
  console.log(`日志：${logDir().slice(ROOT.length + 1)}/ · 查看：just schedule status · 卸载：just schedule uninstall`);
}

function uninstall() {
  for (const j of JOBS) {
    launchctl("bootout", `gui/${uid()}/${label(j)}`);
    if (existsSync(plistPath(j))) rmSync(plistPath(j));
    console.log(`已移除 ${j.name}`);
  }
}

function status() {
  for (const j of JOBS) {
    const r = launchctl("print", `gui/${uid()}/${label(j)}`);
    if (r.status !== 0) {
      console.log(`· ${j.name}：没有安装（just schedule install）`);
      continue;
    }
    const local = fromEastern(j.et.hour, j.et.minute, tz());
    const exit = r.stdout.match(/last exit code = (.+)/)?.[1]?.trim() ?? "还没运行过";
    const runs = r.stdout.match(/runs = (\d+)/)?.[1] ?? "0";
    console.log(`✅ ${j.name}：本地 ${runTimes(j).map((t) => hhmm(fromEastern(t.hour, t.minute, tz()))).join("、")}（美东 ${runTimes(j).map(hhmm).join("、")}），已运行 ${runs} 次，上次退出码 ${exit} · ${j.what}`);
    const log = join(logDir(), `${j.name}.log`);
    if (existsSync(log)) {
      const lines = readFileSync(log, "utf8").trimEnd().split("\n");
      console.log(lines.slice(-6).map((l) => `    ${l}`).join("\n"));
    }
  }
  if (process.env.COMMITTEE_WATCH === "off") console.log("注意：当前 shell 里 COMMITTEE_WATCH=off（只影响手动运行；定时任务读 .env）");
}

if (import.meta.main) {
  const cmd = process.argv[2] ?? "status";
  if (process.platform !== "darwin") {
    console.log("定时任务用的是 macOS 的 launchd，只支持 macOS。");
    process.exit(1);
  }
  if (cmd === "install") install();
  else if (cmd === "uninstall") uninstall();
  else if (cmd === "status") status();
  else if (cmd === "run") process.exit(spawnSync("/bin/bash", [join(ROOT, "scripts/after-close.sh")], { stdio: "inherit" }).status ?? 1);
  else {
    console.log("用法：just schedule install | status | uninstall | run");
    process.exit(2);
  }
}
