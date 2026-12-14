import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectResearch } from "./ask";
import { marketFocus } from "./intent";
import { researchServices, type ResearchServices } from "./research";

type Snapshot = Awaited<ReturnType<typeof collectResearch>>;
type Request = { question: string; caseId?: string; plan?: unknown; local?: boolean };

function directory(root: string, create: boolean) {
  let path = root;
  for (const component of [".atw-review", "contexts"]) {
    path = join(path, component);
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory()) throw Error("研究上下文目录无效。");
  }
  return path;
}

function digest(body: string | Buffer) {
  return createHash("sha256").update(body).digest("hex");
}

export function loadContext(root: string, id: string): Snapshot {
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw Error("研究上下文编号无效。");
  const file = join(directory(root, false), id + ".json");
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw Error("研究上下文文件或权限无效。");
  const body = readFileSync(file);
  if (digest(body) !== id) throw Error("研究上下文校验失败，请重新收集资料。");
  return JSON.parse(body.toString("utf8"));
}

export async function createContext(root: string, request: Request, now = Date.now(), services: ResearchServices = researchServices) {
  const snapshot = await collectResearch(root, { ...request, automatic: !request.local }, now, services, "context");
  if (marketFocus(snapshot.brief.question).event && !snapshot.topics.includes("event")) snapshot.topics.push("event");
  const body = JSON.stringify(snapshot);
  const contextId = digest(body);
  const dir = directory(root, true);
  const temp = join(dir, randomUUID() + ".tmp");
  writeFileSync(temp, body, { flag: "wx", mode: 0o600 });
  try {
    linkSync(temp, join(dir, contextId + ".json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    loadContext(root, contextId);
  } finally {
    unlinkSync(temp);
  }
  const { brief, daily, feedback } = snapshot;
  const { symbol, question, created, steps, manager } = brief;
  return {
    contextId,
    topics: snapshot.topics,
    symbol,
    question,
    created,
    steps,
    daily,
    priceQuality: manager!.priceQuality,
    sources: manager!.sources,
    checks: manager!.checks,
    gaps: manager!.gaps,
    conflicts: manager!.conflicts,
    pastChecks: feedback.map((f) => f.check),
  };
}
