/**
 * Provider execution layer. Server-only.
 *
 * Every adapter receives the already-governed prompt. No provider key, raw
 * upstream body or secret configuration is returned to the browser or logs.
 * Unknown vendors can use the OpenAI-compatible adapter when both a key and a
 * deployment-specific base URL are configured.
 */

import { validateProviderIdentifier } from "./nexora/provider-evidence";

import { MAX_OUTPUT_TOKENS, MAX_PROMPT_CHARS } from "./nexora/limits";
import { canonicalVendor, modelKeyVendor } from "./nexora/vendors";
import {
  anthropicToolBody,
  googleToolBody,
  openAiToolBody,
  parseToolCalls,
  toolChat,
  type ToolChat,
} from "./nexora/tool-chat";

export type ProviderResult = {
  text: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  /** Upstream provider request identifier, e.g. OpenAI x-request-id. */
  providerRequestId?: string | null;
  /** Provider response object identifier, e.g. OpenAI response id. */
  providerResponseId?: string | null;
};

export class ProviderError extends Error {
  status: number;
  providerRequestId: string | null;
  /**
   * False only when the adapter refused before any network request was made,
   * so the call provably cost nothing upstream and its budget hold can be
   * released. Anything else is treated as possibly billed.
   */
  dispatched: boolean;
  constructor(status: number, message: string, providerRequestId: unknown = null) {
    super(message);
    this.status = status;
    this.providerRequestId = validateProviderIdentifier(providerRequestId);
    this.dispatched = true;
    this.name = "ProviderError";
  }

  /** An adapter refusal raised before fetch (configuration or input validation). */
  static beforeDispatch(status: number, message: string): ProviderError {
    const error = new ProviderError(status, message);
    error.dispatched = false;
    return error;
  }
}

export type ReadinessState = "CONFIGURED" | "NOT_CONFIGURED";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_INPUT_CHARS = MAX_PROMPT_CHARS;
const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const GOOGLE_GENERATIVE_URL = "https://generativelanguage.googleapis.com/v1beta/models";

export const SYSTEM_PROMPT =
  "You are NEXORA's governed assistant. The request you receive has already passed a deterministic policy engine and may contain redaction tokens such as [REDACTED:EMAIL]. Never attempt to reconstruct redacted values. Answer concisely and professionally.";

export const SUPPORTED_VENDORS = ["openai", "anthropic", "google", "openai-compatible"] as const;

function nonEmpty(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

function vendorEnvPart(vendor: string): string {
  return vendor.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
}

export function providerCredentialVariable(vendor: string): string {
  vendor = canonicalVendor(vendor);
  if (vendor === "openai") return "OPENAI_API_KEY or OPEN_AI_PLATFORM_API_KEY";
  if (vendor === "anthropic") return "ANTHROPIC_API_KEY";
  if (vendor === "google") return "GOOGLE_AI_API_KEY or GEMINI_API_KEY";
  return `NEXORA_${vendorEnvPart(vendor)}_API_KEY`;
}

export function providerKey(vendor: string): string | undefined {
  vendor = canonicalVendor(vendor);
  if (vendor === "openai")
    return nonEmpty("OPENAI_API_KEY") ?? nonEmpty("OPEN_AI_PLATFORM_API_KEY");
  if (vendor === "anthropic") return nonEmpty("ANTHROPIC_API_KEY");
  if (vendor === "google") return nonEmpty("GOOGLE_AI_API_KEY") ?? nonEmpty("GEMINI_API_KEY");
  return (
    nonEmpty(`NEXORA_${vendorEnvPart(vendor)}_API_KEY`) ??
    nonEmpty(`NEXORA_PROVIDER_${vendorEnvPart(vendor)}_API_KEY`)
  );
}

function compatibleBaseUrl(vendor: string): string | undefined {
  return (
    nonEmpty(`NEXORA_${vendorEnvPart(vendor)}_BASE_URL`) ??
    nonEmpty(`NEXORA_PROVIDER_${vendorEnvPart(vendor)}_BASE_URL`)
  );
}

const DEFAULT_PROVIDER_BASES: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  google: GOOGLE_GENERATIVE_URL,
};

