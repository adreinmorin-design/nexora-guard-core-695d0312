/**
 * OpenAI-compatible surface (`/v1/chat/completions`, `/v1/models`).
 *
 * This is an adapter only. Authentication, admission (replay and rate limit),
 * capability checks, intent, governed execution, DLP, injection checks,
 * policy, approvals, budget reservation, provider dispatch, response
 * inspection, settlement and audit are the exact `/api/agent` `kind:"model"`
 * path: agentBearer -> authenticateAgent (claim) -> runAgentOperation.
 */
import { z } from "zod";
import { agentBearer } from "./agent-credentials";
import { agentTaskInput, readLimitedJson, RequestBodyTooLargeError } from "./agent-input";
import {
  authenticateAgent,
  GovernedDenialError,
  listAgentModels,
  runAgentOperation,
} from "./agents.server";
import type { GatewayOutcome } from "./pipeline";
import { toolAnswer, toolChat, type ToolAnswer } from "./tool-chat";
import { canonicalJson, toolTexts } from "./tool-policy";
import { modelKeyVendor } from "./vendors";

const MAX_PROMPT_CHARS = 20000;

const textPart = z.object({ type: z.literal("text"), text: z.string().max(MAX_PROMPT_CHARS) });

const message = z
  .object({
    role: z.enum(["system", "developer", "user", "assistant", "tool"]),
    content: z
      .union([z.string().max(MAX_PROMPT_CHARS), z.array(textPart).min(1).max(64)])
      .nullable()
      .optional(),
    name: z.string().max(64).optional(),
    tool_calls: z
      .array(
        z.object({
          id: z.string(),
          type: z.literal("function"),
          function: z.object({ name: z.string(), arguments: z.string() }),
        }),
      )
      .min(1)
      .max(64)
      .optional(),
    tool_call_id: z.string().optional(),
  })
  .superRefine((m, ctx) => {
    const wrong = (field: string) =>
      ctx.addIssue({ code: "custom", path: [field], message: "Invalid for this role." });
    if (m.tool_calls && m.role !== "assistant") wrong("tool_calls");
    if ((m.tool_call_id !== undefined) !== (m.role === "tool")) wrong("tool_call_id");
    if (m.content == null && !m.tool_calls) wrong("content");
  });

const functionTool = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string(),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().nullable().optional(),
  }),
});

/** Vendors whose adapters carry structured tool conversations. */
const TOOL_VENDORS = ["openai", "anthropic", "google", "gemini"];

// The older function-calling fields; `tools` replaced them.
const UNSUPPORTED_FIELDS = ["functions", "function_call"] as const;
// Output-shaping options NEXORA cannot honour are rejected rather than silently ignored.
const UNSUPPORTED_OUTPUT_FIELDS = ["response_format", "logprobs", "top_logprobs"] as const;

export const chatCompletionBody = z
  .object({
    model: z.string().min(1).max(200),
    messages: z.array(message).min(1).max(256),
    tools: z.array(functionTool).min(1).max(128).optional(),
    tool_choice: z
      .union([
        z.enum(["auto", "none", "required"]),
        z.object({ type: z.literal("function"), function: z.object({ name: z.string() }) }),
      ])
      .optional(),
    max_tokens: z.number().int().positive().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    user: z.string().max(256).optional(),
    stream: z.boolean().nullable().optional(),
    stream_options: z.object({ include_usage: z.boolean().optional() }).nullable().optional(),
    n: z.literal(1).nullable().optional(),
  })
  .passthrough();

export type ChatMessage = z.infer<typeof message>;

function messageText(content: ChatMessage["content"]): string {
  if (content == null) return "";
  return typeof content === "string" ? content : content.map((part) => part.text).join("\n");
}

/**
 * Deterministic flattening into the pipeline's single prompt. Every role,
 * every message `name` and every content part is included, and all messages
 * are inspected as one text, so DLP, secret and injection inspection see all
 * supplied text (a value split across messages or parts is joined by the
 * detectors). The flattened text is exactly what is forwarded.
 */
export function flattenMessages(messages: ChatMessage[]): string {
  return messages
    .map((m) => `[${m.role}${m.name ? ` name=${m.name}` : ""}]\n${messageText(m.content)}`)
    .join("\n\n");
}

