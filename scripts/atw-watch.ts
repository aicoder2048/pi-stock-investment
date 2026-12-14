import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterClose, closeSnapshot } from "../extensions/atw/after-close";
import { intraday } from "../extensions/atw/intraday";
import { Ledger } from "../extensions/atw/ledger";
import { currentSnapshot } from "../extensions/atw/inputs";
import { createAssess } from "../extensions/atw/assess";
import { ROOT } from "../extensions/market-data";
import { announceVoice } from "../extensions/lib/playback";
import { deliver } from "./atw-review";
import { writeBoard } from "./atw-dashboard";

type Session = "intraday" | "after-close";

function notify(message: string) {
  if (process.platform !== "darwin" || process.env.COMMITTEE_NOTIFY === "off") return;
  spawnSync("osascript", [
    "-e",
    'on run argv\n display notification (item 1 of argv) with title "ATW 监控"\nend run',
    "--",
    message.slice(0, 240),
  ]);
}

async function resumeWatch(ledger: Ledger, root: string, path: string, id: string) {
  const assess = createAssess(root);
  for (let i = 0; i < 2; i++) {
    const row = ledger.db.query<{ requestKey: string; state: string }, [string]>("SELECT requestKey,state FROM runs WHERE runId=?").get(id);
    if (!row || row.state === "done") return;
    const run = await ledger.resume(id, assess, (input) =>
      row.requestKey.startsWith("close:") ? closeSnapshot(root, ledger.db, input, true) : currentSnapshot(input.snapshot, root),
    );
    if (run.state === "stale" && run.replacementRunId) {
      id = run.replacementRunId;
      continue;
    }
    if (run.state !== "done")
      throw Error(
        run.state +
          " " +
          (run.error ?? "") +
          (run.workflow === "intraday@1"
            ? " 请检查盘中报价与收盘核查记录。"
            : " 请核查资料后用 just atw refresh " + id + " SNAPSHOT 重建快照。"),
      );
    const request = ledger.show(run.caseId).input;
    if (run.workflow === "intraday@1") request.review = { intraday: true };
    await deliver(root, path, id, request, true);
    return;
  }
  throw Error("核查期间资料持续变化，请检查运行 " + id);
}

export async function runWatch(root: string, session: Session, apply: boolean, resume: boolean) {
  const path = join(root, ".atw-review", "ledger.sqlite");
  const result = session === "intraday" ? await intraday(root, apply) : await afterClose(root, apply);
  const errors = "errors" in result ? [...result.errors] : [];
  if (apply && "alerts" in result && result.alerts.length) {
    const alerts = result.alerts.map((a) => a.detail);
    notify(alerts.join("；"));
    const title = "盘中提醒，" + alerts.length + " 项条件触发。";
    await announceVoice({ kind: "alert", brief: title + alerts[0], full: title + alerts.slice(0, 5).join("。") });
  }
  if (apply && existsSync(path) && (!("open" in result) || result.open)) {
    const ledger = new Ledger(path);
    try {
      if ("open" in result) {
        result.resumeRunIds = ledger.db
          .query<{ runId: string }, [string, number]>(
            `SELECT r.runId FROM intraday_reviews i JOIN runs r USING(runId)
           WHERE i.day=? AND (r.state IN ('queued','retry_due') OR (r.state='running' AND r.leaseUntil<=?))`,
          )
          .all(result.day, Date.now())
          .map((r) => r.runId);
      }
      if (resume)
        for (const id of result.resumeRunIds) {
          try {
            await resumeWatch(ledger, root, path, id);
          } catch (e) {
            errors.push(id + " " + String(e));
          }
        }
      writeBoard(root);
    } finally {
      ledger.db.close();
    }
  }
  console.log(JSON.stringify({ ...result, errors }, null, 2));
  if (errors.length && apply) notify("部分监控未完成，请检查 ATW 日志。" + errors.join("；"));
  return errors.length ? 1 : 0;
}

export async function scheduledWatch(session: Session, args: string[] = []) {
  if (process.env.COMMITTEE_WATCH === "off") {
    console.log("已暂停 ATW 定时检查。");
    return 0;
  }
  const mode = process.env.ATW_WATCH || "resume";
  if (!["ledger", "resume"].includes(mode) || (args.length && (args.length !== 1 || args[0] !== "--dry-run"))) {
    console.error("ATW_WATCH 仅支持 ledger 或 resume。预览请用 --dry-run。");
    return 1;
  }
  return runWatch(ROOT, session, !args.length, mode === "resume");
}

if (import.meta.main) {
  const [session, ...args] = process.argv.slice(2);
  if (session !== "after-close" && session !== "intraday") throw Error("缺少监控时段");
  process.exitCode = await scheduledWatch(session, args);
}
