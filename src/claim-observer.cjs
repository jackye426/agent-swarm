// Executed inside the review sandbox. Only the selected source records arrive on stdin.
const { readFileSync } = require("node:fs");
const { Script } = require("node:vm");
const { data, compute } = JSON.parse(readFileSync(0, "utf8"));
const accessed = new Set();
const sources = new Proxy(data, {
  get(target, key) {
    accessed.add(key);
    return target[key];
  },
});

let script;
try {
  script = new Script(compute);
} catch (error) {
  if (!(error instanceof SyntaxError)) throw error;
  script = new Script("(function(sources){\n" + compute + "\n})(sources)");
}
const value = script.runInNewContext({ sources }, { timeout: 5000 });
if (
  !["string", "number", "boolean"].includes(typeof value) ||
  (typeof value === "number" && !Number.isFinite(value))
) {
  throw Error(
    "The measurement must return a finite number, string or boolean.",
  );
}
if (Object.keys(data).some((key) => !accessed.has(key))) {
  throw Error("The measurement did not read each named source.");
}
process.stdout.write(JSON.stringify({ value }));