type ChatBody = z.infer<typeof chatCompletionBody>;

/** True when the request needs a structured conversation instead of flattened text. */
const usesTools = (body: ChatBody) =>
  body.tools !== undefined ||
  body.tool_choice !== undefined ||
  body.messages.some((m) => m.role === "tool" || m.tool_calls);

/**
 * The conversation as one canonical JSON string: everything that will be forwarded, and
 * nothing else, is what the pipeline inspects. Throws when it is not a valid conversation.
 */
export function toolConversation(body: ChatBody): string {
  const choice = body.tool_choice ?? "auto";
  const names = (body.tools ?? []).map((t) => t.function.name);
  // A forced choice that cannot be honoured is refused, never silently dropped.
  if (
    typeof choice === "string"
      ? choice === "required" && !names.length
      : !names.includes(choice.function.name)
  )
    throw new Error("tool_choice names no supplied tool");
  const chat = toolChat.parse({
    messages: body.messages.map((m) => {
      const content = (m.name ? `[name=${m.name}]\n` : "") + messageText(m.content);
      if (m.role === "tool") return { role: m.role, tool_call_id: m.tool_call_id, content };
      if (m.role !== "assistant")
        return { role: m.role === "developer" ? "system" : m.role, content };
      const tool_calls = (m.tool_calls ?? []).map((c) => ({
        id: c.id,
        name: c.function.name,
        arguments: JSON.parse(c.function.arguments || "{}"),
      }));
      return { role: m.role, content, tool_calls };
    }),
    tools: (body.tools ?? []).map(({ function: f }) => ({
      name: f.name,
      description: f.description ?? "",
      parameters: f.parameters ?? { type: "object", properties: {} },
      strict: f.strict === true,
    })),
    tool_choice: typeof choice === "string" ? choice : { name: choice.function.name },
  });
  toolTexts(chat); // Throws when nested too deeply to inspect.
  return canonicalJson(chat);
}

type ErrorBody = { message: string; type: string; code: string | null };

