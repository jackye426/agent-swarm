import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import type { CommandResult, Project } from "./types.ts";

export function runProjectCheck(work: string, project: Project): CommandResult {
  return isolated(work, project.check);
}

export function isolated(
  work: string,
  command: string[],
  options: { browser?: boolean; cli?: boolean; shell?:boolean; input?: string } = {},
): CommandResult {
  if (process.platform !== "linux")
    throw new Error("The local execution adapter needs Linux with bubblewrap");
  const args = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--ro-bind",
    "/usr",
    "/usr",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--ro-bind",
    process.execPath,
    "/runtime/node",
    "--ro-bind",
    realpathSync(work),
    "/app",
    "--ro-bind",
    "/dev/null",
    "/app/.git",
    "--chdir",
    "/app",
    "--dir",
    "/home/runner",
    "--setenv",
    "HOME",
    "/home/runner",
    "--setenv",
    "PATH",
    "/runtime:/usr/bin:/bin",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "PORT",
    "4319",
  ];
  for (const dir of [
    "/bin",
    "/lib",
    "/lib64",
    "/etc/fonts",
    "/etc/ld.so.cache",
  ]) {
    if (existsSync(dir)) args.push("--ro-bind", dir, dir);
  }
  if (options.cli)
    args.push(
      "--ro-bind",
      resolve(import.meta.dirname, "cli-driver.mjs"),
      "/qa/cli-driver.mjs",
    );
  if (options.browser) {
    const chromium =
      process.env.TASKGRAPH_CHROMIUM ||
      (existsSync("/usr/lib/chromium/chromium")
        ? "/usr/lib/chromium/chromium"
        : "/usr/bin/chromium");
    if (!existsSync(chromium))
      throw new Error("Chromium executable unavailable: " + chromium);
    // System Chromium wrappers locate their installation under /usr. Custom executables
    // and their companion files must also be available beneath that read-only mount.
    if (!realpathSync(chromium).startsWith("/usr/"))
      throw new Error(
        "Install Chromium beneath /usr for the isolated browser adapter",
      );
    const require = createRequire(import.meta.url);
    args.push(
      "--ro-bind",
      resolve(import.meta.dirname, "browser-driver.mjs"),
      "/qa/browser-driver.mjs",
      "--ro-bind",
      dirname(require.resolve("playwright-core/package.json")),
      "/qa/node_modules/playwright-core",
      "--setenv",
      "QA_CHROMIUM",
      chromium,
      "--setenv",
      "XDG_CONFIG_HOME",
      "/tmp/config",
      "--setenv",
      "XDG_CACHE_HOME",
      "/tmp/cache",
    );
  }
  const result = spawnSync("bwrap", [...args, "--", ...command], {
    input: options.input,
    encoding: "utf8",
    timeout: options.browser ? 60_000 : 35_000,
    killSignal: "SIGKILL",
    maxBuffer: options.browser || options.shell ? 12 * 1024 * 1024 : 512 * 1024,
    env: { PATH: process.env.PATH },
  });
  if (result.error || result.signal)
    throw new Error(
      "Sandbox command unavailable or interrupted: " +
        (result.error?.message || result.signal),
    );
  if (result.stderr.startsWith("bwrap:"))
    throw new Error(result.stderr.slice(0, 600));
  return {
    command,
    exitCode: result.status ?? 1,
    output:
      (options.browser || options.cli || options.shell) && result.status === 0
        ? result.stdout
        : (result.stdout + result.stderr).slice(-16_000),
  };
}
export function browserProbe(
  work: string,
  start: string[],
  steps: BrowserAction[],
  witness: string,
  afterReload: boolean,
): BrowserObservation {
  const proc = isolated(work, ["node", "/qa/browser-driver.mjs"], {
    browser: true,
    input: JSON.stringify({ start, steps, witness, afterReload }),
  });
  if (proc.exitCode !== 0)
    throw new Error("Browser fixture unavailable: " + proc.output.slice(-1200));
  return JSON.parse(proc.output);
}
export type BrowserAction = {
  action: "fill" | "click" | "reload";
  target: string;
  value: string;
};
export type BrowserObservation = {
  visible: boolean;
  page: string;
  actions: string[];
  error: string | null;
  screenshot: string;
};
