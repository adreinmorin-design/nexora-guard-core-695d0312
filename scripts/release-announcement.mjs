#!/usr/bin/env node
// Release helpers for NEXORA (see docs/releasing.md).
//
//   node scripts/release-announcement.mjs <version> [--out file] [--summary file]
//       Reads the CHANGELOG section for <version> and writes release-announcement.md with a
//       LinkedIn post, an X post and a short changelog blurb. Deterministic: no network calls.
//       --summary appends the LinkedIn draft to a Markdown file (the job summary in CI).
//   node scripts/release-announcement.mjs --section <version>
//       Prints the CHANGELOG section body for <version> (used as the GitHub Release body).
//   node scripts/release-announcement.mjs --preflight <version>
//       Fails unless package.json has <version>, the CHANGELOG has a dated section for it, the tag
//       v<version> does not exist locally and <version> is newer than the latest release tag.
//       Prints latest_tag=<tag> and previous_version=<x.y.z>.
//
// Nothing here posts anywhere. The drafts are for a person to review and post.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PRODUCT = "NEXORA";
export const LIMITS = Object.freeze({ linkedin: 1300, x: 280, blurb: 600 });
export const HASHTAGS = Object.freeze(["#AIGovernance", "#AISecurity", "#LLMOps", "#AIAgents"]);
export const WHO_FOR =
  "Who it's for: teams running AI apps, agents and MCP tools that need policy, data protection, budgets and audit evidence before anything executes.";
const CATEGORY_ORDER = ["Added", "Security", "Changed", "Fixed"];
const NO_ANNOUNCE = "<!-- not-for-announcement -->";

// Hand-made tags from before semantic versioning. Only these map to a version; every other
// non-vX.Y.Z tag (such as "Nexora-Guard") is ignored.
export const LEGACY_TAGS = Object.freeze({ "v2.0": "2.0.0" });

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Parses "X.Y.Z" (an optional leading "v" is accepted). Returns null when invalid. */
export function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match = SEMVER.exec(value.trim().replace(/^v/, ""));
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function formatVersion(v) {
  return `${v.major}.${v.minor}.${v.patch}`;
}

export function compareVersions(a, b) {
  const pa = typeof a === "string" ? parseVersion(a) : a;
  const pb = typeof b === "string" ? parseVersion(b) : b;
  if (!pa || !pb) throw new Error("compareVersions needs two valid versions");
  return pa.major - pb.major || pa.minor - pb.minor || pa.patch - pb.patch;
}

/** Returns the version for a release tag "vX.Y.Z", or null for any other tag. */
export function parseSemverTag(tag) {
  if (typeof tag !== "string" || !/^v\d/.test(tag)) return null;
  return parseVersion(tag);
}

/**
 * Picks the latest release tag. Only strict "vX.Y.Z" tags count; when none exists, the newest
 * legacy tag from LEGACY_TAGS (v2.0 = 2.0.0) is the baseline. Returns null when neither exists.
 */
export function selectLatestTag(tags) {
  let best = null;
  for (const tag of tags) {
    const version = parseSemverTag(tag);
    if (version && (!best || compareVersions(version, best.version) > 0)) {
      best = { tag, version };
    }
  }
  if (!best) {
    for (const tag of tags) {
      const legacy = LEGACY_TAGS[tag];
      if (legacy && (!best || compareVersions(legacy, best.version) > 0)) {
        best = { tag, version: parseVersion(legacy) };
      }
    }
  }
  return best ? { tag: best.tag, version: formatVersion(best.version) } : null;
}

/** Returns the next version after `current` for a patch, minor or major bump. */
export function bumpVersion(current, bump) {
  const v = parseVersion(current);
  if (!v) throw new Error(`Invalid version: ${current}`);
  if (bump === "major") return `${v.major + 1}.0.0`;
  if (bump === "minor") return `${v.major}.${v.minor + 1}.0`;
  if (bump === "patch") return `${v.major}.${v.minor}.${v.patch + 1}`;
  throw new Error(`Unknown bump: ${bump}`);
}

