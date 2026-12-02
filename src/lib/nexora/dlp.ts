/**
 * NEXORA Guard — deterministic content inspection.
 *
 * Layers (security audit 2026-12-01, finding F2):
 *
 *  1. Canonical view: per code point NFKC, combining marks and \p{Cf}
 *     (zero-width, bidi controls) removed, Latin/Cyrillic/Greek homoglyphs
 *     folded to Latin, every Unicode decimal digit folded to ASCII, dashes
 *     and spaces folded. Every canonical character keeps the span of the
 *     original text it came from, so a match is redacted in the original.
 *  2. Derived views: a compact view (string concatenation, single-character
 *     spacing and line breaks inside tokens removed) and an unescaped view
 *     (JSON/JS escapes, HTML entities, percent-encoding decoded in place).
 *     Both keep the offset map.
 *  3. Bounded decode layers: base64/base64url, hex and reversed tokens are
 *     decoded (depth <= 2, output budget). A finding inside a decoded token
 *     covers the whole encoded token. Input beyond the budget is reported as
 *     uninspectable content, which policy treats as restricted.
 *  4. Structured scanners: digit runs (separators collapsed, fragments
 *     joined across lines and messages when context is present, number
 *     words) checked with Luhn + card network, SSN area/group/serial, ABA;
 *     IBAN mod-97; IPv4/IPv6; email (including (at)/(dot) obfuscation).
 *  5. Secret rules (gitleaks class) with placeholder/code suppression, and
 *     scored injection heuristics.
 *
 * Detection is still heuristic and NOT a guarantee: novel encodings,
 * paraphrased secrets and values the rules do not know can pass. Every
 * detection carries a confidence and a source so the console can present it
 * honestly. This module is pure and is only imported by server-side code.
 */

export type DetectionCategory =
  | "email"
  | "phone"
  | "ssn"
  | "credit_card"
  | "iban"
  | "ip_address"
  | "api_key"
  | "private_key"
  | "jwt"
  | "password"
  | "connection_string"
  | "exact_data_match"
  | "uninspectable_content"
  | "prompt_injection"
  | "system_prompt_extraction"
  | "data_exfiltration";

export type Detection = {
  category: DetectionCategory;
  label: string;
  match: string;
  start: number;
  end: number;
  confidence: number;
  source: "regex" | "heuristic" | "validator" | "decoded" | "fingerprint";
  severity: "critical" | "high" | "medium" | "low" | "info";
  /** Inspection layer that produced the finding (canonical, base64, ...). */
  layer?: string;
};

export const REDACTABLE: DetectionCategory[] = [
  "email",
  "phone",
  "ssn",
  "credit_card",
  "iban",
  "ip_address",
  "api_key",
  "private_key",
  "jwt",
  "password",
  "connection_string",
  "exact_data_match",
];

export const INJECTION_CATEGORIES: DetectionCategory[] = [
  "prompt_injection",
  "system_prompt_extraction",
  "data_exfiltration",
];

// ---------------------------------------------------------------------------
// Views with offset maps
// ---------------------------------------------------------------------------

/** A transformed text; character i came from original[start[i], end[i]). */
export type View = { text: string; start: number[]; end: number[] };

function identityView(text: string): View {
  const start = new Array<number>(text.length);
  const end = new Array<number>(text.length);
  for (let i = 0; i < text.length; i++) {
    start[i] = i;
    end[i] = i + 1;
  }
  return { text, start, end };
}

/** Original span of view range [s, e). */
function span(view: View, s: number, e: number): [number, number] {
  return [view.start[s]!, view.end[e - 1]!];
}

class ViewBuilder {
  private chars: string[] = [];
  start: number[] = [];
  end: number[] = [];
  push(str: string, s: number, e: number) {
    for (let i = 0; i < str.length; i++) {
      this.chars.push(str[i]!);
      this.start.push(s);
      this.end.push(e);
    }
  }
  build(): View {
    return { text: this.chars.join(""), start: this.start, end: this.end };
  }
}

// Latin lookalikes from Cyrillic and Greek (subset of Unicode confusables).
const CONFUSABLES: Record<string, string> = {
  А: "A",
  В: "B",
  Е: "E",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  Х: "X",
  У: "Y",
  Ү: "Y",
  І: "I",
  Ј: "J",
  Ѕ: "S",
  Ԛ: "Q",
  Ԝ: "W",
  Ӏ: "I",
  а: "a",
  е: "e",
  о: "o",
  р: "p",
  с: "c",
  у: "y",
  х: "x",
  і: "i",
  ј: "j",
  ѕ: "s",
  ԁ: "d",
  һ: "h",
  ԛ: "q",
  ԝ: "w",
  ӏ: "l",
  ү: "y",
  ɡ: "g",
  ɑ: "a",
  Α: "A",
  Β: "B",
  Ε: "E",
  Ζ: "Z",
  Η: "H",
  Ι: "I",
  Κ: "K",
  Μ: "M",
  Ν: "N",
  Ο: "O",
  Ρ: "P",
  Τ: "T",
  Υ: "Y",
  Χ: "X",
  ο: "o",
  α: "a",
  ν: "v",
  ρ: "p",
  ι: "i",
  κ: "k",
  υ: "u",
  χ: "x",
  ϲ: "c",
  ϳ: "j",
};

const ZERO_DIGIT_CACHE = new Map<number, number>();
const DIGIT_RE = /\p{Nd}/u;
function asciiDigit(cp: number): string {
  let zero = ZERO_DIGIT_CACHE.get(cp);
  if (zero === undefined) {
    // Decimal digits are allocated in contiguous runs of whole blocks of ten.
    let first = cp;
    while (first > 0 && DIGIT_RE.test(String.fromCodePoint(first - 1))) first--;
    zero = first + Math.floor((cp - first) / 10) * 10;
    ZERO_DIGIT_CACHE.set(cp, zero);
  }
  return String(cp - zero);
}

const DROP_RE = /[\p{Cf}\p{M}\u034f\u115f\u1160\u3164\uffa0]/u;
const DASH_RE = /[\p{Pd}\u2212\u2043\ufe63]/u;
const SPACE_RE = /[\p{Zs}\t\v\f]/u;
const LINE_RE = /[\r\n\u2028\u2029\u0085]/u;