function configuredProviderBase(vendor: string): string | undefined {
  if (vendor === "openai") return nonEmpty("OPENAI_BASE_URL");
  if (vendor === "anthropic") return nonEmpty("ANTHROPIC_BASE_URL");
  if (vendor === "google") return nonEmpty("GOOGLE_AI_BASE_URL");
  return compatibleBaseUrl(vendor);
}

function providerOriginAllowlist(): Set<string> {
  return new Set(
    (nonEmpty("PROVIDER_ALLOWED_ORIGINS") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

export function validateProviderBaseUrl(raw: string, vendor: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw ProviderError.beforeDispatch(503, `${vendor} provider endpoint is invalid.`);
  }
  const hostname = url.hostname.toLowerCase();
  const defaultOrigin = DEFAULT_PROVIDER_BASES[vendor]
    ? new URL(DEFAULT_PROVIDER_BASES[vendor]).origin
    : null;
  const allowed = providerOriginAllowlist();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !hostname.includes(".") ||
    /^[0-9.]+$/.test(hostname) ||
    /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(hostname) ||
    (url.origin !== defaultOrigin && !allowed.has(url.origin))
  ) {
    throw ProviderError.beforeDispatch(
      503,
      `${vendor} provider endpoint is not in PROVIDER_ALLOWED_ORIGINS.`,
    );
  }
  return url.toString().replace(/\/$/, "");
}

export function providerBaseUrl(vendor: string): string | undefined {
  vendor = canonicalVendor(vendor);
  const configured = configuredProviderBase(vendor);
  const raw = configured ?? DEFAULT_PROVIDER_BASES[vendor];
  return raw ? validateProviderBaseUrl(raw, vendor) : undefined;
}

function endpoint(base: string, path: string): string {
  const normalized = base.replace(/\/$/, "");
  return normalized.endsWith(path) ? normalized : `${normalized}${path}`;
}

/** Readiness never reveals key material or its length. */
export function providerReadiness(vendor: string): ReadinessState {
  vendor = canonicalVendor(vendor);
  if (!providerKey(vendor)) return "NOT_CONFIGURED";
  try {
    if (!providerBaseUrl(vendor)) return "NOT_CONFIGURED";
  } catch {
    return "NOT_CONFIGURED";
  }
  return "CONFIGURED";
}

export function readinessSnapshot(
  vendors: string[] = ["openai", "anthropic", "google"],
): Record<string, ReadinessState> {
  return Object.fromEntries(vendors.map((vendor) => [vendor, providerReadiness(vendor)]));
}

/** "openai/gpt-4.1-mini" -> "gpt-4.1-mini" */
export function toUpstreamModel(modelKey: string): string {
  const slash = modelKey.indexOf("/");
  return slash < 0 ? modelKey : modelKey.slice(slash + 1);
}

type Usage = {
  inputTokens: number;
  outputTokens: number;
};

function numberOrZero(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

export function parseUsage(json: any): Usage {
  const usage = json?.usage ?? json?.usageMetadata ?? {};
  return {
    inputTokens: numberOrZero(usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount),
    outputTokens: numberOrZero(
      usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount,
    ),
  };
}

export function parseResponseText(json: any): string {
  if (typeof json?.output_text === "string") return json.output_text;
  const responses = (json?.output ?? []) as Array<{
    content?: Array<{ type?: string; text?: unknown }>;
  }>;
  const responseText = responses
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text" || part.type === undefined)
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
  if (responseText) return responseText;
  if (typeof json?.content === "string") return json.content;
  if (Array.isArray(json?.content)) {
    const content = json.content
      .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
    if (content) return content;
  }
  if (Array.isArray(json?.choices)) {
    return json.choices
      .map((choice: any) => choice?.message?.content ?? choice?.text ?? "")
      .filter((text: unknown): text is string => typeof text === "string")
      .join("");
  }
  if (Array.isArray(json?.candidates)) {
    return json.candidates
      .flatMap((candidate: any) => candidate?.content?.parts ?? [])
      .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

function mapUpstreamStatus(status: number): ProviderError {
  if (status === 401 || status === 403)
    return new ProviderError(502, "Provider rejected the server credential.");
  if (status === 404) return new ProviderError(400, "Requested model is unavailable upstream.");
  if (status === 429) return new ProviderError(429, "Provider rate limit reached. Retry shortly.");
  if (status >= 500) return new ProviderError(502, "Provider is temporarily unavailable.");
  if (status === 0 || (status >= 300 && status < 400))
    return new ProviderError(502, "Provider redirected the request; redirects are not followed.");
  return new ProviderError(502, "Provider rejected the request.");
}

async function requestJson(
  url: string,
  init: RequestInit,
  started: number,
): Promise<{ json: any; latencyMs: number; providerRequestId: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let providerRequestId: string | null = null;
  try {
    // Never follow redirects: egress stays on the allowlisted provider origin.
    // "manual", not "error": the Workers runtime rejects redirect "error" outright.
    const response = await fetch(url, { ...init, redirect: "manual", signal: controller.signal });
    providerRequestId =
      validateProviderIdentifier(response.headers.get("x-request-id")) ??
      validateProviderIdentifier(response.headers.get("request-id")) ??
      validateProviderIdentifier(response.headers.get("x-correlation-id"));
    if (!response.ok) {
      const error = mapUpstreamStatus(response.status);
      error.providerRequestId = providerRequestId;
      // A body cleanup failure must not replace the upstream status or correlation ID.
      try {
        await response.body?.cancel();
      } catch {
        /* best-effort cleanup */
      }
      throw error;
    }
    return {
      json: await response.json(),
      latencyMs: Date.now() - started,
      providerRequestId,
    };
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (controller.signal.aborted)
      throw new ProviderError(504, "Provider request timed out after 30s.", providerRequestId);
    throw new ProviderError(502, "Provider request could not be completed.", providerRequestId);
  } finally {
    clearTimeout(timer);
  }
}

function validatePrompt(prompt: string) {
  if (prompt.length > MAX_INPUT_CHARS)
    throw ProviderError.beforeDispatch(413, "Prompt exceeds the gateway input limit.");
}

/** The outbound tool conversation, revalidated because redaction may have rewritten it. */
function parseToolChat(prompt: string): ToolChat {
  try {
    return toolChat.parse(JSON.parse(prompt));
  } catch {
    throw ProviderError.beforeDispatch(400, "Tool conversation is invalid.");
  }
}

/** A tool conversation's answer is the JSON of tool-chat.ts `toolAnswer`; otherwise plain text. */
function answerText(json: any, chat: ToolChat | undefined, providerRequestId: string | null) {
  const content = parseResponseText(json);
  if (!chat) return content;
  try {
    return JSON.stringify({ content, tool_calls: parseToolCalls(json) });
  } catch {
    throw new ProviderError(
      502,
      "Provider returned an invalid or cut-off tool call.",
      providerRequestId,
    );
  }
}

async function runOpenAI(
  model: string,
  prompt: string,
  keyOverride?: string,
  chat?: ToolChat,
): Promise<ProviderResult> {
  const key = keyOverride ?? providerKey("openai");
  if (!key) throw ProviderError.beforeDispatch(503, "OpenAI provider is NOT_CONFIGURED.");
  validatePrompt(prompt);
  const started = Date.now();
  const base = providerBaseUrl("openai")!;
  const url = endpoint(base, "/responses");
  const { json, latencyMs, providerRequestId } = await requestJson(
    url === OPENAI_RESPONSES_URL ? url : url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: toUpstreamModel(model),
        ...(chat
          ? openAiToolBody(chat, SYSTEM_PROMPT)
          : { instructions: SYSTEM_PROMPT, input: prompt }),
        stream: false,
        max_output_tokens: MAX_OUTPUT_TOKENS,
        store: false,
      }),
    },
    started,
  );
  const usage = parseUsage(json);
  return {
    text: answerText(json, chat, providerRequestId),
    ...usage,
    latencyMs,
    providerRequestId,
    providerResponseId: validateProviderIdentifier(json?.id),
  };
}

async function runAnthropic(
  model: string,
  prompt: string,
  keyOverride?: string,
  chat?: ToolChat,
): Promise<ProviderResult> {
  const key = keyOverride ?? providerKey("anthropic");
  if (!key) throw ProviderError.beforeDispatch(503, "Anthropic provider is NOT_CONFIGURED.");
  validatePrompt(prompt);
  const started = Date.now();
  const { json, latencyMs, providerRequestId } = await requestJson(
    endpoint(providerBaseUrl("anthropic")!, "/messages"),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: toUpstreamModel(model),
        ...(chat
          ? anthropicToolBody(chat, SYSTEM_PROMPT)
          : { system: SYSTEM_PROMPT, messages: [{ role: "user", content: prompt }] }),
        max_tokens: MAX_OUTPUT_TOKENS,
      }),
    },
    started,
  );
  const usage = parseUsage(json);
  return {
    text: answerText(json, chat, providerRequestId),
    ...usage,
    latencyMs,
    providerRequestId,
    providerResponseId: validateProviderIdentifier(json?.id),
  };
}