/**
 * Extracts "## [X.Y.Z] - YYYY-MM-DD" from a Keep-a-Changelog file. Throws when the section is
 * missing, undated or empty.
 */
export function extractChangelogSection(changelog, version) {
  if (!parseVersion(version)) throw new Error(`Invalid version: ${version}`);
  const lines = changelog.replace(/\r\n/g, "\n").split("\n");
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const heading = new RegExp(`^## \\[${escaped}\\](?:\\s+-\\s+(\\d{4}-\\d{2}-\\d{2}))?\\s*$`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const date = heading.exec(lines[start])?.[1];
  if (!date) throw new Error(`CHANGELOG.md section ${version} has no release date`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^## /.test(lines[i]) || /^\[[^\]]+\]:\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  if (!body) throw new Error(`CHANGELOG.md section ${version} is empty`);
  return { version, date, body };
}

/** Splits a section body into its summary paragraph and bullet entries per category. */
export function parseSection(body) {
  const entries = [];
  const summary = [];
  let category = null;
  let current = null;
  for (const line of body.split("\n")) {
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (h3) {
      category = h3[1];
      current = null;
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet && category) {
      current = { category, text: bullet[1] };
      entries.push(current);
      continue;
    }
    if (current && /^\s+\S/.test(line)) {
      current.text += ` ${line.trim()}`;
      continue;
    }
    if (!category && line.trim()) summary.push(line.trim());
    if (!line.trim()) current = null;
  }
  return {
    summary: summary.join(" "),
    entries: entries.map((entry) => {
      const announce = !entry.text.includes(NO_ANNOUNCE);
      const text = entry.text.replace(NO_ANNOUNCE, "").trim();
      const bold = /^\*\*(.+?)\*\*/.exec(text);
      return { category: entry.category, text, headline: bold ? bold[1] : text, announce };
    }),
  };
}

/** Removes Markdown syntax so text reads cleanly in a social post. */
export function toPlainText(markdown) {
  // Plain-text output: drop comments until none remain, then every angle bracket.
  let text = markdown;
  let previous;
  do {
    previous = text;
    text = text.replace(/<!--[\s\S]*?--!?>/g, "");
  } while (text !== previous);
  return text
    .replace(/[<>]/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}/, // OpenAI-style keys
  /\bsk_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\bnxr_[A-Za-z0-9_-]{6,}/, // NEXORA agent credentials
  /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]+/, // Supabase keys
  /\bAIza[0-9A-Za-z_-]{20,}/, // Google API keys
  /\bgh[opusr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access keys
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWTs
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|token|password|passwd|bearer)\s*[:=]\s*\S+/i,
];

const INTERNAL_PATTERNS = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, "database id"],
  [/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i, "commit or object id"],
  [/\b\d{7,}\b/, "run or record id"],
  [/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/, "environment variable or status code"],
  [/\b(?:not[ _-]?verified|unverified|verification ledger|run[ _]id|job[ _]id)\b/i, "status"],
  [/\b(?:not yet|not deployed|work in progress|WIP|TODO|TBD)\b/i, "in-progress wording"],
  [/\b(?:pivwdmtcfzanrcbpkdqn|supabase\.co|service[_ ]role)\b/i, "backend detail"],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/, "email address"],
  [/\b[\w.-]+\/[\w./-]+\.(?:ts|tsx|js|mjs|sql|ya?ml|json|sh)\b/, "file path"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/, "IP address"],
  [/\blocalhost\b/i, "hostname"],
];

const URL_PATTERN = /\bhttps?:\/\/[^\s)<>\]"']+/gi;
const HOST_PATTERN =
  /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|dev|app|co|ai|cloud|sh|shop|xyz|site|tech|info|biz|me|us|uk|de|internal|local|lan|corp|test|invalid)\b/gi;

const INTERNAL_SUFFIX_HOST_PATTERN =
  /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:staging|stage|stg|prod|production|preprod|qa|uat|sandbox|svc|cluster|intra|intranet|private|home|example|localdomain)\b/gi;
