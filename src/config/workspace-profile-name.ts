// Shared by discovery and the pre-discovery directory guard. Keep the latter
// independent of configuration loading, SSH and the full schema bundle.
export const bindingNamePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UNNAMED_PROFILE_FILE = ".ssh-mcp-workspace.json";
const NAMED_PROFILE_PATTERN = /^\.ssh-mcp-workspace\.(.+)\.json$/;

export function matchProfileFile(name: string): { named: boolean; suffix?: string } | undefined {
  if (name === UNNAMED_PROFILE_FILE) return { named: false };
  const match = NAMED_PROFILE_PATTERN.exec(name);
  if (!match || !bindingNamePattern.test(match[1])) return undefined;
  return { named: true, suffix: match[1] };
}