async function runGoogle(
  model: string,
  prompt: string,
  keyOverride?: string,
  chat?: ToolChat,
): Promise<ProviderResult> {
  const key = keyOverride ?? providerKey("google");
  if (!key) throw ProviderError.beforeDispatch(503, "Google provider is NOT_CONFIGURED.");
  validatePrompt(prompt);
  const started = Date.now();
  const modelName = encodeURIComponent(toUpstreamModel(model));
  const base = providerBaseUrl("google")!.replace(/\/$/, "");
  const url = `${base}/${modelName}:generateContent`;
  const { json, latencyMs, providerRequestId } = await requestJson(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        ...(chat
          ? googleToolBody(chat, SYSTEM_PROMPT)
          : { contents: [{ role: "user", parts: [{ text: `${SYSTEM_PROMPT}\n\n${prompt}` }] }] }),
        generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
      }),
    },
    started,
  );
  const usage = parseUsage(json);
  return {
    text: answerText(json, chat, providerRequestId),
    ...usage,
    latencyMs,
    providerRequestId,
    providerResponseId: validateProviderIdentifier(json?.responseId),
  };
}

async function runOpenAiCompatible(
  vendor: string,
  model: string,
  prompt: string,
): Promise<ProviderResult> {
  const key = providerKey(vendor);
  const base = providerBaseUrl(vendor);
  if (!key || !base)
    throw ProviderError.beforeDispatch(503, `${vendor} provider is NOT_CONFIGURED.`);
  validatePrompt(prompt);
  const started = Date.now();
  const url = endpoint(base, "/chat/completions");
  const { json, latencyMs, providerRequestId } = await requestJson(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: toUpstreamModel(model),
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: prompt },
        ],
        max_tokens: MAX_OUTPUT_TOKENS,
        stream: false,
      }),
    },
    started,
  );
  const usage = parseUsage(json);
  return {
    text: parseResponseText(json),
    ...usage,
    latencyMs,
    providerRequestId,
    providerResponseId: validateProviderIdentifier(json?.id),
  };
}

/**
 * `keyOverride` is an organization's own provider key (native vendors only). Without it the
 * platform key from the deployment secrets is used; callers must decide which is allowed.
 */
export async function executeProviderRequest(
  modelKey: string,
  prompt: string,
  keyOverride?: string,
  structured = false,
): Promise<ProviderResult> {
  const vendor = modelKeyVendor(modelKey);
  const chat = structured ? parseToolChat(prompt) : undefined;
  if (vendor === "openai") return runOpenAI(modelKey, prompt, keyOverride, chat);
  if (vendor === "anthropic") return runAnthropic(modelKey, prompt, keyOverride, chat);
  if (vendor === "google" || vendor === "gemini")
    return runGoogle(modelKey, prompt, keyOverride, chat);
  if (chat) throw ProviderError.beforeDispatch(400, "This provider does not support tool calls.");
  return runOpenAiCompatible(vendor, modelKey, prompt);
}