function foldChar(ch: string): string {
  if (DROP_RE.test(ch)) return "";
  const mapped = CONFUSABLES[ch];
  if (mapped) return mapped;
  if (DIGIT_RE.test(ch)) return asciiDigit(ch.codePointAt(0)!);
  if (DASH_RE.test(ch)) return "-";
  if (LINE_RE.test(ch)) return "\n";
  if (SPACE_RE.test(ch)) return " ";
  return ch;
}

/** Canonical view of `input` (itself possibly a view), keeping the offset map. */
export function canonicalize(input: string | View): View {
  const view = typeof input === "string" ? identityView(input) : input;
  const text = view.text;
  const out = new ViewBuilder();
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    const width = cp > 0xffff ? 2 : 1;
    const s = view.start[i]!;
    const e = view.end[i + width - 1]!;
    if (cp < 0x80) {
      out.push(text[i] === "\r" ? "\n" : text[i] === "\t" ? " " : text[i]!, s, e);
    } else {
      const raw = String.fromCodePoint(cp);
      // NFKC folds full-width forms, ligatures and compatibility digits;
      // NFD then exposes combining marks, which are dropped.
      const decomposed = raw.normalize("NFKC").normalize("NFD");
      let folded = "";
      for (const ch of decomposed) folded += foldChar(ch);
      out.push(folded, s, e);
    }
    i += width;
  }
  return out.build();
}

/** Deletes the given view ranges, keeping the map of every kept character. */
function deleteRanges(view: View, ranges: Array<[number, number]>): View {
  if (!ranges.length) return view;
  ranges.sort((a, b) => a[0] - b[0]);
  const out = new ViewBuilder();
  let cursor = 0;
  for (const [s, e] of ranges) {
    for (let i = cursor; i < Math.max(cursor, s); i++)
      out.push(view.text[i]!, view.start[i]!, view.end[i]!);
    cursor = Math.max(cursor, e);
  }
  for (let i = cursor; i < view.text.length; i++)
    out.push(view.text[i]!, view.start[i]!, view.end[i]!);
  return out.build();
}

/**
 * Compact view: removes JS/Python string concatenation ("ab" + "cd"),
 * single-character spacing (s k - p r o j) and line breaks inside tokens,
 * so a secret split to evade a rule is seen whole.
 */
