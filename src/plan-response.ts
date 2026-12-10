import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { ZodType } from "zod";
import { planAccessToken, planResource } from "./chatgpt-auth.ts";

export type ToolCall = { id: string; name: string; arguments: string };
export type RoleMessage =
  | {
      role: "system" | "user" | "assistant";
      content: string;
    }
  | { role: "tool"; call: ToolCall; content: string };

export type ModelTool = {
  name: string;
  description: string;
  strict: boolean;
  parameters: Record<string, unknown>;
};
export function responseInput(messages: RoleMessage[]) {
  return messages.flatMap<OpenAI.Responses.ResponseInputItem>((m) =>
    m.role === "tool"
      ? [
          {
            type: "function_call",
            call_id: m.call.id,
            name: m.call.name,
            arguments: m.call.arguments,
          },
          {
            type: "function_call_output",
            call_id: m.call.id,
            output: m.content,
          },
        ]
      : [{ role: m.role, content: m.content }],
  );
}
export function chatMessages(messages: RoleMessage[]) {
  return messages.flatMap<Record<string, unknown>>((m) =>
    m.role === "tool"
      ? [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: m.call.id,
                type: "function",
                function: { name: m.call.name, arguments: m.call.arguments },
              },
            ],
          },
          { role: "tool", tool_call_id: m.call.id, content: m.content },
        ]
      : [m],
  );
}
export async function askPlan(
  model: string,
  messages: RoleMessage[],
  schema: ZodType,
  tools: ModelTool[] = [],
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
        input: responseInput(messages.slice(1)),
        text: { format: zodTextFormat(schema, "mission_response") },
        ...(tools.length
          ? {
              tools: tools.map((tool) => ({
                type: "function" as const,
                ...tool,
              })),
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
          ? [{ id: item.call_id, name: item.name, arguments: item.arguments }]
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
