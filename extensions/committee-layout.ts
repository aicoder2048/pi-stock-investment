import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const layouts = [1, 2, 3, 4, "active", "off"] as const;
export type GridLayout = typeof layouts[number];
export const defaultLayout: GridLayout = 2;

export function readLayout(root: string): GridLayout {
  try {
    const setting = JSON.parse(readFileSync(join(root, ".atw-ui.json"), "utf8"))?.expertsGrid;
    return layouts.find(value => value === setting) ?? defaultLayout;
  } catch {
    return defaultLayout;
  }
}

export function saveLayout(root: string, expertsGrid: GridLayout): void {
  const path = join(root, ".atw-ui.json");
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify({ expertsGrid }) + "\n", { flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
