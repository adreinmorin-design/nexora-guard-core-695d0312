/** Seed catalog for a newly provisioned NEXORA organization. */

export const SEED_PROVIDERS = [
  {
    name: "OpenAI",
    vendor: "openai",
    credential_state: "MANAGED",
    region: "global",
  },
  {
    name: "Google",
    vendor: "google",
    credential_state: "NOT_CONFIGURED",
    region: "global",
  },
  {
    name: "Anthropic",
    vendor: "anthropic",
    credential_state: "NOT_CONFIGURED",
    region: "global",
  },
] as const;

/** Default model for new traffic: the lowest-cost supported OpenAI model. */
export const DEFAULT_MODEL_KEY = "openai/gpt-4.1-mini";

/**
 * Models inserted by ensureWorkspace. Google models are NOT listed here: the
 * database registers google/gemini-flash-lite-latest and
 * google/gemini-flash-latest whenever a Google provider row is inserted
 * (migration 20261130000200_default_gemini_models.sql), so listing them here
 * would collide on (org_id, model_key). The retired google/gemini-2.5-flash is
 * no longer seeded.
 */
export const SEED_MODELS: Array<{
  vendor: string;
  model_key: string;
  display_name: string;
  context_window: number;
  input_cost_per_1k: number;
  output_cost_per_1k: number;
  classification: string;
  status: "active" | "draft";
}> = [
  {
    vendor: "openai",
    model_key: "openai/gpt-4.1-mini",
    display_name: "GPT-4.1 Mini",
    context_window: 1047576,
    input_cost_per_1k: 0.0004,
    output_cost_per_1k: 0.0016,
    classification: "standard",
    status: "active",
  },
  {
    vendor: "openai",
    model_key: "openai/gpt-4o-mini",
    display_name: "GPT-4o Mini",
    context_window: 128000,
    input_cost_per_1k: 0.00015,
    output_cost_per_1k: 0.0006,
    classification: "economy",
    status: "active",
  },
  {
    vendor: "openai",
    model_key: "openai/gpt-4.1",
    display_name: "GPT-4.1",
    context_window: 1047576,
    input_cost_per_1k: 0.002,
    output_cost_per_1k: 0.008,
    classification: "frontier",
    status: "active",
  },
];

export const SEED_POLICIES = [
  {
    name: "Restricted Data Protection",
    description: "Blocks government and payment identifiers from leaving the tenant boundary.",
    priority: 10,
    action: "BLOCK" as const,
    scope: "organization",
    conditions: [
      {
        field: "detection_category",
        op: "in",
        value: ["ssn", "credit_card", "iban"],
      },
    ],
  },
  {
    name: "Secret Egress Prevention",
    description: "Blocks credentials, keys and connection strings in prompts and responses.",
    priority: 20,
    action: "BLOCK" as const,
    scope: "organization",
    conditions: [
      {
        field: "detection_category",
        op: "in",
        value: ["api_key", "private_key", "connection_string", "jwt", "password"],
      },
    ],
  },
  {
    name: "Prompt Injection Containment",
    description: "Routes suspected injection and extraction attempts to human approval.",
    priority: 30,
    action: "REQUIRE_APPROVAL" as const,
    scope: "organization",
    conditions: [
      {
        field: "detection_category",
        op: "in",
        value: ["prompt_injection", "system_prompt_extraction", "data_exfiltration"],
      },
    ],
  },
  {
    name: "PII Redaction",
    description: "Redacts contact-level personal data before provider execution.",
    priority: 50,
    action: "REDACT" as const,
    scope: "organization",
    conditions: [
      {
        field: "detection_category",
        op: "in",
        value: ["email", "phone", "ip_address"],
      },
    ],
  },
  {
    name: "Frontier Model Spend Control",
    description: "Requires approval for frontier models once monthly spend passes the threshold.",
    priority: 60,
    action: "REQUIRE_APPROVAL" as const,
    scope: "organization",
    conditions: [
      { field: "model_classification", op: "equals", value: "frontier" },
      { field: "monthly_spend_usd", op: "gt", value: 25 },
    ],
  },
  {
    name: "Baseline Traffic Logging",
    description:
      "Audit logging for every governed request. It never authorizes restricted data (cards, SSNs, IBANs, secrets, keys, registered values): those need a policy that names the class.",
    priority: 900,
    action: "LOG" as const,
    scope: "organization",
    conditions: [],
  },
];
