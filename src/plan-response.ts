import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { ZodType } from "zod";
import { planAccessToken, planResource } from "./chatgpt-auth.ts";

export type RoleMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export async function askPlan(
  model: string,
  messages: RoleMessage[],
  schema: ZodType,
  tool?: {
    name: string;
    description: string;
    strict: boolean;
    parameters: Record<string, unknown>;
  },
) {
  const token = await planAccessToken();
  const client = new OpenAI({
    apiKey: token,
    baseURL: planResource,
    maxRetries: 0,
    timeout: 240_000,
    fetchOptions: { redirect: "error" },
  });
  // Every dispatch supplies its own role history. The plan grant supports stateless streaming.
  try {
    const stream = await client.responses.create(
      {
        model,
        stream: true,
        store: false,
        instructions: messages[0].content,
        input: messages.slice(1).map((m) => ({
          role: m.role as "user" | "assistant",
          content: m.content,
        })),
        text: { format: zodTextFormat(schema, "mission_response") },
        ...(tool
          ? {
              tools: [{ type: "function" as const, ...tool }],
              parallel_tool_calls: false,
            }
          : {}),
      },
      { signal: AbortSignal.timeout(240_000) },
    );
    let streamed = "";
    for await (const event of stream) {
      if (event.type === "response.failed")
        throw failure(event.response.error?.code);
      if (event.type === "response.incomplete") throw failure("incomplete");
      if (event.type === "error") throw failure(event.code);
      if (event.type === "response.output_text.delta") streamed += event.delta;
      if (event.type !== "response.completed") continue;
      const reply =
        event.response.output
          .flatMap((item) => (item.type === "message" ? item.content : []))
          .flatMap((part) => (part.type === "output_text" ? [part.text] : []))
          .join("") || streamed;
      const calls = event.response.output.flatMap((item) =>
        item.type === "function_call"
          ? [{ name: item.name, arguments: item.arguments }]
          : [],
      );
      if (!reply && !calls.length) throw failure("empty_output");
      return {
        content: reply,
        calls,
        usage: event.response.usage ?? null,
        finish: "completed",
      };
    }
  } catch (e) {
    if (e instanceof OpenAI.APIError) throw failure(e.code, e.status);
    throw e;
  }
  throw failure("interrupted_stream");
}
function failure(code?: string | null, status?: number) {
  const detail =
    code && /^[a-z0-9_]{1,80}$/.test(code) ? code : "request_failed";
  return new Error(
    "ChatGPT plan " + detail + (status ? " (HTTP " + status + ")" : ""),
  );
}
