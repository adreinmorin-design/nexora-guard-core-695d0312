import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LIMITS,
  buildAnnouncement,
  bumpVersion,
  compareVersions,
  extractChangelogSection,
  findInternalLeaks,
  normalizeSiteUrl,
  parseSemverTag,
  parseVersion,
  preflight,
  renderMarkdown,
  resolveSiteUrl,
  selectLatestTag,
  xWeightedLength,
} from "../scripts/release-announcement.mjs";

const SITE = "https://nexora-guard.example.com";
const chars = (text) => [...text].length;

const CHANGELOG = `# Changelog

## [Unreleased]

- **Something in progress.**

## [2.2.0] - 2026-12-10

A short summary of the release.

### Added

- **Faster approvals for reviewers.** Approvers see pending items first.
- **Export to NDJSON.** Download records for your SIEM.

### Fixed

- **Charts render on small screens.** No more clipped axes.

## [2.1.0] - 2026-11-30

### Added

- **Older feature.** Details.

[Unreleased]: https://github.com/o/r/compare/v2.2.0...HEAD
[2.2.0]: https://github.com/o/r/compare/v2.1.0...v2.2.0
`;

test("parseVersion accepts X.Y.Z and an optional leading v only", () => {
  assert.deepEqual(parseVersion("2.1.0"), { major: 2, minor: 1, patch: 0 });
  assert.deepEqual(parseVersion("v10.0.12"), { major: 10, minor: 0, patch: 12 });
  for (const bad of [
    "2.0",
    "2",
    "v2.0",
    "2.1.0-rc.1",
    "02.1.0",
    "2.1.0.0",
    "Nexora-Guard",
    "",
    null,
  ]) {
    assert.equal(parseVersion(bad), null, String(bad));
  }
});

test("parseSemverTag only accepts vX.Y.Z tags", () => {
  assert.deepEqual(parseSemverTag("v2.1.0"), { major: 2, minor: 1, patch: 0 });
  assert.equal(parseSemverTag("2.1.0"), null);
  assert.equal(parseSemverTag("v2.0"), null);
  assert.equal(parseSemverTag("Nexora-Guard"), null);
  assert.equal(parseSemverTag("v2.1.0-beta"), null);
});

test("compareVersions and bumpVersion follow semver ordering", () => {
  assert.ok(compareVersions("2.10.0", "2.9.9") > 0);
  assert.ok(compareVersions("3.0.0", "2.99.99") > 0);
  assert.equal(compareVersions("2.1.0", "v2.1.0"), 0);
  assert.equal(bumpVersion("2.1.3", "patch"), "2.1.4");
  assert.equal(bumpVersion("2.1.3", "minor"), "2.2.0");
  assert.equal(bumpVersion("2.1.3", "major"), "3.0.0");
  assert.throws(() => bumpVersion("2.1", "patch"), /Invalid version/);
  assert.throws(() => bumpVersion("2.1.0", "huge"), /Unknown bump/);
});

test("selectLatestTag ignores non-semver tags and treats v2.0 as 2.0.0 only as a fallback", () => {
  assert.deepEqual(selectLatestTag(["Nexora-Guard", "v2.0"]), { tag: "v2.0", version: "2.0.0" });
  assert.equal(selectLatestTag(["Nexora-Guard"]), null);
  assert.equal(selectLatestTag([]), null);
  assert.deepEqual(selectLatestTag(["Nexora-Guard", "v2.0", "v2.1.0"]), {
    tag: "v2.1.0",
    version: "2.1.0",
  });
  assert.deepEqual(
    selectLatestTag(["v2.9.0", "v2.10.0", "v2.10.0-rc.1", "v3.0", "release-9", "v2.0"]),
    { tag: "v2.10.0", version: "2.10.0" },
  );
});

