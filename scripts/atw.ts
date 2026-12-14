import { manageWatches, readResearchWatches } from "../extensions/atw/research-watch";
import { eventMode } from "../extensions/atw/event-policy";
import { Database } from "bun:sqlite";
import { researchSpeech } from "../extensions/lib/speech";
import { announceVoice } from "../extensions/lib/playback";
import type { VoiceItem } from "../extensions/lib/voice-item";
import { governance } from "../extensions/atw/disclosures";
import { EXPERTS } from "../extensions/committee";
import { catalog } from "../extensions/atw/skills";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { validateMarket } from "../extensions/atw/market-validation";
import { attributionReport, readBoard } from "../extensions/atw/queries";
import { testComponent } from "../extensions/atw/backtest";
import { spawnSync } from "node:child_process";
import { writeBoard } from "./atw-dashboard";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resumeLegacyReview } from "../extensions/atw-review";
import { createAssess } from "../extensions/atw/assess";
import { currentSnapshot, market, snapshot, submission } from "../extensions/atw/inputs";
import { Ledger } from "../extensions/atw/ledger";
import { methods, researchHistory, runMethod } from "../extensions/atw/methods";

const usage = `ATW 单股评估 · 通过 Pi 调用专家，仅供研究，不下单
just atw pi     打开投委会，/atw:experts 查看阶段与分工。简报可送审时输入 /atw:review NVDA --follow
just atw review NVDA --brief 简报编号 [--follow]  有决议后第 5、20 个交易日复评
just atw review [openai|ollama|deepseek] NVDA [AAPL…] [-q "问题"] [--context "背景"]
just atw review NVDA --intraday --context "盘中报价与时间"
just atw import-journal [--apply]  校验旧决议并迁入本机，默认预览
just atw watchlist [add|stop 股票代码]  查看、跟踪或停止研究假设
just atw events [股票代码] [--apply [--resume]]  联网查重大事件，默认预览。--apply 记录并提醒，--resume 调用模型核查
just atw intraday [--apply [--resume]]  盘中提醒与紧急核查，默认预览
just atw after-close [--apply [--resume]]  默认只读。--apply 保存，--resume 调用模型复评
just atw replay-journal [旧项目目录]  只读核对台账与本地日线

AI 主持研究 · Pi 已加载 atw:trader-mode。以下两个接口仅取数和交付
just atw context "研究 NVDA" [--local] [--case ID] [--plan FILE]
just atw brief --schema
just atw brief FILE [--check]

离线预览 · 查看分工，不调用模型、不写入账本
just atw plan "请研究 NVDA 是否值得投资"
just atw skills
just atw eval

自主研究 · AI 研究经理选人，失败时按规则回退。可加 --review 提交正式评估，可能计费
just trader-mode "请研究 NVDA 是否值得投资" --open
just atw auto "请研究 NVDA 是否值得投资" --open
just atw auto "研究 NVDA 最近两周的异动" --review --follow --open
just atw auto "研究 NVDA 财报与估值" --data-only --open

本地研究
just atw ask "请研究 NVDA 是否值得投资" --open
just atw ask "复查 NVDA 最新财报" --experts --open
just atw ask "回测 NVDA 突破策略" --plan trading/examples/assessment-bt.json
可加 --case 议题编号。默认只查本地，--experts 会把问题发给配置的 AI 专家，可能计费。

just atw demo
just atw dashboard [--open]
just atw backtest FILE [--source local|auto|massive] | attribution [CASE_ID]
just atw event-study META 2026-12-11 [--local]  查看指定交易日隔夜和盘中行情、新闻时间
just atw submit FILE | list | show CASE_ID | close CASE_ID
just atw resume RUN_ID [SNAPSHOT] | cancel RUN_ID | refresh RUN_ID SNAPSHOT
just atw validate-market [MARKET] | scan [--dry-run] [MARKET] | score [MARKET]
just atw earnings DISCLOSURE SNAPSHOT
just atw respond DECISION_ID accept|ignore REASON
just atw reflect FILE
just atw methods | research METHOD FILE | history [CASE_ID]
输入示例见 trading/examples。review、resume、auto 和 ask --experts 会调用模型，auto --data-only 除外。`;

