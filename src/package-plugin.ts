import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  copyFileSync,
  constants,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// For web, bind the package to the actual private connection registered in ChatGPT.
const [outputArg, flag, appId, ...extra] = process.argv.slice(2);
if (
  extra.length ||
  ((flag || appId) &&
    (flag !== "--app" ||
      !appId ||
      !/^(asdk_app_|connector_|templated_apps_)[A-Za-z0-9][A-Za-z0-9_-]*$/.test(
        appId,
      )))
)
  throw new Error("Use plugin:package -- OUTPUT.zip [--app VERIFIED_APP_ID]");
const output = resolve(outputArg || "dist/taskgraph-missions.zip");
if (!output.endsWith(".zip") || existsSync(output))
  throw new Error("Choose a new .zip output path");
const temp = mkdtempSync(join(tmpdir(), "taskgraph-package-"));
try {
  const source = resolve(import.meta.dirname, "../plugin/taskgraph-missions");
  const root = join(temp, "taskgraph-missions");
  cpSync(source, root, { recursive: true });
  if (appId) {
    const path = join(root, "plugin.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.extensions["com.openai"].apps = "./.app.json";
    writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(
      join(root, ".app.json"),
      JSON.stringify({ apps: { taskgraph: { id: appId } } }, null, 2) + "\n",
    );
    rmSync(join(root, "mcp.json"));
  }
  const zip = join(temp, "plugin.zip");
  execFileSync("zip", ["-q", "-r", zip, "taskgraph-missions"], { cwd: temp });
  execFileSync("unzip", ["-tq", zip]);
  mkdirSync(dirname(output), { recursive: true });
  copyFileSync(zip, output, constants.COPYFILE_EXCL);
  console.log(output);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