test("preflight requires matching package.json, a changelog section and a new, newer tag", () => {
  const pkg = (version) => JSON.stringify({ name: "x", version });
  const tags = ["Nexora-Guard", "v2.0", "v2.1.0"];
  assert.deepEqual(
    preflight({ version: "2.2.0", packageJson: pkg("2.2.0"), changelog: CHANGELOG, tags }),
    {
      tag: "v2.1.0",
      version: "2.1.0",
    },
  );
  assert.throws(
    () => preflight({ version: "2.2.0", packageJson: pkg("2.1.0"), changelog: CHANGELOG, tags }),
    /package\.json version is 2\.1\.0, expected 2\.2\.0/,
  );
  assert.throws(
    () => preflight({ version: "2.3.0", packageJson: pkg("2.3.0"), changelog: CHANGELOG, tags }),
    /no section for 2\.3\.0/,
  );
  assert.throws(
    () => preflight({ version: "2.1.0", packageJson: pkg("2.1.0"), changelog: CHANGELOG, tags }),
    /Tag v2\.1\.0 already exists/,
  );
  assert.throws(
    () =>
      preflight({
        version: "2.1.0",
        packageJson: pkg("2.1.0"),
        changelog: CHANGELOG,
        tags: ["v2.0", "v2.5.0"],
      }),
    /not newer than v2\.5\.0/,
  );
  assert.throws(
    () => preflight({ version: "v2.2.0", packageJson: pkg("2.2.0"), changelog: CHANGELOG, tags }),
    /Version must be X\.Y\.Z/,
  );
  assert.throws(
    () => preflight({ version: "2.2.0", packageJson: "{}", changelog: CHANGELOG, tags }),
    /\(missing\)/,
  );
});

test("extractChangelogSection returns only the requested dated section", () => {
  const section = extractChangelogSection(CHANGELOG, "2.2.0");
  assert.equal(section.date, "2026-12-10");
  assert.match(section.body, /^A short summary/);
  assert.match(section.body, /Charts render on small screens/);
  assert.doesNotMatch(section.body, /Older feature|Something in progress|\[2\.2\.0\]:/);

  const last = extractChangelogSection(CHANGELOG, "2.1.0");
  assert.match(last.body, /Older feature/);
  assert.doesNotMatch(last.body, /compare/);
});

test("extractChangelogSection fails for missing, undated, empty or invalid sections", () => {
  assert.throws(() => extractChangelogSection(CHANGELOG, "9.9.9"), /no section for 9\.9\.9/);
  assert.throws(() => extractChangelogSection(CHANGELOG, "2.2"), /Invalid version/);
  assert.throws(
    () => extractChangelogSection("## [3.0.0]\n\n### Added\n\n- **X.**\n", "3.0.0"),
    /no release date/,
  );
  assert.throws(
    () =>
      extractChangelogSection("## [3.0.0] - 2026-12-01\n\n## [2.0.0] - 2026-11-29\n- x\n", "3.0.0"),
    /is empty/,
  );
  // "2.1.0" must not match "2.1.01" or "2x1y0".
  assert.throws(
    () => extractChangelogSection("## [2x1y0] - 2026-01-01\n- a\n", "2.1.0"),
    /no section/,
  );
});