function json(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export async function runAtw(args: string[], root: string): Promise<number> {
  const [command, id, option, reason] = args;
  const dir = join(root, ".atw-review");
  const path = join(dir, "ledger.sqlite");
  const print = (data: unknown) => {
    console.log(JSON.stringify(data, null, 2));
    return 0;
  };
  const tracking = (symbol:string) => {
    if (process.env.ATW_RESEARCH_WATCH !== "auto") return;
    using db = new Database(path, { readonly:true });
    const watch = readResearchWatches(db).find(w=>w.symbol===symbol);
    if (!watch || watch.state==="stopped") return "未跟踪";
    return "下次核查 " + watch.nextCheck + " · 跟踪至 " + watch.expires + " · " + eventMode();
  };
  let ledger: Ledger | undefined;
  try {
    if (!command || command === "--help" || (command === "auto" && id === "--help")) {
      console.log(usage);
      return 0;
    }
    if (command === "pi" && args.length === 1) {
      const child = spawnSync(process.env.COMMITTEE_JUST || "just", ["portfolio-manager"], { cwd: root, stdio: "inherit" });
      if (child.error) throw child.error;
      return child.status ?? 1;
    }
    if (command === "import-journal") {
      if (args.length !== 1 && !(args.length === 2 && id === "--apply")) throw Error(usage);
      const { importJournal } = await import("../extensions/atw/legacy-import");
      const { requests } = await import("./atw-review");
      const { model } = requests(root, ["SPY"]).inputs[0];
      const result = await importJournal(root, model, id === "--apply");
      if (!result.dryRun) writeBoard(root);
      return print(result);
    }
    if (command === "watchlist") {
      const mode = eventMode();
      if (!id) {
        if (!existsSync(path)) return print({ mode, watches: [] });
        using db = new Database(path, { readonly: true });
        return print({mode, watches: readResearchWatches(db)});
      }
      ledger = new Ledger(path);
      const watch = manageWatches(ledger.db, root, args.slice(1));
      writeBoard(root);
      return print({ mode, watch });
    }
    if (command === "after-close" || command === "intraday" || command === "events") {
      const symbol = command === "events" && id && /^[a-z][a-z0-9]{0,9}(?:[.-][a-z0-9]{1,6})?$/i.test(id) ? id.toUpperCase() : undefined;
      const flags = args.slice(symbol ? 2 : 1);
      const apply = flags[0] === "--apply";
      if (flags.length && !(flags[0] === "--dry-run" && flags.length === 1) &&
        !(apply && (flags.length === 1 || (flags[1] === "--resume" && flags.length === 2)))) throw Error(usage);
      const { runWatch } = await import("./atw-watch");
      return await runWatch(root, command, apply, flags[1] === "--resume", symbol);
    }
    if (command === "review") {
      if (id === "--help") {
        console.log(usage);
        return 0;
      }
      const { review } = await import("./atw-review");
      if (id === "--pi") {
        const lines: string[] = [];
        let voice: VoiceItem | undefined;
        const code = await review(root, args.slice(2), undefined, {
          log: (line) => lines.push(line),
          notice: (notice) => console.log(JSON.stringify({ notice })),
          progress: (progress) => console.log(JSON.stringify({ progress })),
          voice: async (item) => { voice = item; },
        });
        console.log(JSON.stringify({ text: lines.join("\n"), voice }));
        return code;
      }
      return await review(root, args.slice(1));
    }
    if (command === "replay-journal" && args.length <= 2) {
      const { replayJournal } = await import("../extensions/atw/legacy-replay");
      const replay = await replayJournal(id ?? root);
      print(replay);
      return replay.counts.unsupported || replay.counts.mismatched ? 1 : 0;
    }
    if (command === "context") {
      const { positionals, values } = parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        options: { local: { type: "boolean" }, case: { type: "string" }, plan: { type: "string" } },
      });
      if (positionals.length !== 1) throw Error(usage);
      const { createContext } = await import("../extensions/atw/context");
      return print(
        await createContext(root, {
          question: positionals[0],
          caseId: values.case,
          local: values.local,
          plan: values.plan === undefined ? undefined : json(values.plan),
        }),
      );
    }
    if (command === "brief") {
      const { hostBrief, hostSchema } = await import("../extensions/atw/host");
      if (id === "--schema" && args.length === 2) return print(hostSchema);
      if (args.length !== 2 && !(args.length === 3 && (option === "--check" || option === "--pi"))) throw Error(usage);
      const brief = hostBrief(root, id === "-" ? JSON.parse(readFileSync(0, "utf8")) : json(id));
      const result = {
        symbol: brief.symbol,
        status: brief.manager!.status,
        headline: brief.manager!.headline,
        answer: brief.synthesis?.answer.text,
        hasClose: brief.steps.some((s) => s.state === "done" && !!s.market),
        gaps: brief.manager!.gaps,
        conflicts: brief.manager!.conflicts,
        steps: brief.steps.map((s, i) => ({ ref: i + 1, title: s.title, state: s.state })),
      };
      if (option === "--check") return print({ ...result, saved: false });
      const { saveBrief } = await import("../extensions/atw/ask");
      const briefId = saveBrief(root, brief);
      const file = writeBoard(root);
      const voice = researchSpeech(brief);
      const saved = { ...result, briefId, saved: true, file, tracking: tracking(brief.symbol) };
      if (option === "--pi") {
        const { reviewScope } = await import("./atw-review");
        return print({ ...saved, voice, scope: reviewScope(root) });
      }
      await announceVoice(voice);
      return print(saved);
    }
    if (command === "skills" && args.length === 1) {
      for (const s of catalog()) console.log("atw:" + s.name + " · " + s.digest.slice(0, 10) + " · " + s.description);
      return 0;
    }
    if (command === "plan" && args.length === 2) {
      const { preview } = await import("../extensions/atw/ask");
      const { symbol, price, jobs } = preview(root, id);
      console.log(symbol + " · 离线预览。仅显示回退规则。正式研究由 AI 按证据选人。\n" + price);
      for (const job of jobs) console.log(EXPERTS[job.expert].name + " · " + job.purpose);
      console.log("AI 研究经理最多定向补查两次，规则回退最多一次。投资经理解释取舍。未调用模型，未保存委托。");
      return 0;
    }
    if (command === "eval" && args.length === 1) {
      const suites = [
        "skills",
        "context",
        "host",
        "feedback",
        "intent",
        "pm",
        "research",
        "ask",
        "disclosures",
        "assess",
        "planner",
        "handoff",
        "after-close",
        "intraday",
        "legacy-import",
        "legacy-replay",
        "watch-view",
        "unified",
        "event-watch",
      ].map((s) => "./extensions/atw/" + s + ".test.ts");
      suites.push("./extensions/voice.test.ts", "./extensions/lib/speech.test.ts", "./extensions/lib/playback.test.ts");
      const result = spawnSync(process.execPath, ["test", ...suites], { cwd: join(import.meta.dir, ".."), stdio: "inherit", env: process.platform === "darwin" ? {...process.env,TMPDIR:"/tmp"} : process.env });
      if (result.error) throw result.error;
      return result.status ?? 1;
    }
    if (command === "ask" || command === "auto") {
      const { positionals, values } = parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        options: {
          "data-only": { type: "boolean" },
          review: { type: "boolean" },
          follow: { type: "boolean" },
          open: { type: "boolean" },
          experts: { type: "boolean" },
          case: { type: "string" },
          plan: { type: "string" },
        },
      });
      if (values.follow && !values.review) throw Error("--follow 需同时使用 --review。");
      if (values.review && (command !== "auto" || values["data-only"] || values.plan || values.case))
        throw Error("--review 仅用于新的单股 auto 委托，指定议题或回测规则请用 submit。");
      if (values["data-only"] && (command !== "auto" || values.experts)) throw new Error("--data-only 仅用于 auto 且不能搭配 --experts");
      if (!positionals.length && process.stdin.isTTY) {
        const { createInterface } = await import("node:readline/promises");
        const session = createInterface({ input: process.stdin, output: process.stdout });
        try {
          positionals.push(await session.question("想研究哪只股票？例如「复查 NVDA 的财报和估值」\n> "));
        } finally {
          session.close();
        }
      }
      if (positionals.length !== 1) throw new Error('请将一个问题放在引号内，例如 just atw ask "研究 NVDA" --open');
      if (values.review) {
        const { reviewScope } = await import("./atw-review");
        const { scopeNote } = await import("../extensions/atw/review-progress");
        const scope = reviewScope(root);
        if (scope === "invalid") throw Error(scopeNote.invalid);
        if (scope === "research") console.log(scopeNote.research);
      }
      const { ask } = await import("../extensions/atw/ask");
      const brief = await ask(root, {
        question: positionals[0],
        caseId: values.case,
        automatic: command === "auto",
        experts: command === "auto" ? !values["data-only"] : values.experts,
        plan: values.plan ? json(values.plan) : undefined,
      });
      const file = writeBoard(root);
      console.log(`\n${brief.symbol} · ${brief.question}`);
      const watch = tracking(brief.symbol);
      if(watch) console.log("研究跟踪 · " + watch);
      if (brief.manager) {
        const { headline, conflicts, gaps, tasks } = brief.manager;
        console.log("研究经理 · " + headline);
        for (const [index, prior] of (brief.manager.feedback ?? []).entries()) {
          console.log("复盘带来的核查问题 · " + prior.check);
          console.log("本轮核查 · " + (brief.synthesis?.trace?.rechecks?.[index]?.text ?? "未收到可核对的答复"));
        }
        for (const item of conflicts) console.log("分歧 · " + item);
        for (const item of gaps) console.log("待核实 · " + item);
        for (const task of tasks.filter((t) => t.round > 1)) console.log(`补查 [${task.ref}] · ${task.role} · ${task.purpose}`);
      }
      for (const d of governance(brief.steps.flatMap((s) => s.disclosures ?? []))) console.log("管理层披露 · " + d.date + " " + d.title);
      const point = (p: NonNullable<typeof brief.synthesis>["answer"]) => p.text + " " + p.refs.map((n) => "[" + n + "]").join(" ");
      if (brief.synthesis) console.log("\n研究判断 · " + point(brief.synthesis.answer));
      else if (!brief.manager) console.log(brief.summary + "\n");
      if (brief.synthesis) {
        const { reason, challenge, next, trace } = brief.synthesis;
        if (trace) console.log((brief.manager?.inspection === "incomplete" ? "归因假设 · " : "涨跌归因 · ") + point(trace.driver));
        console.log("依据 · " + point(reason) + "\n反证与局限 · " + point(challenge) + "\n下一步 · " + point(next));
        if (trace) console.log("投资经理比较了 " + trace.hypotheses.map((h) => h.name).join("、") + "。逐份专家意见的取舍见看板。");
        for (const [i, s] of brief.steps.entries())
          console.log("[" + (i + 1) + "] " + s.title + " · " + (s.state === "missing" ? s.finding : "详见看板"));
      } else
        for (const s of brief.steps) {
          if (s.state === "opinion" && brief.automatic) console.log("【" + s.title + "】已收到报告，详见看板。");
          else console.log(`【${s.title}】${s.finding}\n${s.why}${s.next ? "\n下一步 · " + s.next : ""}\n`);
        }
      if (brief.automatic && !brief.experts) console.log("仅联网取数，未调用模型。");
      else if (!brief.experts) console.log("本次仅使用本地资料。需要 AI 专家研究时，在原命令末尾加 --experts（可能计费）。");
      const { briefId } = await import("../extensions/atw/handoff");
      const savedId = briefId(brief);
      console.log("研究委托已保存 · " + file + "\n简报编号 " + savedId);
      if (brief.manager && !values["data-only"]) await announceVoice(researchSpeech(brief));
      if (values.review) {
        const code = await runAtw(["review", brief.symbol, "--brief", savedId, ...(values.follow ? ["--follow"] : [])], root);
        if (code) return code;
      }
      if (values.open && spawnSync("open", [pathToFileURL(file).href + "#brief-" + savedId]).status !== 0) throw new Error("请在浏览器打开上述文件");
      return 0;
    }
    if (command === "demo" && args.length === 1) return print(await (await import("./atw-p1-demo")).demo(root));
    if (command === "dashboard" && (args.length === 1 || (args.length === 2 && id === "--open"))) {
      const file = writeBoard(root);
      console.log(file);
      if (id === "--open" && spawnSync("open", [file]).status !== 0) throw new Error("请在浏览器打开生成的 HTML 文件");
      return 0;
    }
    if (command === "attribution" && args.length <= 2) return print(attributionReport(readBoard(path), id));
    if (command === "event-study" && id && option && (args.length === 3 || (args.length === 4 && reason === "--local"))) {
      const { eventStudy } = await import("../extensions/atw/event-study");
      return print(await eventStudy(root, id, option, reason === "--local"));
    }
    if (command === "backtest" && id) {
      const source = args.length === 2 ? "local" : args.length === 4 && args[2] === "--source" ? args[3] : undefined;
      if (source !== "auto" && source !== "massive" && source !== "local") throw Error("回测来源须为 --source local、auto 或 massive");
      const input = submission(json(id), root);
      if (!input.backtest) throw new Error("预览需要显式 backtest 规则");
      return print(await testComponent(root, input, input.backtest, source));
    }
    if (command === "methods" && args.length === 1) return print(methods);
    if (command === "validate-market" || command === "scan" || command === "score") {
      const files = args.slice(1).filter((a) => a !== "--dry-run");
      const dry = args.includes("--dry-run");
      if (files.length > 1 || (dry && command !== "scan") || args.length > 2 + Number(dry)) throw new Error(usage);
      const feed = market(json(files[0] ?? join(dir, "market.json")));
      const report = validateMarket(root, feed);
      if (command === "validate-market") {
        print(report);
        return report.ok ? 0 : 1;
      }
      if (!report.ok) throw new Error(report.errors.join("\n"));
      for (const warning of report.warnings) console.error(warning);
      if (!existsSync(path)) return print([]);
      ledger = new Ledger(path);
      return print(command === "scan" ? ledger.scan(feed, dry) : ledger.score(feed));
    }
    const legacy = command === "resume" && /^[a-f0-9-]{36}$/.test(id) && existsSync(join(dir, id, "state.sqlite"));
    if (legacy && !existsSync(path) && args.length === 2) return resumeLegacyReview(id, root);
    if (command === "resume" && !existsSync(path)) throw Error("找不到该 ATW 运行");
    if (!existsSync(path) && ((command === "list" && args.length === 1) || (command === "history" && args.length <= 2))) return print([]);
    if (command === "reflect" && !existsSync(path)) throw new Error("尚无决议可复盘");
    if (command === "earnings" && !existsSync(path)) throw new Error("财报复评须先建立议题与决议");
    if (
      !["list", "show", "history", "submit", "research", "earnings", "resume", "refresh", "cancel", "close", "reflect", "respond"].includes(
        command,
      )
    )
      throw new Error(usage);
    ledger = new Ledger(path);
    switch (command) {
      case "list":
        if (args.length === 1) return print(ledger.list());
        break;
      case "show":
        if (args.length === 2) return print({ ...ledger.show(id), research: researchHistory(ledger.db, id) });
        break;
      case "history":
        if (args.length <= 2) return print(researchHistory(ledger.db, id));
        break;
      case "submit":
        if (args.length === 2) return print(ledger.submit(submission(json(id), root)));
        break;
      case "research":
        if (args.length === 3) return print(runMethod(ledger.db, id, json(option), new Date().toISOString()));
        break;
      case "resume": {
        if (args.length !== 2 && args.length !== 3) break;
        if (legacy) {
          if (ledger.hasRun(id)) throw new Error("新旧账本运行编号冲突");
          if (option) throw new Error("旧运行不支持更换快照");
          return resumeLegacyReview(id, root);
        }
        const run = await ledger.resume(id, createAssess(root), (input) =>
          currentSnapshot(option ? snapshot(json(option), root) : input.snapshot, root),
        );
        print(run);
        writeBoard(root);
        return run.state === "done" ? 0 : 1;
      }
      case "refresh":
        if (args.length === 3) return print(ledger.refresh(id, snapshot(json(option), root)));
        break;
      case "cancel":
        if (args.length === 2) return print(ledger.cancel(id));
        break;
      case "close":
        if (args.length !== 2) break;
        ledger.close(id);
        return print({ caseId: id, closed: true });
      case "reflect":
        if (args.length === 2) return print(ledger.reflect(json(id)));
        break;
      case "respond":
        if (args.length !== 4 || !reason.trim() || (option !== "accept" && option !== "ignore")) break;
        ledger.respond(id, option, reason);
        return print({ decisionId: id, choice: option });
      case "earnings":
        if (args.length === 3) return print(ledger.earnings(json(id), snapshot(json(option), root)));
        break;
    }
    throw new Error(usage);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    ledger?.db.close();
  }
}

if (import.meta.main) process.exitCode = await runAtw(process.argv.slice(2), process.cwd());