const MULTI_LABEL_HOST_PATTERN = /\b[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){2,}\b/gi;

/**
 * Lists everything in `text` that must never appear in a public announcement: secret-looking
 * strings, database/run/commit ids, status codes, in-progress wording, file paths, and any
 * hostname or URL other than the public site's.
 */
export function findInternalLeaks(text, allowedHost) {
  const leaks = [];
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) leaks.push(`secret-like value (${pattern.source.slice(0, 24)})`);
  }
  for (const [pattern, label] of INTERNAL_PATTERNS) {
    if (pattern.test(text)) leaks.push(label);
  }
  const allowed = allowedHost ? allowedHost.toLowerCase() : null;
  for (const url of text.match(URL_PATTERN) ?? []) {
    let host = null;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      // fall through: unparseable URLs are leaks
    }
    if (!host || host !== allowed) leaks.push(`url ${host ?? url}`);
  }
  const withoutAllowedUrls = text.replace(URL_PATTERN, " ");
  const hosts = new Set([
    ...(withoutAllowedUrls.match(HOST_PATTERN) ?? []),
    // Suffixes outside the public-TLD list that name internal environments.
    ...(withoutAllowedUrls.match(INTERNAL_SUFFIX_HOST_PATTERN) ?? []),
    // Any name with three or more labels (a.b.c) is treated as a hostname.
    ...(withoutAllowedUrls.match(MULTI_LABEL_HOST_PATTERN) ?? []),
  ]);
  for (const host of hosts) {
    if (host.toLowerCase() !== allowed) leaks.push(`hostname ${host}`);
  }
  return leaks;
}

/** Normalizes the public site URL (NEXORA_HOST or the README "Live site" link) to an https origin. */
export function normalizeSiteUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let raw = value.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("The public site URL is not a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("The public site URL must use https");
  if (url.username || url.password)
    throw new Error("The public site URL must not hold credentials");
  if (url.port) throw new Error("The public site URL must not set a port");
  if (/^[\d.]+$/.test(url.hostname) || url.hostname.includes(":") || !url.hostname.includes(".")) {
    throw new Error("The public site URL must be a public hostname");
  }
  if (
    url.hostname === "localhost" ||
    /\.(?:local|internal|lan|corp|test|invalid)$/.test(url.hostname)
  ) {
    throw new Error("The public site URL must be a public hostname");
  }
  return url.origin;
}

export function siteUrlFromReadme(readme) {
  const match = /^\**Live site:\**\s*<?(https:\/\/[^\s>)]+)>?/m.exec(readme);
  return match ? match[1] : null;
}

export function resolveSiteUrl({ env = {}, readme = "" } = {}) {
  const site =
    normalizeSiteUrl(env.NEXORA_HOST ?? "") ?? normalizeSiteUrl(siteUrlFromReadme(readme) ?? "");
  if (!site) {
    throw new Error("No public site URL: set NEXORA_HOST or add a 'Live site:' line to README.md");
  }
  return site;
}

const charCount = (text) => [...text].length;

/**
 * X's weighted length (twitter-text v3): code points in the Latin and general-punctuation
 * ranges weigh 1, everything else (CJK, emoji, ...) weighs 2, and every URL counts as 23.
 */
export function xWeightedLength(text) {
  let weight = 0;
  const withoutUrls = text.replace(URL_PATTERN, () => {
    weight += 23;
    return "";
  });
  for (const ch of withoutUrls) {
    const cp = ch.codePointAt(0);
    const light =
      (cp >= 0 && cp <= 4351) ||
      (cp >= 8192 && cp <= 8205) ||
      (cp >= 8208 && cp <= 8223) ||
      (cp >= 8242 && cp <= 8247);
    weight += light ? 1 : 2;
  }
  return weight;
}

const draftLength = (name, text) => (name === "x" ? xWeightedLength(text) : charCount(text));

function stripTrailingPeriod(text) {
  return text.replace(/[.\s]+$/, "");
}