test("the real CHANGELOG has a dated 2.1.0 section matching package.json", () => {
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const section = extractChangelogSection(changelog, pkg.version);
  for (const heading of ["### Added", "### Changed", "### Fixed", "### Security"]) {
    assert.ok(section.body.includes(heading), heading);
  }
  assert.match(changelog, /^## \[Unreleased\]$/m);
  assert.doesNotMatch(section.body, /RUNTIME_VERIFIED|NOT_VERIFIED/);
});

test("announcement drafts stay within LinkedIn, X and blurb limits", () => {
  const drafts = buildAnnouncement({
    section: extractChangelogSection(CHANGELOG, "2.2.0"),
    siteUrl: SITE,
  });
  assert.ok(chars(drafts.linkedin) <= LIMITS.linkedin);
  assert.ok(chars(drafts.x) <= LIMITS.x);
  assert.ok(chars(drafts.blurb) <= LIMITS.blurb);
  assert.match(drafts.linkedin, /^NEXORA v2\.2\.0 is out\. A short summary/);
  assert.match(
    drafts.linkedin,
    /• Faster approvals for reviewers\n• Export to NDJSON\n• Charts render/,
  );
  assert.match(drafts.linkedin, /Who it's for:/);
  assert.ok(drafts.linkedin.includes(`See it in action: ${SITE}`));
  const tags = drafts.linkedin.match(/#\w+/g);
  assert.ok(tags.length >= 3 && tags.length <= 5, tags.join(" "));
  assert.ok(
    drafts.x.split(/\s+/).some((word) => word === SITE),
    drafts.x,
  );
  assert.match(drafts.blurb, /^NEXORA v2\.2\.0 \(2026-12-10\)\./);
});

test("long changelogs are trimmed to fit, never truncated mid-sentence", () => {
  const long =
    "Reviewers get a much clearer queue with richer context for every pending item".repeat(1);
  const bullets = Array.from({ length: 12 }, (_, i) => `- **${long} number ${i + 1}.** Detail.`);
  const summary = "This release focuses on reviewers. ".repeat(7).trim();
  const changelog = `## [4.0.0] - 2027-01-01\n\n${summary}\n\n### Added\n\n${bullets.join("\n")}\n`;
  const drafts = buildAnnouncement({
    section: extractChangelogSection(changelog, "4.0.0"),
    siteUrl: SITE,
  });
  assert.ok(chars(drafts.linkedin) <= LIMITS.linkedin, String(chars(drafts.linkedin)));
  assert.ok(chars(drafts.x) <= LIMITS.x, String(chars(drafts.x)));
  assert.ok(chars(drafts.blurb) <= LIMITS.blurb, String(chars(drafts.blurb)));
  const linkedinBullets = drafts.linkedin.split("\n").filter((l) => l.startsWith("• "));
  assert.ok(linkedinBullets.length >= 1 && linkedinBullets.length <= 5);
  for (const line of linkedinBullets) assert.match(line, /number \d+$/);
});

test("a highlight too long for any LinkedIn post fails instead of producing an over-limit draft", () => {
  const huge = "word ".repeat(400).trim();
  const changelog = `## [5.0.0] - 2027-02-01\n\n### Added\n\n- **${huge}.** Detail.\n`;
  assert.throws(
    () =>
      buildAnnouncement({ section: extractChangelogSection(changelog, "5.0.0"), siteUrl: SITE }),
    /exceeds 1300/,
  );
});

test("the real 2.1.0 announcement fits all limits and leaks nothing", () => {
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const siteUrl = resolveSiteUrl({ env: {}, readme });
  const section = extractChangelogSection(changelog, "2.1.0");
  const drafts = buildAnnouncement({ section, siteUrl });
  const host = new URL(siteUrl).hostname;
  for (const name of ["linkedin", "x", "blurb"]) {
    assert.ok(chars(drafts[name]) <= LIMITS[name], name);
    assert.deepEqual(findInternalLeaks(drafts[name], host), [], name);
  }
  assert.equal(drafts.rejected.length, 0);
  assert.ok(drafts.highlights.length >= 3);
  // The UI audit entry is marked not-for-announcement.
  assert.doesNotMatch(drafts.linkedin, /UI audit/);
  const md = renderMarkdown({ version: "2.1.0", date: section.date, drafts });
  assert.match(md, /## LinkedIn \(\d+\/1300 characters\)/);
  assert.match(md, /nothing is posted automatically/);
});

test("injected secrets, internal hosts, ids and status codes are stripped from the drafts", () => {
  const fakeKey = "sk-proj-" + "A1b2C3d4E5f6G7h8I9j0K1l2";
  const fakeGoogleKey = "AIza" + "SyD3adB33fC0ffee0123456789abcde";
  const changelog = `## [6.0.0] - 2027-03-01

Summary that mentions https://db.internal.example.net/admin and should be dropped.

### Added

- **Safe headline one.** Plain details.
- **Rotated the key ${fakeKey}.** Oops.
- **Faster dashboards.** Served from internal-db.corp:5432 and grafana.acme.internal.
- **Linked to run 46506176342.** Evidence.
- **Org 9949362e-405f-4fef-9596-12d47f4239b7 migrated.** Detail.
- **Feature flag.** Status NOT_VERIFIED until checked.
- **Gemini wiring.** Uses GOOGLE_AI_API_KEY=${fakeGoogleKey}.
- **Docs.** See https://staging.nexora-guard.example.com/v1 for details.
- **Commit cleanup.** Reverted 9fa2448 on main.
- **Safe headline two.** More plain details.
`;
  const drafts = buildAnnouncement({
    section: extractChangelogSection(changelog, "6.0.0"),
    siteUrl: SITE,
  });
  const all = [drafts.linkedin, drafts.x, drafts.blurb].join("\n");
  for (const forbidden of [
    fakeKey,
    fakeGoogleKey,
    "GOOGLE_AI_API_KEY",
    "internal",
    "corp",
    "46506176342",
    "9949362e",
    "NOT_VERIFIED",
    "staging.",
    "9fa2448",
    "Rotated the key",
    "Faster dashboards",
    "Summary that mentions",
  ]) {
    assert.ok(!all.includes(forbidden), `draft leaked ${forbidden}`);
  }
  assert.deepEqual(drafts.highlights, ["Safe headline one", "Safe headline two"]);
  assert.equal(drafts.rejected.length, 8);
  assert.match(drafts.linkedin, /^NEXORA v6\.0\.0 is out\.\n/);
});

test("a release whose every highlight is internal is rejected outright", () => {
  const changelog = `## [7.0.0] - 2027-04-01\n\n### Fixed\n\n- **Patched token=abc123secretvalue.** x\n- **Moved db to 10.0.0.12.** y\n`;
  assert.throws(
    () =>
      buildAnnouncement({ section: extractChangelogSection(changelog, "7.0.0"), siteUrl: SITE }),
    /no announceable highlights/,
  );
});

test("findInternalLeaks allows only the public site host", () => {
  const host = "nexora-guard.example.com";
  assert.deepEqual(findInternalLeaks(`Try it: https://${host}`, host), []);
  assert.deepEqual(findInternalLeaks("Works with Node and Python SDKs.", host), []);
  assert.ok(findInternalLeaks("Try https://evil.example.org", host).length > 0);
  assert.ok(findInternalLeaks("Hosted on project.supabase.co", host).length > 0);
  assert.ok(findInternalLeaks("Contact ops@example.com", host).length > 0);
  assert.ok(
    findInternalLeaks("Bearer: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0", host).length > 0,
  );
  assert.ok(findInternalLeaks("Agent key nxr_live_abcdef123456", host).length > 0);
  assert.ok(findInternalLeaks("See src/lib/safe-next.ts", host).length > 0);
  assert.ok(findInternalLeaks("Still work in progress", host).length > 0);
});

test("the site URL must be a public https origin", () => {
  assert.equal(normalizeSiteUrl("nexora-guard.example.com/"), "https://nexora-guard.example.com");
  assert.equal(
    normalizeSiteUrl("https://nexora-guard.example.com/pricing"),
    "https://nexora-guard.example.com",
  );
  assert.equal(normalizeSiteUrl(""), null);
  for (const bad of [
    "http://nexora-guard.example.com",
    "https://user:pass@nexora-guard.example.com",
    "https://10.0.0.5",
    "https://localhost",
    "https://nexora.internal",
    "https://nexora-guard.example.com:8443",
  ]) {
    assert.throws(() => normalizeSiteUrl(bad), /public site URL/, bad);
  }
  assert.equal(
    resolveSiteUrl({
      env: { NEXORA_HOST: "nexora.example.com" },
      readme: "Live site: <https://other.example.com>",
    }),
    "https://nexora.example.com",
  );
  assert.equal(
    resolveSiteUrl({ env: {}, readme: "Live site: <https://other.example.com>" }),
    "https://other.example.com",
  );
  // The README styles the line in bold.
  assert.equal(
    resolveSiteUrl({
      env: {},
      readme: "**Live site:** <https://other.example.com> · **Status:** pilot.",
    }),
    "https://other.example.com",
  );
  assert.equal(
    resolveSiteUrl({
      env: {},
      readme: readFileSync(new URL("../README.md", import.meta.url), "utf8"),
    }),
    "https://nexora-guard.adreinmorin.workers.dev",
  );
  assert.throws(() => resolveSiteUrl({ env: {}, readme: "# Nothing" }), /No public site URL/);
});

test("bare internal hostnames outside the public-TLD list are detected", () => {
  for (const text of [
    "Calls now go through gateway.staging first",
    "Mirrors api.prod for reads",
    "Served from edge.eu.mesh",
  ]) {
    assert.ok(
      findInternalLeaks(text, "nexora-guard.example.com").some((l) => l.startsWith("hostname")),
      text,
    );
  }
  // Ordinary prose and product names are not hostnames.
  assert.deepEqual(
    findInternalLeaks("Works with Node.js and Next.js apps", "nexora-guard.example.com"),
    [],
  );
});

test("X drafts are measured with X's weighted length", () => {
  assert.equal(xWeightedLength("abc"), 3);
  assert.equal(xWeightedLength("界界"), 4);
  assert.equal(xWeightedLength("🚀"), 2);
  assert.equal(
    xWeightedLength("see https://nexora-guard.example.com/some/long/path now"),
    4 + 23 + 4,
  );
  const cjk = "界".repeat(90);
  const changelog = `# Changelog

## [9.9.9] - 2026-12-01

Summary line.

### Added

- **${cjk} one.** Body.
- **${cjk} two.** Body.
- **${cjk} three.** Body.
`;
  const result = buildAnnouncement({
    section: extractChangelogSection(changelog, "9.9.9"),
    siteUrl: SITE,
  });
  assert.ok(xWeightedLength(result.x) <= LIMITS.x, `weighted ${xWeightedLength(result.x)}`);
});
