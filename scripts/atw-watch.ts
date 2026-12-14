import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterClose, closeSnapshot } from "../extensions/atw/after-close";
import { scanEvents } from "../extensions/atw/event-watch";
import { eventMode } from "../extensions/atw/event-policy";
import { intraday } from "../extensions/atw/intraday";
import type { Assess } from "../extensions/atw/contracts";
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
  const work = createAssess(root);
  const assess: Assess = (input, step, context) =>
    work(
      input,
      (key, task) =>
        step(key, () => {
          // The ledger has claimed this step. A stale UI must not block research.
          try {
            writeBoard(root);
          } catch (error) {
            console.warn("暂时无法更新复核进度。", String(error));
          }
          return task();
        }),
      context,
    );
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
          (["event-watch@1", "research-watch@1"].includes(run.workflow)
            ? " 请核对工作台中的事件与原决议，必要时发起新研究。"
            : run.workflow === "intraday@1"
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

export function eventAlert(alerts: { symbol: string; detail: string }[]) {
  const due = new Set<string>();
  const news = new Set<string>();
  for (const { symbol, detail } of alerts) {
    const symbols = detail.startsWith(symbol + " · 研究假设复核到期") ? due : news;
    symbols.add(symbol);
  }
  return [
    news.size && [...news].join("，") + " 发现新的重大事件线索，尚待核实。",
    due.size && [...due].join("，") + " 研究假设已到复核日。",
    "详情见持续监控。",
  ]
    .filter(Boolean)
    .join("");
}

export async function runWatch(root: string, session: Session | "events", apply: boolean, resume: boolean, symbol?: string) {
  const path = join(root, ".atw-review", "ledger.sqlite");
  const result =
    session === "events"
      ? await scanEvents(root, apply, Date.now(), undefined, symbol)
      : await (session === "intraday" ? intraday : afterClose)(root, apply);
  const errors = "errors" in result ? [...result.errors] : [];
  if (apply && "alerts" in result && result.alerts.length) {
    const alerts = result.alerts.map((a) => a.detail);
    notify(alerts.join("；"));
    if (session === "events") {
      const text = eventAlert(result.alerts);
      await announceVoice({ kind: "alert", brief: text, full: text });
    } else {
      const title = "盘中提醒，" + alerts.length + " 项条件触发。";
      await announceVoice({ kind: "alert", brief: title + alerts[0], full: title + alerts.slice(0, 5).join("。") });
    }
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
      if (resume && result.resumeRunIds.length) writeBoard(root);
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

export async function scheduledWatch(session: Session, args: string[] = [], root = ROOT) {
  if (process.env.COMMITTEE_WATCH === "off") {
    console.log("已暂停 ATW 定时检查。");
    return 0;
  }
  const mode = process.env.ATW_WATCH || "resume";
  if (!["ledger", "resume"].includes(mode) || (args.length && (args.length !== 1 || args[0] !== "--dry-run"))) {
    console.error("ATW_WATCH 仅支持 ledger 或 resume。预览请用 --dry-run。");
    return 1;
  }
  const events = eventMode();
  const apply = !args.length;
  const priceCode = await runWatch(root, session, apply, mode === "resume").catch((error) => {
    console.error("行情监控未完成", error);
    return 1;
  });
  if (events === "off") return priceCode;
  if (events === "invalid") {
    console.error("ATW_EVENTS 仅支持 off、notify 或 resume。已跳过事件监控。");
    return 1;
  }
  const eventCode = await runWatch(root, "events", apply, events === "resume");
  return priceCode || eventCode;
}

if (import.meta.main) {
  const [session, ...args] = process.argv.slice(2);
  if (session !== "after-close" && session !== "intraday") throw Error("缺少监控时段");
  process.exitCode = await scheduledWatch(session, args);
}
