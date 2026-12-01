/**
 * Database failures returned to browsers carry a fixed, operation-specific
 * message. The raw PostgREST/Postgres message can name tables, columns,
 * constraints, policies or row values, so it is never returned and never
 * logged; only the operation name and the SQLSTATE/PostgREST code are logged.
 */
export function dbFailure(publicMessage: string, error: unknown, operation: string): Error {
  const code =
    error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? String((error as { code: string }).code).slice(0, 16)
      : null;
  console.error("[NEXORA] database operation failed", { operation, code });
  return new Error(publicMessage);
}
