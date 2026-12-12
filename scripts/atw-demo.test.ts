import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function runDemo(checkout: string): string {
  const justfile = fileURLToPath(new URL("../justfile", import.meta.url));
  const args = ["--no-dotenv", "--justfile", justfile, "--working-directory", checkout, "atw-demo"];
  const result = spawnSync("just", args, {
    cwd: checkout,
    encoding: "utf8",
    env: { PATH: process.env.PATH, COMMITTEE_VOICE: "off", COMMITTEE_NOTIFY: "off" },
    timeout: 5_000,
  });
  if (result.status !== 0) throw new Error(`atw-demo failed: ${result.error?.message ?? result.stderr}`);
  return result.stdout;
}

function expectOneResearchAndDecision(store: string) {
  const db = new Database(join(store, "atw-simulation.sqlite"), { readonly: true });
  try {
    expect(db.query("SELECT signal_id FROM simulated_research").all()).toHaveLength(1);
    expect(db.query("SELECT signal_id FROM simulated_runs WHERE outcome IS NOT NULL").all()).toHaveLength(1);
  } finally {
    db.close();
  }
}

test("just atw-demo generates a simulated decision once and reuses it on a second run", () => {
  const checkout = mkdtempSync(join(tmpdir(), "atw-demo-test-"));
  try {
    // Run the real recipe with its own checkout and no credentials or existing demo state.
    for (const file of ["scripts/atw-demo.ts", "extensions/atw-simulation.ts"]) {
      const destination = join(checkout, file);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(new URL(`../${file}`, import.meta.url), destination);
    }
    const store = join(realpathSync(checkout), ".atw-demo");
    const first = runDemo(checkout);
    expect(first).toContain("已生成模拟决议");
    expect(first).toContain("模拟决议：不执行任何操作（no-action）");
    expect(first).toContain(`演示存储：${store}`);
    expectOneResearchAndDecision(store);

    const second = runDemo(checkout);
    expect(second).toContain("复用已有结果");
    expect(second).not.toContain("已生成模拟决议");
    expect(second).toContain("模拟决议：不执行任何操作（no-action）");
    expect(second).toContain(`演示存储：${store}`);
    expectOneResearchAndDecision(store);
    expect(readdirSync(checkout).sort()).toEqual([".atw-demo", "extensions", "scripts"]);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