function json(body: unknown, status: number, extra: Record<string, string> = {}) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra },
  });
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Server-sent events in OpenAI's chunk format. The whole governed answer is already known. */
function sse(events: unknown[], status: number, extra: Record<string, string>) {
  const lines = [...events.map((e) => JSON.stringify(e)), "[DONE]"];
  return new Response(lines.map((line) => `data: ${line}\n\n`).join(""), {
    status,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

function error(status: number, err: ErrorBody, extra: Record<string, unknown> = {}, headers = {}) {
  return json({ error: { ...err, param: null }, ...extra }, status, headers);
}

const unauthorized = () =>
  error(401, {
    message: "A valid NEXORA agent credential is required: Authorization: Bearer nxr_...",
    type: "invalid_request_error",
    code: "invalid_api_key",
  });

const admissionDenied = () =>
  error(403, {
    message: "Agent admission denied: check credential, status, duplicate key and rate limit.",
    type: "permission_error",
    code: "admission_denied",
  });

const invalid = (message: string, code: string | null = null, status = 400) =>
  error(status, { message, type: "invalid_request_error", code });

function nexoraFields(outcome: GatewayOutcome & { intentId?: string; executionId?: string }) {
  return {
    request_id: outcome.requestId,
    decision: outcome.decision,
    status: outcome.status,
    policy: outcome.policy,
    redacted: outcome.decision === "REDACT",
    intent_id: outcome.intentId ?? null,
    execution_id: outcome.executionId ?? null,
    ...(outcome.approvalId ? { approval_id: outcome.approvalId } : {}),
  };
}

/**
 * Maps a governed outcome to the documented OpenAI-compatible status contract.
 * With `stream`, a completed answer is sent as chunks. The request has already run in
 * full and its response been inspected: no text is ever sent before inspection.
 */
export function mapOutcome(
  outcome: GatewayOutcome & { intentId?: string; executionId?: string },
  model: string,
  stream?: { includeUsage: boolean },
  structured = false,
): Response {
  const nexora = nexoraFields(outcome);
  const headers: Record<string, string> = { "x-nexora-decision": outcome.decision };
  if (outcome.requestId) headers["x-nexora-request-id"] = outcome.requestId;

  if (outcome.status === "completed" && outcome.output !== null) {
    let answer: ToolAnswer = { content: outcome.output, tool_calls: [] };
    if (structured) {
      const parsed = toolAnswer.safeParse(safeJson(outcome.output));
      // Redaction rewrote the answer's structure: withhold it rather than guess.
      if (!parsed.success)
        return error(
          403,
          {
            message: "Response withheld: redaction left an unusable tool call.",
            type: "policy_violation",
            code: "BLOCK",
          },
          { nexora },
          headers,
        );
      answer = parsed.data;
    }
    const toolCalls = answer.tool_calls.map((c) => ({
      id: c.id,
      type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.arguments) },
    }));
    const text = toolCalls.length && !answer.content ? null : answer.content;
    const finish = toolCalls.length ? "tool_calls" : "stop";
    const prompt = outcome.usage.inputTokens;
    const completion = outcome.usage.outputTokens;
    const usage = {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    };
    const base = {
      id: `chatcmpl-${outcome.requestId ?? outcome.executionId ?? crypto.randomUUID()}`,
      created: Math.floor(Date.now() / 1000),
      model,
    };
    if (stream) {
      const chunk = { ...base, object: "chat.completion.chunk" };
      const delta = {
        role: "assistant",
        content: text,
        ...(toolCalls.length
          ? { tool_calls: toolCalls.map((call, index) => ({ index, ...call })) }
          : {}),
      };
      return sse(
        [
          { ...chunk, choices: [{ index: 0, delta, finish_reason: null }], nexora },
          { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
          ...(stream.includeUsage ? [{ ...chunk, choices: [], usage }] : []),
        ],
        200,
        headers,
      );
    }
    return json(
      {
        ...base,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: text,
              ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: finish,
          },
        ],
        usage,
        nexora,
      },
      200,
      headers,
    );
  }
  if (outcome.status === "pending_approval") {
    const approval = {
      message:
        "Human approval is required before this request can execute. The model was not called.",
      type: "approval_required",
      code: "REQUIRE_APPROVAL",
    };
    // A streaming client reads any 2xx body as a stream, so JSON here would look like an
    // empty answer. An error event makes it raise instead.
    if (stream) return sse([{ error: { ...approval, param: null }, nexora }], 202, headers);
    return error(202, approval, { nexora }, headers);
  }
  if (outcome.status === "duplicate")
    return error(
      409,
      {
        message: "This Idempotency-Key was already processed.",
        type: "invalid_request_error",
        code: "idempotency_key_reused",
      },
      { nexora },
      headers,
    );
  if (outcome.status === "provider_error")
    return error(
      502,
      {
        message:
          "The model provider request failed. Details are recorded in NEXORA; do not retry automatically.",
        type: "provider_error",
        code: "provider_error",
      },
      { nexora },
      headers,
    );
  if (outcome.deniedBy === "budget")
    return error(
      429,
      { message: outcome.reason, type: "insufficient_quota", code: "budget_exceeded" },
      { nexora },
      headers,
    );
  return error(
    403,
    { message: outcome.reason, type: "policy_violation", code: outcome.decision },
    { nexora },
    headers,
  );
}

async function admit(request: Request, idempotencyKey: string) {
  return authenticateAgent(request.headers.get("authorization"), idempotencyKey);
}

