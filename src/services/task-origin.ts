import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import type { WorkspaceConfig } from "../config/workspace.js";

/** Local only. sessionId remains the original host value, never a display alias. */
export interface TaskOrigin {
  host: "zcode" | "codex";
  environmentId: string;
  bindingKey: string;
}

async function directoryKey(path: string, binding = ""): Promise<string> {
  if (!isAbsolute(path)) throw new Error("Origin requires an absolute directory");
  const canonical = await realpath(path);
  const info = await stat(canonical, { bigint: true });
  if (!info.isDirectory()) throw new Error("Origin requires a directory");
  return createHash("sha256").update(JSON.stringify([
    process.platform === "win32" ? canonical.toLowerCase() : canonical,
    String(info.dev), String(info.ino), binding,
  ])).digest("hex");
}

export function codexEnvironmentId(home: string): Promise<string> {
  return directoryKey(home);
}

/** ZCode has one extension namespace per user/state root. Codex additionally
 * partitions by the trusted host home, never the MCP process cwd or PID. */
export async function taskOriginFor(
  config: WorkspaceConfig, host: TaskOrigin["host"], codexHome?: string,
): Promise<TaskOrigin> {
  if (!config.clients.includes(host)) throw new Error("Host is not enabled on this binding");
  return {
    host,
    environmentId: host === "zcode" ? "zcode-user" : await codexEnvironmentId(codexHome ?? ""),
    bindingKey: await directoryKey(dirname(config.profilePath), config.identity),
  };
}

export async function originMatchesBinding(origin: TaskOrigin | undefined, config: WorkspaceConfig): Promise<boolean> {
  return !origin || (config.clients.includes(origin.host)
    && origin.bindingKey === await directoryKey(dirname(config.profilePath), config.identity));
}

const KEY = /^[a-f0-9]{64}$/;
export function isTaskOrigin(value: unknown): value is TaskOrigin {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const { host, environmentId, bindingKey } = value as Partial<TaskOrigin>;
  return typeof bindingKey === "string" && KEY.test(bindingKey)
    && (host === "zcode" ? environmentId === "zcode-user"
      : host === "codex" && typeof environmentId === "string" && KEY.test(environmentId));
}

export function sameOrigin(a?: TaskOrigin, b?: TaskOrigin): boolean {
  return a === b || (!!a && !!b && a.host === b.host && a.environmentId === b.environmentId && a.bindingKey === b.bindingKey);
}

export type LegacyZcodeCheck = (item: { jobId: string; wakeEligible?: boolean }) => Promise<boolean>;

/** Never use a legacy wake flag as authority over an origin-bearing result. */
export async function matchesTaskOrigin(
  item: { jobId: string; origin?: TaskOrigin; wakeEligible?: boolean }, origin?: TaskOrigin, legacyZcode?: LegacyZcodeCheck,
): Promise<boolean> {
  if (item.origin || !legacyZcode) return sameOrigin(item.origin, origin);
  return (!origin || origin.host === "zcode") && legacyZcode(item);
}

/** Only unscoped administration may span all origins. Legacy session queries
 * stay in the legacy partition and cannot guess an upgraded task's owner. */
export function originInScope(origin: TaskOrigin | undefined, scope: { sessionId?: string; origin?: TaskOrigin }): boolean {
  return (scope.sessionId === undefined && scope.origin === undefined) || sameOrigin(origin, scope.origin);
}