/** Selects announcement highlights: safe, announceable headlines in category order. */
export function selectHighlights(entries, allowedHost) {
  const ordered = [
    ...CATEGORY_ORDER.flatMap((category) => entries.filter((e) => e.category === category)),
    ...entries.filter((e) => !CATEGORY_ORDER.includes(e.category)),
  ];
  const highlights = [];
  const rejected = [];
  for (const entry of ordered) {
    if (!entry.announce) continue;
    const headline = stripTrailingPeriod(toPlainText(entry.headline));
    if (!headline) continue;
    // Check the whole entry, not just the headline: an entry that mentions an internal detail
    // anywhere is left out rather than trimmed into something misleading.
    const leaks = findInternalLeaks(`${headline} ${toPlainText(entry.text)}`, allowedHost);
    if (leaks.length) rejected.push({ headline, leaks });
    else highlights.push(headline);
  }
  return { highlights, rejected };
}

function buildLinkedIn({ version, hook, highlights, siteUrl }) {
  for (let count = Math.min(5, highlights.length); count >= 1; count -= 1) {
    const text = [
      hook,
      "",
      `What's new in v${version}:`,
      ...highlights.slice(0, count).map((h) => `• ${h}`),
      "",
      WHO_FOR,
      "",
      `See it in action: ${siteUrl}`,
      "",
      HASHTAGS.join(" "),
    ].join("\n");
    if (charCount(text) <= LIMITS.linkedin) return text;
  }
  throw new Error(`LinkedIn post exceeds ${LIMITS.linkedin} characters even with one highlight`);
}

function buildX({ version, highlights, siteUrl }) {
  const tags = HASHTAGS.slice(0, 2).join(" ");
  for (let count = Math.min(3, highlights.length); count >= 0; count -= 1) {
    const lines = [`${PRODUCT} v${version} is out.`, ""];
    if (count) lines.push(...highlights.slice(0, count).map((h) => `• ${h}`), "");
    lines.push(`${siteUrl} ${tags}`);
    const text = lines.join("\n");
    if (xWeightedLength(text) <= LIMITS.x) return text;
  }
  throw new Error(`X post exceeds ${LIMITS.x} characters`);
}

function buildBlurb({ version, date, summary, highlights }) {
  for (let count = Math.min(4, highlights.length); count >= 1; count -= 1) {
    const intro = summary ? `${summary} ` : "";
    const text = `${PRODUCT} v${version} (${date}). ${intro}Highlights: ${highlights
      .slice(0, count)
      .join("; ")}.`;
    if (charCount(text) <= LIMITS.blurb) return text;
  }
  throw new Error(`Changelog blurb exceeds ${LIMITS.blurb} characters`);
}

/**
 * Builds the three drafts from a CHANGELOG section. Throws if no safe highlight remains, if a
 * draft cannot fit its limit, or if any draft still contains an internal detail.
 */
export function buildAnnouncement({ section, siteUrl }) {
  const site = normalizeSiteUrl(siteUrl);
  if (!site) throw new Error("A public site URL is required");
  const host = new URL(site).hostname;
  const { summary: rawSummary, entries } = parseSection(section.body);
  const { highlights, rejected } = selectHighlights(entries, host);
  if (!highlights.length) {
    throw new Error(`CHANGELOG section ${section.version} has no announceable highlights`);
  }
  let summary = toPlainText(rawSummary);
  if (summary && (findInternalLeaks(summary, host).length || charCount(summary) > 280))
    summary = "";
  const hook = summary
    ? `${PRODUCT} v${section.version} is out. ${summary}`
    : `${PRODUCT} v${section.version} is out.`;

  const drafts = {
    linkedin: buildLinkedIn({ version: section.version, hook, highlights, siteUrl: site }),
    x: buildX({ version: section.version, highlights, siteUrl: site }),
    blurb: buildBlurb({ version: section.version, date: section.date, summary, highlights }),
  };
  for (const [name, text] of Object.entries(drafts)) {
    const leaks = findInternalLeaks(text, host);
    if (leaks.length)
      throw new Error(`The ${name} draft contains internal details: ${leaks.join(", ")}`);
    if (draftLength(name, text) > LIMITS[name])
      throw new Error(`The ${name} draft exceeds ${LIMITS[name]}`);
  }
  return { ...drafts, highlights, rejected, siteUrl: site };
}