export async function handleChatCompletions(request: Request): Promise<Response> {
  try {
    agentBearer(request.headers.get("authorization"));
  } catch {
    return unauthorized();
  }

  let raw: unknown;
  try {
    raw = await readLimitedJson(request);
  } catch (e) {
    if (e instanceof RequestBodyTooLargeError)
      return invalid("Request body exceeds 32 KiB.", "request_too_large", 413);
    return invalid("A JSON request body is required.");
  }
  const parsed = chatCompletionBody.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") || "body";
    if (issue?.code === "too_big") return invalid(`${path} exceeds its size limit.`);
    if (/^messages\.\d+\.content/.test(path))
      return invalid(
        `Unsupported message content at ${path}: only string content or {type:"text"} parts are supported.`,
        "unsupported_content",
      );
    return invalid(`Invalid request field: ${path}.`);
  }
  const body = parsed.data;
  for (const field of UNSUPPORTED_FIELDS)
    if ((body as Record<string, unknown>)[field] !== undefined)
      return invalid(`${field} is not supported; use tools.`, "tools_unsupported");
  for (const field of UNSUPPORTED_OUTPUT_FIELDS)
    if ((body as Record<string, unknown>)[field] != null)
      return invalid(`${field} is not supported yet.`, "unsupported_parameter");

  const structured = usesTools(body);
  if (structured && !TOOL_VENDORS.includes(modelKeyVendor(body.model)))
    return invalid("Tool calling is not supported for this provider.", "tools_unsupported");
  if ((body as Record<string, unknown>)["parallel_tool_calls"] === false)
    return invalid("parallel_tool_calls: false is not supported yet.", "unsupported_parameter");
  let prompt: string;
  try {
    prompt = structured ? toolConversation(body) : flattenMessages(body.messages);
  } catch {
    return invalid(
      "Invalid tool conversation: check function names, call ids, tool_choice, nesting depth and that arguments are a JSON object.",
      "invalid_tools",
    );
  }
  if (prompt.length > MAX_PROMPT_CHARS)
    return invalid("Messages exceed the 20,000 character prompt limit.", "context_length_exceeded");

  const headerKey = request.headers.get("idempotency-key");
  const idempotencyKey = headerKey ?? crypto.randomUUID();
  const task = agentTaskInput.safeParse({
    kind: "model",
    modelKey: body.model,
    prompt,
    // Tool definitions are shared by every request of an app; only what people wrote says
    // what this one is for.
    ...(structured
      ? {
          objective:
            flattenMessages(body.messages.filter((m) => m.role === "user")).slice(0, 4000) ||
            "Tool conversation",
        }
      : {}),
    idempotencyKey,
  });
  if (!task.success)
    return invalid(
      headerKey !== null && !z.string().uuid().safeParse(headerKey).success
        ? "Idempotency-Key must be a UUID."
        : "Invalid request.",
    );

  let agent: { id: string; org_id: string };
  try {
    agent = await admit(request, idempotencyKey);
  } catch {
    return admissionDenied();
  }

  let outcome;
  try {
    outcome = await runAgentOperation(agent.org_id, agent.id, task.data, { structured });
  } catch (caught) {
    const denial = caught instanceof GovernedDenialError ? caught.correlation : null;
    return error(
      403,
      {
        message:
          "Request stopped. Verify the agent's model:invoke capability, organization AI controls and server configuration. Do not retry automatically.",
        type: "permission_error",
        code: "permission_denied",
      },
      {
        nexora: {
          request_id: null,
          decision: "DENY_EXECUTION",
          status: denial ? "denied" : "error",
          policy: null,
          redacted: false,
          intent_id: denial?.intentId ?? null,
          execution_id: denial?.executionId ?? null,
          rule_id: denial?.ruleId ?? null,
        },
      },
      {
        "x-nexora-decision": "DENY_EXECUTION",
        ...(denial ? { "x-nexora-execution-id": denial.executionId } : {}),
      },
    );
  }
  return mapOutcome(
    outcome as GatewayOutcome,
    body.model,
    body.stream ? { includeUsage: body.stream_options?.include_usage === true } : undefined,
    structured,
  );
}

export async function handleListModels(request: Request): Promise<Response> {
  try {
    agentBearer(request.headers.get("authorization"));
  } catch {
    return unauthorized();
  }
  let agent: { id: string; org_id: string };
  try {
    agent = await admit(request, crypto.randomUUID());
  } catch {
    return admissionDenied();
  }
  let models;
  try {
    models = await listAgentModels(agent.org_id, agent.id);
  } catch {
    return error(403, {
      message: "Model listing stopped. Verify the agent connection is active.",
      type: "permission_error",
      code: "permission_denied",
    });
  }
  return json(
    {
      object: "list",
      data: models.map((m) => ({
        id: m.modelKey,
        object: "model",
        created: m.createdAt ? Math.floor(Date.parse(m.createdAt) / 1000) || 0 : 0,
        owned_by: m.vendor,
      })),
    },
    200,
  );
}
