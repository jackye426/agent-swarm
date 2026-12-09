import { posix } from "node:path";
import { Script } from "node:vm";
import { z } from "zod";
import { isolated } from "./sandbox.ts";
import { scopedFileLimit } from "./git.ts";
import type { TestFixture } from "./types.ts";

const binding = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/);
const expression = z.string().min(1);

export function nodeTestSchema(
  paths: string[],
  modules: string[],
  cli = false,
) {
  return z.object({
    path: z.enum(paths),
    title: z.string().min(1),
    imports: z
      .array(
        z.object({ module: z.enum(modules), names: z.array(binding).min(1) }),
      )
      .min(cli ? 0 : 1),
    setup: z.array(z.object({ name: binding, expression })),
    assertions: z
      .array(
        z.object({
          actualExpression: expression,
          expectedExpression: expression,
        }),
      )
      .min(1),
  });
}

const scalar = { boolean: z.boolean(), number: z.number(), string: z.string() };

export function observeFixture(work: string, fixture: TestFixture) {
  const marker = "TASKGRAPH_FIXTURE_RESULT ";
  const script = `import { observe } from ${JSON.stringify("./" + fixture.module)};
    console.log(${JSON.stringify("\n" + marker)} + JSON.stringify(await observe()));`;
  const result = isolated(work, ["node", "--input-type=module", "-e", script]);
  const line = result.output.split("\n").findLast((s) => s.startsWith(marker));
  if (result.exitCode || !line)
    throw new Error(
      "Could not observe the corrective fixture: " + result.output.slice(-1000),
    );
  const observed = z
    .object({ inputs: z.record(z.string(), z.unknown()).optional() })
    .catchall(z.unknown())
    .parse(JSON.parse(line.slice(marker.length)));
  return Object.keys(fixture.observations).map((field) => ({
    field,
    inputs: observed.inputs?.[field],
    actual: observed[field],
  }));
}

export function fixtureTestSchema(paths: string[], fixture: TestFixture) {
  const fields = Object.fromEntries(
    Object.entries(fixture.observations).map(([key, type]) => [
      key,
      scalar[type],
    ]),
  );
  return z
    .object({
      path: z.enum(paths),
      title: z.string().min(1),
      expected: z.object(fields).strict(),
    })
    .strict();
}

export function testFromFixture(
  fixture: TestFixture,
  test: z.infer<ReturnType<typeof fixtureTestSchema>>,
): z.infer<ReturnType<typeof nodeTestSchema>> {
  return {
    path: test.path,
    title: test.title,
    imports: [{ module: fixture.module, names: ["observe"] }],
    setup: [{ name: "observed", expression: "await observe()" }],
    assertions: Object.entries(test.expected).map(([key, value]) => ({
      actualExpression: "observed[" + JSON.stringify(key) + "]",
      expectedExpression: JSON.stringify(value),
    })),
  };
}

export function appendNodeTest(
  existing: string,
  test: z.infer<ReturnType<typeof nodeTestSchema>>,
) {
  function checked(source: string) {
    const wrapped = "(" + source + "\n)";
    try {
      // Parse without executing. Each tool argument denotes one expression.
      new Script("async () => " + wrapped);
    } catch {
      throw new SyntaxError(
        "Expected a single JavaScript expression: " + source.slice(0, 300),
      );
    }
    return "(" + source + ")";
  }
  const imports = test.imports.map(({ module, names }) => {
    const relative = posix.relative(posix.dirname(test.path), module);
    const specifier = relative.startsWith(".") ? relative : "./" + relative;
    return (
      "  const { " +
      names.join(", ") +
      " } = await import(" +
      JSON.stringify(specifier) +
      ");"
    );
  });
  // A local scope lets each new case use native Node bindings without changing earlier tests.
  const block = [
    "{",
    '  const { test } = await import("node:test");',
    '  const { default: assert } = await import("node:assert/strict");',
    ...imports,
    "",
    "  test(" + JSON.stringify(test.title) + ", async () => {",
    ...test.setup.map(
      ({ name, expression }) =>
        "    const " + name + " = " + checked(expression) + ";",
    ),
    ...test.assertions.map(
      ({ actualExpression, expectedExpression }) =>
        "    assert.deepStrictEqual(" +
        checked(actualExpression) +
        ", " +
        checked(expectedExpression) +
        ");",
    ),
    "  });",
    "}",
  ].join("\n");
  return (existing ? existing.trimEnd() + "\n\n" : "") + block + "\n";
}

export class TestCapacityError extends RangeError {}

export function placeNodeTests(
  existing: Record<string, string>,
  tests: z.infer<ReturnType<typeof nodeTestSchema>>[],
  spill: string[],
) {
  const edits = new Map<string, string>();
  for (const test of tests) {
    let placed = false;
    for (const path of new Set([test.path, ...spill])) {
      const content = appendNodeTest(edits.get(path) ?? existing[path], {
        ...test,
        path,
      });
      if (Buffer.byteLength(content) > scopedFileLimit) continue;
      edits.set(path, content);
      placed = true;
      break;
    }
    if (!placed)
      throw new TestCapacityError(
        "The generated tests exceed the available approved files. Shorten fixtures and reuse setup.",
      );
  }
  return edits;
}

// Only setup belonging to a saved, unaccepted test can be amended on retry.
export function repairTestSetup(
  accepted: string,
  saved: string,
  before: string,
  after: string,
) {
  const prefix = accepted.trimEnd();
  if (!saved.startsWith(prefix))
    throw new RangeError("Saved tests do not extend the accepted suite");
  const appended = saved.slice(prefix.length);
  const pos = appended.indexOf(before);
  const setups = [
    ...appended.matchAll(
      /^  test\([^\n]*async \(\) => \{\n([\s\S]*?)^    assert\.deepStrictEqual\(/gm,
    ),
  ];
  if (
    !before ||
    pos < 0 ||
    pos !== appended.lastIndexOf(before) ||
    !setups.some((m) => {
      const end = m.index! + m[0].length - "    assert.deepStrictEqual(".length;
      return pos >= end - m[1].length && pos + before.length <= end;
    })
  )
    throw new RangeError(
      "Retry fixture edits require a unique match inside newly added test setup",
    );
  return (
    prefix +
    appended.slice(0, pos) +
    after +
    appended.slice(pos + before.length)
  );
}
