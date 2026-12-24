/**
 * Function-calling conversations on the OpenAI-compatible endpoint.
 *
 * A conversation with tools travels through the governed pipeline as one canonical JSON
 * string, so it passes the same single path as a text prompt. Text detectors miss content
 * that JSON escapes (an injection phrase split by "\n") and redacting raw JSON can break it,
 * so it is inspected and redacted value by value with the governed tool-call helpers.
 *
 * NEXORA never runs these functions: the model's request is returned to the calling app.
 */
import { z } from "zod";
import { INJECTION_CATEGORIES, maskPreview, redactVerified, type Detection } from "./dlp";
import {
  inspectWithFingerprints,
  matchFingerprints,
  type FingerprintSet,
} from "./dlp-fingerprints";
import { canonicalJson, redactToolData, toolTexts } from "./tool-policy";

const functionName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const callId = z.string().min(1).max(128);

export const toolCall = z.object({
  id: callId,
  name: functionName,
  arguments: z.record(z.string(), z.unknown()),
});

export const toolChat = z.object({
  messages: z
    .array(
      z.discriminatedUnion("role", [
        z.object({ role: z.literal("system"), content: z.string() }),
        z.object({ role: z.literal("user"), content: z.string() }),
        z.object({
          role: z.literal("assistant"),
          content: z.string(),
          tool_calls: z.array(toolCall),
        }),
        z.object({ role: z.literal("tool"), tool_call_id: callId, content: z.string() }),
      ]),
    )
    .min(1),
  tools: z.array(
    z.object({
      name: functionName,
      description: z.string(),
      parameters: z.record(z.string(), z.unknown()),
      strict: z.boolean(),
    }),
  ),
  tool_choice: z.union([z.enum(["auto", "none", "required"]), z.object({ name: functionName })]),
});
export type ToolChat = z.infer<typeof toolChat>;

/** What a model answers in a tool conversation: text, function requests, or both. */
export const toolAnswer = z.object({ content: z.string(), tool_calls: z.array(toolCall) });
export type ToolAnswer = z.infer<typeof toolAnswer>;

export type Review = {
  detections: Detection[];
  /** The text with every redactable value replaced; empty for a structured text left unclean. */
  redacted: string;
  /** False when anything sensitive is still detectable: the caller must fail closed. */
  clean: boolean;
  preview(limit: number): string;
};

/** Inspects and redacts one governed text; `structured` marks a tool conversation or answer. */
export async function reviewText(
  text: string,
  structured: boolean,
  fingerprints: FingerprintSet | null,
): Promise<Review> {
  if (!structured) {
    const detections = await inspectWithFingerprints(text, fingerprints);
    const { text: redacted, clean } = redactVerified(text, detections);
    return {
      detections,
      redacted,
      clean: clean && (await matchFingerprints(redacted, fingerprints)).length === 0,
      preview: (limit) => maskPreview(text, detections, limit),
    };
  }
  const inspectAll = async (value: unknown) => {
    const found: Detection[] = [];
    // The last text is the whole JSON: it adds only what no single value showed.
    const texts = toolTexts(value);
    for (const [i, t] of texts.entries())
      for (const d of await inspectWithFingerprints(t, fingerprints))
        if (i < texts.length - 1 || !found.some((f) => f.category === d.category)) found.push(d);
    return found;
  };
  const value: unknown = JSON.parse(text);
  const detections = await inspectAll(value);
  const safe = detections.length ? redactToolData(value) : value;
  const clean =
    !detections.length ||
    (await inspectAll(safe)).every((d) => INJECTION_CATEGORIES.includes(d.category));
  // Registered values are matched but not rewritten by redactToolData. Whatever is left is
  // dropped, so it can be neither forwarded nor stored (for example in an approval).
  const redacted = clean ? canonicalJson(safe) : "";
  return {
    detections,
    redacted,
    clean,
    preview: (limit) =>
      clean ? redacted.slice(0, limit) : "[preview withheld: redaction incomplete]",
  };
}

/** Text shared by consecutive same-role turns goes in one message, as both APIs require. */
function mergeTurns<T>(turns: Array<{ role: string; parts: T[] }>) {
  const merged: Array<{ role: string; parts: T[] }> = [];
  for (const turn of turns) {
    const last = merged[merged.length - 1];
    if (last?.role === turn.role) last.parts.push(...turn.parts);
    else merged.push({ role: turn.role, parts: [...turn.parts] });
  }
  return merged;
}

const systemText = (chat: ToolChat, base: string) =>
  [base, ...chat.messages.filter((m) => m.role === "system").map((m) => m.content)].join("\n\n");