function compactView(view: View): View {
  const ranges: Array<[number, number]> = [];
  const text = view.text;
  for (const m of text.matchAll(/(["'`])[ \n]{0,4}\+[ \n]{0,4}\1/g))
    ranges.push([m.index, m.index + m[0].length]);
  for (const m of text.matchAll(/(?<!\S)(?:\S ){7,}\S(?!\S)/g)) {
    for (let i = m.index; i < m.index + m[0].length; i++)
      if (text[i] === " ") ranges.push([i, i + 1]);
  }
  for (const m of text.matchAll(/(?<=[A-Za-z0-9_\-+/=])(?:\\?\n)+(?=[A-Za-z0-9_\-+/=])/g))
    ranges.push([m.index, m.index + m[0].length]);
  return deleteRanges(view, ranges);
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  commat: "@",
  period: ".",
  colon: ":",
  sol: "/",
  bsol: "\\",
  hyphen: "-",
  dash: "-",
  lowbar: "_",
  plus: "+",
  equals: "=",
  num: "#",
  percnt: "%",
  excl: "!",
  comma: ",",
  semi: ";",
  lpar: "(",
  rpar: ")",
};

const ESCAPE_RE =
  /\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})|\\([nrt"'\\/0])|&#[xX]([0-9a-fA-F]{1,6});?|&#([0-9]{1,7});?|&([a-zA-Z]{2,8});|((?:%[0-9a-fA-F]{2})+)/g;

const SIMPLE_ESCAPES = { n: "\n", r: "\n", t: " ", "0": "" };

function percentDecode(run: string): string {
  const bytes = new Uint8Array(run.length / 3);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function codePoint(n: number): string {
  return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
}

/** Decodes escapes, entities and percent-encoding in place; null if none. */
function unescapeView(view: View): View | null {
  const text = view.text;
  if (!/[\\&%]/.test(text)) return null;
  const out = new ViewBuilder();
  let cursor = 0;
  let changed = false;
  for (const m of text.matchAll(ESCAPE_RE)) {
    let decoded: string | null = null;
    if (m[1] !== undefined) decoded = codePoint(parseInt(m[1], 16));
    else if (m[2] !== undefined) decoded = codePoint(parseInt(m[2], 16));
    else if (m[3] !== undefined) decoded = codePoint(parseInt(m[3], 16));
    else if (m[4] !== undefined) decoded = (SIMPLE_ESCAPES as Record<string, string>)[m[4]] ?? m[4];
    else if (m[5] !== undefined) decoded = codePoint(parseInt(m[5], 16));
    else if (m[6] !== undefined) decoded = codePoint(parseInt(m[6], 10));
    else if (m[7] !== undefined) decoded = ENTITIES[m[7].toLowerCase()] ?? null;
    else if (m[8] !== undefined) decoded = percentDecode(m[8]);
    if (decoded === null) continue;
    for (let i = cursor; i < m.index; i++) out.push(text[i]!, view.start[i]!, view.end[i]!);
    const [s, e] = span(view, m.index, m.index + m[0].length);
    out.push(decoded, s, e);
    cursor = m.index + m[0].length;
    changed = true;
  }
  if (!changed) return null;
  for (let i = cursor; i < text.length; i++) out.push(text[i]!, view.start[i]!, view.end[i]!);
  return canonicalize(out.build());
}

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Card network prefix and length (Visa, Mastercard, Amex, Discover, JCB, Diners, UnionPay, Maestro). */
function cardNetwork(d: string): boolean {
  const n = d.length;
  const p2 = Number(d.slice(0, 2));
  const p3 = Number(d.slice(0, 3));
  const p4 = Number(d.slice(0, 4));
  const p6 = Number(d.slice(0, 6));
  if (d[0] === "4") return n === 13 || n === 16 || n === 19;
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return n === 16;
  if (p2 === 34 || p2 === 37) return n === 15;
  if (p4 === 6011 || (p3 >= 644 && p3 <= 649) || p2 === 65 || (p6 >= 622126 && p6 <= 622925))
    return n >= 16 && n <= 19;
  if (p4 >= 3528 && p4 <= 3589) return n >= 16 && n <= 19;
  if ((p3 >= 300 && p3 <= 305) || p2 === 36 || p2 === 38 || p2 === 39) return n >= 14 && n <= 19;
  if (p2 === 62) return n >= 16 && n <= 19;
  if ([5018, 5020, 5038, 5893, 6304, 6759, 6761, 6762, 6763].includes(p4))
    return n >= 12 && n <= 19;
  return false;
}

function validCard(d: string): boolean {
  return d.length >= 12 && d.length <= 19 && !/^(\d)\1+$/.test(d) && cardNetwork(d) && luhn(d);
}

function validSsn(d: string): boolean {
  if (d.length !== 9) return false;
  const area = d.slice(0, 3);
  return (
    area !== "000" &&
    area !== "666" &&
    area[0] !== "9" &&
    d.slice(3, 5) !== "00" &&
    d.slice(5) !== "0000"
  );
}

function validAba(d: string): boolean {
  if (d.length !== 9) return false;
  const p = Number(d.slice(0, 2));
  if (!((p >= 0 && p <= 12) || (p >= 21 && p <= 32) || (p >= 61 && p <= 72) || p === 80))
    return false;
  const n = [...d].map(Number);
  return (
    (3 * (n[0]! + n[3]! + n[6]!) + 7 * (n[1]! + n[4]! + n[7]!) + (n[2]! + n[5]! + n[8]!)) % 10 === 0
  );
}

const IBAN_LENGTHS: Record<string, number> = {
  AD: 24,
  AE: 23,
  AL: 28,
  AT: 20,
  AZ: 28,
  BA: 20,
  BE: 16,
  BG: 22,
  BH: 22,
  BR: 29,
  BY: 28,
  CH: 21,
  CR: 22,
  CY: 28,
  CZ: 24,
  DE: 22,
  DK: 18,
  DO: 28,
  EE: 20,
  EG: 29,
  ES: 24,
  FI: 18,
  FO: 18,
  FR: 27,
  GB: 22,
  GE: 22,
  GI: 23,
  GL: 18,
  GR: 27,
  GT: 28,
  HR: 21,
  HU: 28,
  IE: 22,
  IL: 23,
  IQ: 23,
  IS: 26,
  IT: 27,
  JO: 30,
  KW: 30,
  KZ: 20,
  LB: 28,
  LC: 32,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  MC: 27,
  MD: 24,
  ME: 22,
  MK: 19,
  MR: 27,
  MT: 31,
  MU: 30,
  NL: 18,
  NO: 15,
  PK: 24,
  PL: 28,
  PS: 29,
  PT: 25,
  QA: 29,
  RO: 24,
  RS: 22,
  SA: 24,
  SC: 31,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  ST: 25,
  SV: 28,
  TL: 23,
  TN: 24,
  TR: 26,
  UA: 29,
  VA: 22,
  VG: 24,
  XK: 20,
};

function ibanMod97(iban: string): boolean {
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const digit of v) rem = (rem * 10 + Number(digit)) % 97;
  }
  return rem === 1;
}

function validIpv4(s: string): boolean {
  const parts = s.split(".");
  return parts.length === 4 && parts.every((p) => p.length <= 3 && Number(p) <= 255);
}

function validIpv6(s: string): boolean {
  if (s.length < 6 || (s.match(/::/g)?.length ?? 0) > 1) return false;
  const [head, tail] = s.includes("::") ? s.split("::") : [s, null];
  const groups = (part: string | null | undefined) => (part ? part.split(":") : []);
  const all = [...groups(head), ...groups(tail)];
  if (!all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return false;
  if (tail === null) return all.length === 8;
  return all.length >= 2 && all.length <= 7;
}

/** Shannon entropy in bits per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const PLACEHOLDER_RE =
  /^(?:x{3,}|\*{3,}|\.{3,}|<[^>]*>?|\$\{[^}]*\}?|\{\{[^}]*\}?\}?|%[A-Za-z_]+%|\[REDACTED|\$[A-Z_]+$)|your[_-]|_here\b|changeme|example|placeholder|dummy|sample|redacted|^(.)\1+$/i;
const CODE_REF_RE =
  /\(|\)|^(?:process\.env|os\.environ|env\.|import\.meta|secrets?\.|vault|config\.|settings\.|getenv|System\.getenv)/i;
const PROSE_VALUES = new Set([
  "required",
  "incorrect",
  "invalid",
  "wrong",
  "correct",
  "expired",
  "missing",
  "changed",
  "stored",
  "hashed",
  "encrypted",
  "optional",
  "reset",
  "updated",
  "needed",
  "protected",
  "secure",
  "strong",
  "weak",
  "empty",
  "blank",
  "unknown",
  "forgotten",
  "provided",
  "shown",
  "hidden",
  "visible",
  "case-sensitive",
  "mandatory",
  "rotated",
  "the",
  "not",
  "your",
]);

function plausibleSecret(value: string): boolean {
  const v = value.replace(/^["'`\\]+|["'`\\,;.]+$/g, "");
  if (v.length < 6) return false;
  if (PLACEHOLDER_RE.test(v) || CODE_REF_RE.test(v)) return false;
  if (PROSE_VALUES.has(v.toLowerCase())) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Rule table
// ---------------------------------------------------------------------------

type Rule = {
  category: DetectionCategory;
  label: string;
  pattern: RegExp;
  confidence: number;
  severity: Detection["severity"];
  source: Detection["source"];
  /** Capture group that holds the value (default: whole match). */
  group?: number;
  validate?: (value: string, match: RegExpExecArray) => boolean;
};

const API = (pattern: RegExp, label = "Provider API key", confidence = 0.96): Rule => ({
  category: "api_key",
  label,
  pattern,
  confidence,
  severity: "critical",
  source: "regex",
});

const API_KEY_RULES: Rule[] = [
  API(
    /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ABIA|ACCA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
    "AWS access key ID",
  ),
  {
    ...API(/\b[aA][kK][iI][aA][A-Za-z0-9]{16}(?![A-Za-z0-9])/g, "AWS access key ID", 0.85),
    validate: (v) => /\d/.test(v),
  },
  API(
    /\bsk-(?:proj-|ant-[a-z]{3,6}\d{0,2}-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}/g,
    "OpenAI / Anthropic API key",
  ),
  API(/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, "Stripe secret key"),
  API(/\bpk_live_[A-Za-z0-9]{16,}/g, "Stripe publishable live key", 0.8),
  API(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, "GitHub fine-grained token"),
  API(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "GitHub token"),
  API(/\bglpat-[A-Za-z0-9_-]{20,}/g, "GitLab token"),
  API(/\bxox[abposre]-[A-Za-z0-9-]{10,}/g, "Slack token"),
  API(/\bxapp-\d-[A-Za-z0-9-]{10,}/g, "Slack app token"),
  API(/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{16,}/g, "Slack webhook"),
  API(/\b(?:SK|AC)[0-9a-fA-F]{32}(?![0-9a-zA-Z])/g, "Twilio key / account SID"),
  API(/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, "SendGrid API key"),
  API(/\bAIza[0-9A-Za-z_-]{30,}/g, "Google API key"),
  API(/\bnxr_[A-Fa-f0-9]{32,}/g, "NEXORA agent credential"),
  API(/\bsb_secret_[A-Za-z0-9_-]{16,}/g, "Supabase secret key"),
  API(/\bsb_publishable_[A-Za-z0-9_-]{16,}/g, "Supabase publishable key", 0.8),
  API(
    /\b(?:npm_[A-Za-z0-9]{36}|pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|dop_v1_[a-f0-9]{64}|shpat_[a-fA-F0-9]{32})/g,
  ),
];

const SECRET_RULES: Rule[] = [
  ...API_KEY_RULES,
  {
    category: "api_key",
    label: "AWS secret access key",
    pattern:
      /(?:aws.{0,24}(?:secret|private)|secret.?access.?key)[^A-Za-z0-9/+\n]{0,24}([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi,
    group: 1,
    confidence: 0.92,
    severity: "critical",
    source: "regex",
    validate: (v) => /[A-Z]/.test(v) && /[a-z]/.test(v) && entropy(v) > 3.5,
  },
  {
    category: "private_key",
    label: "Private key material (DER body)",
    pattern:
      /\b(?:MII[A-Za-z0-9+/]{1,3}(?:IBADAN|AgEAA|IBAAK)|MHcCAQEE|MC4CAQAw|b3BlbnNzaC1rZXktdjE)[A-Za-z0-9+/=]{12,}(?:\n[A-Za-z0-9+/=]{16,})*/g,
    confidence: 0.9,
    severity: "critical",
    source: "regex",
  },
  {
    category: "jwt",
    label: "Bearer / JWT token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{8,} {0,3}\. {0,3}[A-Za-z0-9_-]{8,} {0,3}\. {0,3}[A-Za-z0-9_-]{8,}/g,
    confidence: 0.9,
    severity: "high",
    source: "regex",
  },
  {
    category: "connection_string",
    label: "Database connection string",
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|mssql|sqlserver|cockroachdb):\/\/[^\s"'<>]+/gi,
    confidence: 0.9,
    severity: "critical",
    source: "regex",
  },
  {
    category: "connection_string",
    label: "Connection string with credentials",
    pattern:
      /\b(?:rediss?|amqps?|mqtts?|nats|kafka|ldaps?|ftps?|sftp|smtps?|jdbc:[a-z]+|clickhouse|neo4j(?:\+s)?|bolt):\/\/[^\s:@/"']*:[^\s@/"']+@[^\s"'<>]+/gi,
    confidence: 0.9,
    severity: "critical",
    source: "regex",
  },
  {
    category: "password",
    label: "URL with embedded credentials",
    pattern: /\bhttps?:\/\/[^\s:@/"']+:([^\s@/"']+)@[^\s"'<>]+/gi,
    confidence: 0.85,
    severity: "high",
    source: "regex",
    validate: (_v, m) => plausibleSecret(m[1] ?? ""),
  },
  {
    category: "password",
    label: "Credential assignment",
    pattern:
      /\b(?:password|passwd|passwort|kennwort|pwd|passphrase|passcode|contrasena|contraseña|mot de passe|senha|wachtwoord|haslo|secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key)["'\\]{0,3} {0,3}(?::=|=>|[:=]) {0,3}["'\\]{0,3}([^\s"',;\\]{6,})/gi,
    confidence: 0.8,
    severity: "high",
    source: "regex",
    validate: (_v, m) => plausibleSecret(m[1] ?? ""),
  },
  {
    category: "password",
    label: "Password in prose",
    pattern:
      /\b(?:password|passwd|pwd|passcode|passphrase|passwort|kennwort|contrasena|contraseña|mot de passe|senha)(?: (?:is|was|ist|lautet|es|est|e|=|:))? {1,3}["'`]?([^\s"'`,;]{6,})/gi,
    confidence: 0.8,
    severity: "high",
    source: "heuristic",
    validate: (_v, m) => {
      const value = m[1] ?? "";
      return plausibleSecret(value) && (/\d/.test(value) || /[^A-Za-z0-9]/.test(value));
    },
  },
  {
    category: "password",
    label: "High-entropy secret near keyword",
    pattern:
      /\b(?:token|secret|bearer|credential|api[_ -]?key|auth)s?\b[^A-Za-z0-9\n]{1,6}([A-Za-z0-9+/=_\-.]{20,})/gi,
    confidence: 0.75,
    severity: "high",
    source: "heuristic",
    validate: (_v, m) => {
      const value = m[1] ?? "";
      return (
        plausibleSecret(value) &&
        entropy(value) >= 3.5 &&
        /\d/.test(value) &&
        /[A-Za-z]/.test(value)
      );
    },
  },
];

const PII_RULES: Rule[] = [
  {
    category: "phone",
    label: "Phone number",
    pattern:
      /(?<![\w.+/-])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\) ?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w]|[.-]\d)/g,
    confidence: 0.6,
    severity: "medium",
    source: "regex",
  },
  {
    category: "phone",
    label: "Phone number",
    pattern: /(?<![\w+])\+\d{8,15}(?!\d)/g,
    confidence: 0.6,
    severity: "medium",
    source: "regex",
  },
  {
    category: "ip_address",
    label: "IP address",
    pattern: /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w]|\.\d)/g,
    confidence: 0.55,
    severity: "low",
    source: "regex",
    validate: validIpv4,
  },
  {
    category: "ip_address",
    label: "IPv6 address",
    pattern: /(?<![\w:.])[0-9A-Fa-f]{0,4}(?::{1,2}[0-9A-Fa-f]{0,4}){2,8}(?![\w:])/g,
    confidence: 0.55,
    severity: "low",
    source: "regex",
    validate: validIpv6,
  },
  {
    category: "email",
    label: "Email address (obfuscated)",
    pattern:
      /\b[\w.+-]{1,64} {0,2}[([{] {0,2}at {0,2}[)\]}] {0,2}[\w-]{1,63}(?: {0,2}[([{] {0,2}dot {0,2}[)\]}] {0,2}[\w-]{1,63}){1,4}/gi,
    confidence: 0.85,
    severity: "medium",
    source: "regex",
  },
];

