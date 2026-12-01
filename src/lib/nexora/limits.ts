// Shared by admission accounting and the provider adapter.
export const MAX_OUTPUT_TOKENS = 1024;
export const INPUT_OVERHEAD_TOKENS = 1024;
/** Largest prompt the provider adapters will forward (after any redaction). */
export const MAX_PROMPT_CHARS = 20_000;