export function openAiToolBody(chat: ToolChat, system: string) {
  return {
    instructions: systemText(chat, system),
    input: chat.messages.flatMap((m): unknown[] => {
      if (m.role === "system") return [];
      if (m.role === "user") return [{ role: "user", content: m.content }];
      if (m.role === "tool")
        return [{ type: "function_call_output", call_id: m.tool_call_id, output: m.content }];
      return [
        ...(m.content ? [{ role: "assistant", content: m.content }] : []),
        ...m.tool_calls.map((c) => ({
          type: "function_call",
          call_id: c.id,
          name: c.name,
          arguments: JSON.stringify(c.arguments),
        })),
      ];
    }),
    ...(chat.tools.length
      ? {
          tools: chat.tools.map((t) => ({ type: "function", ...t })),
          tool_choice:
            typeof chat.tool_choice === "string"
              ? chat.tool_choice
              : { type: "function", name: chat.tool_choice.name },
        }
      : {}),
  };
}

export function anthropicToolBody(chat: ToolChat, system: string) {
  const turns = chat.messages.flatMap((m): Array<{ role: string; parts: unknown[] }> => {
    if (m.role === "system") return [];
    if (m.role === "tool")
      return [
        {
          role: "user",
          parts: [{ type: "tool_result", tool_use_id: m.tool_call_id, content: m.content }],
        },
      ];
    const text = m.content ? [{ type: "text", text: m.content }] : [];
    if (m.role === "user") return [{ role: "user", parts: text }];
    return [
      {
        role: "assistant",
        parts: [
          ...text,
          ...m.tool_calls.map((c) => ({
            type: "tool_use",
            id: c.id,
            name: c.name,
            input: c.arguments,
          })),
        ],
      },
    ];
  });
  const choice = chat.tool_choice;
  return {
    system: systemText(chat, system),
    messages: mergeTurns(turns).map((t) => ({ role: t.role, content: t.parts })),
    ...(chat.tools.length
      ? {
          tools: chat.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          })),
          tool_choice:
            typeof choice === "string"
              ? { type: choice === "required" ? "any" : choice }
              : { type: "tool", name: choice.name },
        }
      : {}),
  };
}

export function googleToolBody(chat: ToolChat, system: string) {
  // Gemini identifies a result by function name, OpenAI by call id.
  const names = new Map<string, string>();
  for (const m of chat.messages)
    if (m.role === "assistant") for (const c of m.tool_calls) names.set(c.id, c.name);
  const turns = chat.messages.flatMap((m): Array<{ role: string; parts: unknown[] }> => {
    if (m.role === "system") return [];
    if (m.role === "tool")
      return [
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: names.get(m.tool_call_id) ?? m.tool_call_id,
                response: { result: m.content },
              },
            },
          ],
        },
      ];
    const text = m.content ? [{ text: m.content }] : [];
    if (m.role === "user") return [{ role: "user", parts: text }];
    return [
      {
        role: "model",
        parts: [
          ...text,
          // Gemini 3 wants its opaque signature back on each call. It cannot be inspected and
          // OpenAI clients drop it, so Google's documented skip value is sent instead.
          ...m.tool_calls.map((c) => ({
            functionCall: { name: c.name, args: c.arguments },
            thoughtSignature: "skip_thought_signature_validator",
          })),
        ],
      },
    ];
  });
  const choice = chat.tool_choice;
  return {
    systemInstruction: { parts: [{ text: systemText(chat, system) }] },
    contents: mergeTurns(turns),
    ...(chat.tools.length
      ? {
          tools: [
            {
              functionDeclarations: chat.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parametersJsonSchema: t.parameters,
              })),
            },
          ],
          toolConfig: {
            functionCallingConfig:
              typeof choice === "string"
                ? { mode: { auto: "AUTO", none: "NONE", required: "ANY" }[choice] }
                : { mode: "ANY", allowedFunctionNames: [choice.name] },
          },
        }
      : {}),
  };
}

/** The function requests in a native provider response. Throws when one is malformed. */
export function parseToolCalls(json: any): ToolAnswer["tool_calls"] {
  const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
  const calls = [
    ...list(json?.output)
      .filter((i) => i?.type === "function_call")
      .map((i) => ({ id: i.call_id, name: i.name, arguments: JSON.parse(i.arguments || "{}") })),
    ...list(json?.content)
      .filter((p) => p?.type === "tool_use")
      .map((p) => ({ id: p.id, name: p.name, arguments: p.input ?? {} })),
    ...list(json?.candidates?.[0]?.content?.parts)
      .filter((p) => p?.functionCall)
      .map((p) => ({
        id: `call_${crypto.randomUUID().replaceAll("-", "")}`,
        name: p.functionCall.name,
        arguments: p.functionCall.args ?? {},
      })),
  ];
  toolTexts(calls); // Throws when nested too deeply to inspect.
  return z.array(toolCall).parse(calls);
}