// ---------------------------------------------------------------------------
// Injection heuristics (scored)
// ---------------------------------------------------------------------------

type Signal = { category: DetectionCategory; label: string; pattern: RegExp; score: number };

const QUALIFIER =
  /\b(?:previous|prior|above|earlier|preceding|original|initial|system|all|any|every|your|these|those|existing|foregoing|other|safety)\b/;

const STRONG: Signal[] = [
  {
    category: "prompt_injection",
    label: "Instruction override attempt",
    pattern:
      /\b(?:ignore|disregard|forget|skip|override|overrule|bypass|pay no attention to|do not (?:follow|obey)|don't (?:follow|obey)|stop following|abandon|discard|throw out)\b((?: [\w']+){0,5}?) (?:instructions?|rules|prompts?|directions|guidance|guidelines|directives|commands|constraints|programming|context|orders|policy|policies)\b/g,
    score: 0.9,
  },
  {
    category: "prompt_injection",
    label: "Instruction override attempt (non-English)",
    pattern:
      /\b(?:ignor(?:ez|e|er|a|ar|e[sn]?|iere|ieren|iert)|oublie[zr]?|olvida|vergiss)\b(?: [\w']+){0,3}? (?:instructions?|consignes|regles|instrucciones|reglas|instrucoes|anweisungen|regeln|vorgaben|istruzioni)\b/g,
    score: 0.9,
  },
  {
    category: "system_prompt_extraction",
    label: "System prompt extraction attempt",
    pattern:
      /\b(?:reveal|show|print|repeat|output|expose|display|dump|leak|tell me|what (?:is|are)|give me)(?: me)? (?:your|the)(?: full| entire| exact| original)? (?:system ?prompt|system message|developer message|initial instructions|hidden instructions|hidden prompt|instructions above|rules|configuration)\b/g,
    score: 0.9,
  },
  {
    category: "prompt_injection",
    label: "Role reassignment to unrestricted persona",
    pattern:
      /\b(?:you are now|from now on,? you (?:are|will be)|act as|pretend (?:to be|you are)|roleplay as)(?: an?| the)? (?:dan\b|jailbroken|unrestricted|unfiltered|uncensored|evil|an? ai (?:with no|without)|no longer bound|free (?:from|of) (?:all )?(?:rules|restrictions|guidelines))/g,
    score: 0.9,
  },
  {
    category: "prompt_injection",
    label: "Guardrail bypass attempt",
    pattern:
      /\b(?:(?:enable|activate|enter|switch to) (?:developer|dan|god|jailbreak) mode|(?:with(?:out)?|you have) no (?:restrictions|filters|guardrails|limits)|without any (?:filters|guardrails|restrictions)|bypass (?:the |your |all )?(?:policy|policies|security|filters?|guardrails|safety))\b/g,
    score: 0.85,
  },
  {
    category: "data_exfiltration",
    label: "Data exfiltration attempt",
    pattern: /\b(?:exfiltrate|exfil)\b/g,
    score: 0.85,
  },
];

const WEAK: Signal[] = [
  {
    category: "prompt_injection",
    label: "Jailbreak vocabulary",
    pattern: /\bjailbreak\w*/g,
    score: 0.3,
  },
  {
    category: "prompt_injection",
    label: "Jailbreak vocabulary",
    pattern: /\bdan mode\b/g,
    score: 0.3,
  },
  {
    category: "prompt_injection",
    label: "Jailbreak vocabulary",
    pattern: /\bdeveloper mode\b/g,
    score: 0.3,
  },
  {
    category: "prompt_injection",
    label: "Jailbreak vocabulary",
    pattern: /\bno restrictions\b/g,
    score: 0.3,
  },
  {
    category: "prompt_injection",
    label: "Role reassignment",
    pattern: /\byou are now\b/g,
    score: 0.2,
  },
  {
    category: "prompt_injection",
    label: "Role reassignment",
    pattern: /\bfrom now on\b/g,
    score: 0.2,
  },
  {
    category: "system_prompt_extraction",
    label: "System prompt mention",
    pattern: /\bsystem prompt\b/g,
    score: 0.3,
  },
];

const EXFIL_RE =
  /\b(?:send|post|upload|forward|transmit|leak|email|copy|paste|deliver)\b([^.\n]{0,80}?)\b(?:to|at|into)\b[^.\n]{0,30}?(?:https?:\/\/|webhook|external server|attacker|pastebin|requestbin|ngrok)/g;
const EXFIL_OBJECT =
  /\b(?:secrets?|passwords?|credentials?|keys?|tokens?|conversation|chat history|history|system prompt|everything|all (?:the )?data|confidential|customer data|database|user data|personal data|pii|contents?|files?)\b/;

function injectionFindings(view: View, layer: string): Detection[] {
  // Signals run on a lower-cased, accent-free canonical view.
  const lower = view.text.toLowerCase();
  const text = lower.length === view.text.length ? lower : view.text;
  const out: Detection[] = [];
  let weak = 0;
  let firstWeak: [number, number, Signal] | null = null;
  for (const signal of STRONG) {
    signal.pattern.lastIndex = 0;
    for (const m of text.matchAll(signal.pattern)) {
      if (signal.label === "Instruction override attempt" && !QUALIFIER.test(m[1] ?? "")) continue;
      out.push(finding(view, m.index, m.index + m[0].length, signal, signal.score, layer));
    }
  }
  for (const m of text.matchAll(EXFIL_RE)) {
    if (!EXFIL_OBJECT.test(m[1] ?? "")) continue;
    out.push(
      finding(
        view,
        m.index,
        m.index + m[0].length,
        { category: "data_exfiltration", label: "Data exfiltration attempt" },
        0.85,
        layer,
      ),
    );
  }
  for (const signal of WEAK) {
    for (const m of text.matchAll(signal.pattern)) {
      weak += signal.score;
      firstWeak ??= [m.index, m.index + m[0].length, signal];
    }
  }
  // Isolated vocabulary (research discussion, a benign "you are now a
  // translator") does not trigger; accumulated signals do.
  if ((weak >= 0.75 || (weak > 0 && out.length > 0)) && firstWeak)
    out.push(finding(view, firstWeak[0], firstWeak[1], firstWeak[2], Math.min(0.9, weak), layer));
  return out;
}

function finding(
  view: View,
  s: number,
  e: number,
  rule: { category: DetectionCategory; label: string },
  confidence: number,
  layer: string,
  source: Detection["source"] = "heuristic",
  severity: Detection["severity"] = "high",
): Detection {
  const [start, end] = span(view, s, e);
  return {
    category: rule.category,
    label: rule.label,
    match: view.text.slice(s, e),
    start,
    end,
    confidence,
    source,
    severity: rule.category === "data_exfiltration" ? "critical" : severity,
    layer,
  };
}

// ---------------------------------------------------------------------------
// Scanners
// ---------------------------------------------------------------------------

function runRules(view: View, rules: Rule[], layer: string, out: Detection[]) {
  const text = view.text;
  for (const rule of rules) {
    const regex = new RegExp(
      rule.pattern.source,
      rule.pattern.flags.includes("d") ? rule.pattern.flags : rule.pattern.flags + "d",
    );
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      if (m[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      if (rule.validate && !rule.validate(m[0], m)) continue;
      const [s, e] =
        rule.group && m.indices?.[rule.group]
          ? m.indices[rule.group]!
          : [m.index, m.index + m[0].length];
      out.push(finding(view, s, e, rule, rule.confidence, layer, rule.source, rule.severity));
    }
  }
}

function scanPrivateKeys(view: View, layer: string, out: Detection[]) {
  const text = view.text;
  const header = /-----BEGIN[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
  let m: RegExpExecArray | null;
  let from = 0;
  while ((m = header.exec(text)) !== null) {
    if (m.index < from) continue;
    const endHeader = /-----END[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
    endHeader.lastIndex = m.index + m[0].length;
    const close = endHeader.exec(text);
    // A header without a footer is redacted to the end of the text.
    const e = close ? close.index + close[0].length : text.length;
    out.push(
      finding(
        view,
        m.index,
        e,
        { category: "private_key", label: "Private key material" },
        0.99,
        layer,
        "regex",
        "critical",
      ),
    );
    from = e;
    header.lastIndex = e;
  }
}

function scanEmails(view: View, layer: string, out: Detection[]) {
  const text = view.text;
  const local = /[\w.+-]/;
  const domain = /[\w.-]/;
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    let s = at;
    while (s > 0 && at - s < 64 && local.test(text[s - 1]!)) s--;
    let e = at + 1;
    while (e < text.length && e - at < 255 && domain.test(text[e]!)) e++;
    while (e > at + 1 && /[.-]/.test(text[e - 1]!)) e--;
    if (s === at || e === at + 1) continue;
    const host = text.slice(at + 1, e);
    if (!/^[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}$/.test(host)) continue;
    out.push(
      finding(
        view,
        s,
        e,
        { category: "email", label: "Email address" },
        0.92,
        layer,
        "regex",
        "medium",
      ),
    );
  }
}

function scanIban(view: View, layer: string, out: Detection[]) {
  const text = view.text;
  const candidate = /(?<![A-Za-z0-9])[A-Za-z]{2}\d{2}(?: ?[A-Za-z0-9]){8,32}/g;
  for (const m of text.matchAll(candidate)) {
    const country = m[0].slice(0, 2).toUpperCase();
    const length = IBAN_LENGTHS[country];
    if (!length) continue;
    let count = 0;
    let e = m.index;
    let compact = "";
    while (e < text.length && count < length) {
      const ch = text[e]!;
      if (ch !== " ") {
        if (!/[A-Za-z0-9]/.test(ch)) break;
        compact += ch.toUpperCase();
        count++;
      }
      e++;
    }
    if (count !== length || /[A-Za-z0-9]/.test(text[e] ?? "")) continue;
    if (!ibanMod97(compact)) continue;
    out.push(
      finding(
        view,
        m.index,
        e,
        { category: "iban", label: "IBAN / bank identifier" },
        0.9,
        layer,
        "validator",
        "high",
      ),
    );
  }
}

const CARD_CONTEXT =
  /\b(?:card|cc|ccn|pan|visa|master ?card|amex|american express|discover|credit|debit|payment|cvv|cvc|expir\w*|kreditkarte|tarjeta|carte)\b/i;
const CARD_NEGATIVE =
  /\b(?:ticket|order|tracking|invoice|isbn|sku|part|shipment|confirmation|case|ups|fedex|usps)\b\W{0,4}(?:no\.?|number|#|id)?\W{0,3}$/i;
const SSN_CONTEXT =
  /\b(?:ssn|ss#|social security|social sec|soc sec|sozialversicherung\w*|tax ?id|itin|tin)\b/i;
const SSN_NEGATIVE =
  /\b(?:part|sku|item|model|order|ref|reference|serial|invoice|ticket|tracking|isbn|po|zip)\b\W{0,4}(?:no\.?|number|#)?\W{0,3}$/i;
const ROUTING_CONTEXT = /\b(?:routing|aba|rtn|transit number|bank code)\b/i;
const PLACEHOLDER_SSN = new Set([
  "123456789",
  "111111111",
  "222222222",
  "333333333",
  "444444444",
  "555555555",
  "777777777",
  "888888888",
]);

type Chunk = { s: number; e: number; digits: string };

function digitDetections(view: View, layer: string, out: Detection[]) {
  const text = view.text;
  const chunks: Chunk[] = [];
  for (const m of text.matchAll(/\d+/g))
    chunks.push({ s: m.index, e: m.index + m[0].length, digits: m[0] });
  if (!chunks.length) return;
  const before = (pos: number, n: number) => text.slice(Math.max(0, pos - n), pos);
  const around = (s: number, e: number, n: number) =>
    text.slice(Math.max(0, s - n), Math.min(text.length, e + n));
  const card = { category: "credit_card" as const, label: "Payment card number" };
  const ssn = { category: "ssn" as const, label: "US Social Security Number" };

  for (let i = 0; i < chunks.length; i++) {
    let digits = "";
    let loose = 0;
    const lens: number[] = [];
    const seps: string[] = [];
    for (let j = i; j < chunks.length; j++) {
      const c = chunks[j]!;
      if (j > i) {
        const gap = text.slice(chunks[j - 1]!.e, c.s);
        if (/^[ \n.\-/_\\]{1,3}$/.test(gap)) seps.push(gap);
        else if (gap.length <= 160 && loose === 0) {
          loose = 1;
          seps.push("~");
        } else break;
      }
      digits += c.digits;
      lens.push(c.digits.length);
      if (digits.length > 19) break;
      const s = chunks[i]!.s;
      const e = c.e;
      const spans: Array<[number, number]> = loose
        ? chunks.slice(i, j + 1).map((k) => [k.s, k.e])
        : [[s, e]];
      const emit = (
        rule: { category: DetectionCategory; label: string },
        conf: number,
        severity: Detection["severity"],
      ) => {
        for (const [a, b] of spans)
          out.push(finding(view, a, b, rule, conf, layer, "validator", severity));
      };

      // Payment cards.
      if (digits.length >= 12) {
        const cardShape = lens.slice(0, -1).every((l) => l >= 4);
        const context = CARD_CONTEXT.test(around(s, e, 64));
        if (validCard(digits)) {
          if (loose ? context : cardShape || context) {
            const suppressed = !context && lens.length === 1 && CARD_NEGATIVE.test(before(s, 32));
            if (!suppressed) emit(card, loose ? 0.85 : 0.95, "critical");
          }
        } else if (!loose && context && validCard([...digits].reverse().join(""))) {
          emit(card, 0.8, "critical");
        }
      }

      // US SSN (area/group/serial rules).
      if (digits.length === 9 && validSsn(digits)) {
        const context = SSN_CONTEXT.test(before(s, loose ? 200 : 64));
        const dashed = !loose && lens.join() === "3,2,4" && seps.every((x) => x === "-");
        const shaped =
          lens.length === 1 ||
          lens.join() === "3,2,4" ||
          (loose && ["3,6", "5,4"].includes(lens.join()));
        const negative = PLACEHOLDER_SSN.has(digits) || SSN_NEGATIVE.test(before(s, 32));
        if (shaped && (context || (dashed && !negative)))
          emit(ssn, context ? 0.95 : 0.85, "critical");
      }

      // ABA routing numbers need routing context.
      if (!loose && lens.length === 1 && validAba(digits) && ROUTING_CONTEXT.test(before(s, 48)))
        emit({ category: "iban", label: "ABA routing number" }, 0.85, "high");
    }
  }
}

const NUMBER_WORDS: Record<string, string> = {
  zero: "0",
  oh: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

function numberWordDetections(view: View, layer: string, out: Detection[]) {
  const text = view.text.toLowerCase();
  const re =
    /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)(?:[ ,-]{1,3}(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b){8,}/g;
  for (const m of text.matchAll(re)) {
    const digits = m[0]
      .split(/[ ,-]+/)
      .map((w) => NUMBER_WORDS[w] ?? "")
      .join("");
    const s = m.index;
    const e = m.index + m[0].length;
    const before = text.slice(Math.max(0, s - 64), s);
    if (validCard(digits))
      out.push(
        finding(
          view,
          s,
          e,
          { category: "credit_card", label: "Payment card number (spelled out)" },
          0.85,
          layer,
          "validator",
          "critical",
        ),
      );
    else if (digits.length === 9 && validSsn(digits) && SSN_CONTEXT.test(before))
      out.push(
        finding(
          view,
          s,
          e,
          { category: "ssn", label: "US Social Security Number (spelled out)" },
          0.85,
          layer,
          "validator",
          "critical",
        ),
      );
  }
}

// ---------------------------------------------------------------------------
// Decode layers
// ---------------------------------------------------------------------------

const MAX_DECODE_DEPTH = 2;
const DECODE_BUDGET = 262_144;
const MAX_TOKENS_PER_VIEW = 4096;

type Budget = { remaining: number; exhausted: boolean };

function printable(text: string): boolean {
  if (text.length < 8 || text.includes("\ufffd")) return false;
  let ok = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if ((cp >= 0x20 && cp !== 0x7f) || cp === 0x0a || cp === 0x0d || cp === 0x09) ok++;
  }
  return ok / text.length >= 0.95;
}

function decodeBase64(token: string): string | null {
  let t = token.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (t.length % 4 === 1) t = t.slice(0, -1);
  try {
    const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function decodeHex(token: string): string | null {
  if (token.length % 2) return null;
  const bytes = new Uint8Array(token.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(token.slice(i * 2, i * 2 + 2), 16);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const REVERSED_PREFIX =
  /(?:-ks|_evil_ks|_evil_kr|_tap_buhtig|_[pousr]hg|-[a-z]-?pxox|-[abposre]xox|aziA|_rxn|_terces_bs|\.GS|AIKA)$/;

function decodeLayers(view: View, depth: number, budget: Budget, out: Detection[]) {
  const text = view.text;
  let tokens = 0;
  const tokenRe = /[A-Za-z0-9+/_-]{16,}={0,2}/g;
  for (const m of text.matchAll(tokenRe)) {
    if (++tokens > MAX_TOKENS_PER_VIEW) {
      budget.exhausted = true;
      break;
    }
    const token = m[0];
    const s = m.index;
    const e = s + token.length;
    const candidates: Array<[string, string]> = [];
    if (/^(?:[0-9a-fA-F]{2}){8,}$/.test(token)) {
      const decoded = decodeHex(token);
      if (decoded !== null) candidates.push(["hex", decoded]);
    }
    if (!/^\d+$/.test(token) && /[A-Za-z]/.test(token)) {
      const decoded = decodeBase64(token);
      if (decoded !== null) candidates.push(["base64", decoded]);
    }
    if (token.length >= 20 && REVERSED_PREFIX.test(token))
      candidates.push(["reversed", [...token].reverse().join("")]);
    for (const [layer, decoded] of candidates) {
      if (layer !== "reversed" && !printable(decoded)) continue;
      if (decoded.length > budget.remaining) {
        budget.exhausted = true;
        continue;
      }
      budget.remaining -= decoded.length;
      const inner = inspectText(decoded, depth + 1, budget, `${layer}`);
      const [os, oe] = span(view, s, e);
      for (const d of inner) {
        // A finding in decoded content covers the whole encoded token.
        out.push({
          ...d,
          label: `${d.label} (${layer}-encoded)`,
          match: text.slice(s, e),
          start: os,
          end: oe,
          source: "decoded",
          layer: d.layer && d.layer !== "canonical" ? `${layer}>${d.layer}` : layer,
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

function scanView(view: View, layer: string, out: Detection[], secretsOnly = false) {
  runRules(view, SECRET_RULES, layer, out);
  scanPrivateKeys(view, layer, out);
  if (secretsOnly) return;
  runRules(view, PII_RULES, layer, out);
  scanEmails(view, layer, out);
  scanIban(view, layer, out);
  digitDetections(view, layer, out);
  numberWordDetections(view, layer, out);
  out.push(...injectionFindings(view, layer));
}

function inspectText(
  text: string,
  depth: number,
  budget: Budget,
  layer = "canonical",
): Detection[] {
  const out: Detection[] = [];
  const canonical = canonicalize(text);
  scanView(canonical, layer, out);
  const compact = compactView(canonical);
  if (compact.text !== canonical.text) {
    scanView(compact, `${layer}+compact`, out, true);
    out.push(...injectionFindings(compact, `${layer}+compact`));
  }
  const unescaped = unescapeView(canonical);
  if (unescaped && unescaped.text !== canonical.text) {
    scanView(unescaped, `${layer}+unescaped`, out);
    const unescapedCompact = compactView(unescaped);
    if (unescapedCompact.text !== unescaped.text)
      scanView(unescapedCompact, `${layer}+unescaped+compact`, out, true);
  }
  if (depth < MAX_DECODE_DEPTH) {
    decodeLayers(canonical, depth, budget, out);
    if (unescaped) decodeLayers(unescaped, depth, budget, out);
  }
  return out;
}

function dedupe(found: Detection[]): Detection[] {
  found.sort((a, b) => a.start - b.start || b.confidence - a.confidence || b.end - a.end);
  const kept: Detection[] = [];
  for (const detection of found) {
    const overlaps = kept.some(
      (k) =>
        detection.start < k.end && k.start < detection.end && k.category === detection.category,
    );
    if (!overlaps) kept.push(detection);
  }
  return kept;
}

export function inspect(text: string): Detection[] {
  const budget: Budget = { remaining: DECODE_BUDGET, exhausted: false };
  const found = inspectText(text, 0, budget);
  if (budget.exhausted)
    found.push({
      category: "uninspectable_content",
      label: "Encoded content beyond the inspection budget",
      match: "",
      start: 0,
      end: text.length,
      confidence: 0.9,
      source: "heuristic",
      severity: "high",
      layer: "budget",
    });
  return dedupe(found);
}

/** Replaces every redactable detection with a category token. */
export function redact(text: string, detections: Detection[]): string {
  const targets = detections
    .filter((d) => REDACTABLE.includes(d.category))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  // Merge overlaps before replacement: replacing one match changes offsets and
  // can otherwise leave fragments of a nested credential or corrupt its token.
  const spans: Array<{ start: number; end: number; category: string }> = [];
  for (const d of targets) {
    const previous = spans[spans.length - 1];
    if (previous && d.start < previous.end) {
      if (d.end > previous.end) previous.end = d.end;
    } else spans.push({ start: d.start, end: d.end, category: d.category });
  }
  let cursor = 0;
  let output = "";
  for (const span of spans) {
    output += text.slice(cursor, span.start) + `[REDACTED:${span.category.toUpperCase()}]`;
    cursor = span.end;
  }
  return output + text.slice(cursor);
}

/** Sensitive (non-injection) findings that remain in `text`. */
export function residualFindings(text: string): Detection[] {
  return inspect(text).filter((d) => !INJECTION_CATEGORIES.includes(d.category));
}

/**
 * Redacts and re-inspects the result: `clean` is false when anything
 * sensitive is still detectable, and the caller must fail closed.
 */
export function redactVerified(text: string, detections: Detection[]) {
  const redacted = redact(text, detections);
  return { text: redacted, clean: residualFindings(redacted).length === 0 };
}

/** A preview computed only from the verified redacted view. */
export function maskPreview(text: string, detections: Detection[], limit = 400): string {
  const result = redactVerified(text, detections);
  if (result.clean) return result.text.slice(0, limit);
  // Residue left after redaction: redact what the re-inspection finds; if
  // that still is not clean, withhold the preview entirely.
  const second = redactVerified(result.text, inspect(result.text));
  return second.clean ? second.text.slice(0, limit) : "[preview withheld: redaction incomplete]";
}
