/**
 * dashboard.ts — one place to see the autonomous committee. No language model.
 *
 *   just dashboard            write reports/atw.html and open it in the browser
 *   bun scripts/dashboard.ts  write it only (the after-close job and the brief do this)
 *   bun scripts/dashboard.ts --menubar   print the SwiftBar menu (scripts/menubar.sh runs this)
 *
 * Everything is read from local files and launchd: ATW watches, archived journal,
 * data/*.csv (latest closes), reports/briefs/, logs/schedule/, `launchctl print`. The page stays on
 * this Mac (reports/ is not in git) and refreshes the idle monitoring tab every 5 minutes.
 */
import { spawnSync } from "node:child_process";
import { relative } from "node:path";
import { ROOT } from "../extensions/market-data";
import { writeBoard } from "./atw-dashboard";
import { collect, renderMenu } from "./dashboard-state";
import { writeScorecard } from "./scorecard";
export * from "./dashboard-state";
export { renderHtml } from "./dashboard-page";

export function writeDashboard(s = collect()): string {
  const path = writeBoard(ROOT, s);
  try {
    writeScorecard();
  } catch {}
  return path;
}

if (import.meta.main) {
  const s = collect();
  const path = writeDashboard(s);
  if (process.argv.includes("--menubar")) console.log(renderMenu(s, path, process.execPath));
  else {
    console.log(`${s.headline}\n看板：${relative(ROOT, path)}`);
    if (process.argv.includes("--open")) spawnSync("open", [path]);
  }
}
