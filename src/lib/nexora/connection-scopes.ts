export const CONNECTION_SCOPES = {
  "requests:read": "Read request history and sanitized previews",
  "findings:read": "Read security findings",
  "policies:read": "Read governance policies",
  "model:invoke": "Run AI requests through policies and budgets (may incur provider charges)",
  "findings:resolve": "Resolve or reopen security findings",
  "audit:export": "Export governance records (requests, findings, audit and execution evidence)",
  "inventory:write": "Upload the AI apps and local runtimes found on this device",
} as const;
export type ConnectionScope = keyof typeof CONNECTION_SCOPES;
/** Every scope, in declaration order: the single list server validators use. */
export const CONNECTION_SCOPE_KEYS = Object.keys(CONNECTION_SCOPES) as [
  ConnectionScope,
  ...ConnectionScope[],
];
export const DEFAULT_CONNECTION_SCOPES: ConnectionScope[] = [
  "requests:read",
  "findings:read",
  "policies:read",
];
