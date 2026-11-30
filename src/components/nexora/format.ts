/** Human label for a raw enum value, e.g. NOT_CONFIGURED -> "Not configured". */
export function humanizeEnum(value: string): string {
  const spaced = value.replace(/_/g, " ").trim().toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
