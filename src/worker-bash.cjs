// Runs inside the network-isolated sandbox. /app is the observed checkout.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");
async function run() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const {
    command,
    allowed,
    head,
    snapshot: packedBase,
  } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const cwd = fs.mkdtempSync("/tmp/work-");
  fs.cpSync("/app", cwd, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (p) => p !== "/app/.git" && p !== "/app/node_modules",
  });
  if (fs.existsSync("/app/node_modules"))
    fs.symlinkSync("/app/node_modules", path.join(cwd, "node_modules"));
  const git = (args, input) =>
    execFileSync("git", ["--literal-pathspecs", "-C", cwd, ...args], {
      input,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
  function snapshot(root, p) {
    let current = root;
    for (const part of p.split("/")) {
      current = path.join(current, part);
      const st = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!st) return null;
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()))
        throw Error("Unsupported edit: " + p);
    }
    return fs.readFileSync(current).toString("base64");
  }
  // Recreate the real base commit without exposing the host's .git directory.
  git(["init", "-q"]);
  git(["index-pack", "--stdin"], Buffer.from(packedBase, "base64"));
  fs.writeFileSync(path.join(cwd, ".git/shallow"), head + "\n");
  git(["update-ref", "HEAD", head]);
  git(["read-tree", head]);
  const res = spawnSync("bash", ["-c", command], {
    cwd,
    env: { ...process.env, PWD: cwd, TMPDIR: "/tmp" },
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
    killSignal: "SIGKILL",
  });
  const changes = [];
  for (const p of allowed) {
    const content = snapshot(cwd, p);
    if (content !== snapshot("/app", p)) changes.push({ path: p, content });
  }
  const output = [res.stdout, res.stderr, res.error?.message]
    .filter(Boolean)
    .join("\n")
    .slice(-24000);
  process.stdout.write(
    JSON.stringify({ exitCode: res.status ?? 1, output, changes }),
  );
}
run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