export function renderMarkdown({ version, date, drafts }) {
  const block = (text) => ["```text", text, "```"].join("\n");
  return [
    `# ${PRODUCT} v${version} release announcement drafts`,
    "",
    `Generated from CHANGELOG.md (${date}). Review before posting; nothing is posted automatically.`,
    "",
    `## LinkedIn (${charCount(drafts.linkedin)}/${LIMITS.linkedin} characters)`,
    "",
    block(drafts.linkedin),
    "",
    `## X / Twitter (${xWeightedLength(drafts.x)}/${LIMITS.x} weighted characters)`,
    "",
    block(drafts.x),
    "",
    `## Changelog blurb (${charCount(drafts.blurb)}/${LIMITS.blurb} characters)`,
    "",
    block(drafts.blurb),
    "",
  ].join("\n");
}

function readGitTags(cwd) {
  const out = execFileSync("git", ["tag", "--list"], { cwd, encoding: "utf8" });
  return out
    .split("\n")
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Checks a requested release against package.json, CHANGELOG.md and the existing tags. */
export function preflight({ version, packageJson, changelog, tags }) {
  if (!parseVersion(version) || version.startsWith("v")) {
    throw new Error(`Version must be X.Y.Z (got "${version}")`);
  }
  const pkgVersion = JSON.parse(packageJson).version;
  if (pkgVersion !== version) {
    throw new Error(`package.json version is ${pkgVersion ?? "(missing)"}, expected ${version}`);
  }
  extractChangelogSection(changelog, version);
  if (tags.includes(`v${version}`)) throw new Error(`Tag v${version} already exists`);
  const latest = selectLatestTag(tags);
  if (latest && compareVersions(version, latest.version) <= 0) {
    throw new Error(`Version ${version} is not newer than ${latest.tag} (${latest.version})`);
  }
  return latest;
}

function parseArgs(argv) {
  const args = { positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (["--out", "--summary", "--section", "--preflight", "--root"].includes(arg)) {
      args[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      args.positional.push(arg);
    }
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  const root = resolve(args.root ?? process.cwd());
  const read = (name) => readFileSync(resolve(root, name), "utf8");

  if (args.preflight) {
    const latest = preflight({
      version: args.preflight,
      packageJson: read("package.json"),
      changelog: read("CHANGELOG.md"),
      tags: readGitTags(root),
    });
    console.log(`latest_tag=${latest?.tag ?? ""}`);
    console.log(`previous_version=${latest?.version ?? ""}`);
    return;
  }
  if (args.section) {
    process.stdout.write(`${extractChangelogSection(read("CHANGELOG.md"), args.section).body}\n`);
    return;
  }

  const version = (args.positional[0] ?? "").replace(/^v/, "");
  if (!parseVersion(version)) {
    throw new Error("Usage: release-announcement.mjs <X.Y.Z> [--out file] [--summary file]");
  }
  const section = extractChangelogSection(read("CHANGELOG.md"), version);
  const siteUrl = resolveSiteUrl({ env: process.env, readme: read("README.md") });
  const drafts = buildAnnouncement({ section, siteUrl });
  for (const { headline, leaks } of drafts.rejected) {
    console.error(`Left out of the announcement (${leaks.join(", ")}): ${headline}`);
  }
  const out = resolve(root, args.out ?? "release-announcement.md");
  writeFileSync(out, renderMarkdown({ version, date: section.date, drafts }));
  console.log(`Wrote ${out}`);
  if (args.summary) {
    appendFileSync(
      args.summary,
      [
        `## LinkedIn draft for v${version}`,
        "",
        "Copy, review and post manually. Nothing has been posted.",
        "",
        "```text",
        drafts.linkedin,
        "```",
        "",
      ].join("\n"),
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`release-announcement: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
