import { posix } from "node:path";
import { Script } from "node:vm";
import { z } from "zod";
import type { TestFixture } from "./types.ts";

const binding = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/);
const expression = z.string().min(1);

export function nodeTestSchema(paths: string[], modules: string[]) {
  return z.object({
    path: z.enum(paths),
    title: z.string().min(1),
    imports: z
      .array(
        z.object({ module: z.enum(modules), names: z.array(binding).min(1) }),
      )
      .min(1),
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
