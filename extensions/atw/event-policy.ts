export function eventMode(env: NodeJS.ProcessEnv = process.env) {
  const mode = env.ATW_EVENTS || "off";
  if (env.COMMITTEE_WATCH === "off" || mode === "off") return "off";
  if (mode !== "resume" && mode !== "notify") return "invalid";
  if (env.ATW_WATCH && !["ledger", "resume"].includes(env.ATW_WATCH)) return "invalid";
  return env.ATW_WATCH === "ledger" ? "notify" : mode;
}
