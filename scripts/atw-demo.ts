import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runAtwSimulation } from "../extensions/atw-simulation";

const signal = { id: "atw-demo-signal", scenario: "fixed offline demonstration" };
const store = fileURLToPath(new URL("../.atw-demo", import.meta.url));
mkdirSync(store, { recursive: true });
const result = runAtwSimulation(store, signal);
if (result.status !== "completed") throw new Error("ATW 离线演示未完成");

console.log("ATW 离线演示：固定信号 → 模拟研究记录 → 模拟决议");
console.log(`固定信号：${result.decision.signalId}`);
console.log(result.stepsCompleted.includes("decision") ? "已生成模拟决议" : "复用已有结果");
console.log(`模拟决议：不执行任何操作（${result.decision.outcome}）`);
console.log(`演示存储：${store}`);
