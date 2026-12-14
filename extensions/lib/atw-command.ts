import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerAtwCommand(
  pi: ExtensionAPI,
  name: string,
  command: Parameters<ExtensionAPI["registerCommand"]>[1],
  alias = name,
) {
  const canonical = `atw:${name}`;
  pi.registerCommand(canonical, command);
  pi.registerCommand(alias, { ...command, description: `/${canonical} 的兼容别名` });
}

export function completeArgs(values: readonly string[], label = (value: string) => value.trim()) {
  return (prefix: string) => {
    if (values.includes(prefix)) return [];
    return values.filter(value => value.startsWith(prefix)).map(value => ({ value, label: label(value) }));
  };
}
