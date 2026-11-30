# UI audit

A read-only check of the signed-in NEXORA console. It signs in, opens every page in the
navigation and records which pages work, which show errors and which are placeholders. Use it
to see the real console before changing navigation or visuals.

- Workflow: `.github/workflows/ui-audit.yml` (manual, **Actions → UI Audit → Run workflow**)
- Script: `scripts/ui-audit.mjs` (Playwright, Chromium, 1440x900)

## Setup

| Name           | Kind                | Purpose                                                   |
| -------------- | ------------------- | --------------------------------------------------------- |
| `E2E_EMAIL`    | repository secret   | Email of a dedicated audit account                        |
| `E2E_PASSWORD` | repository secret   | Its password                                              |
| `NEXORA_HOST`  | repository variable | Default target, for example `https://console.example.com` |
| `host` (input) | workflow input      | Overrides `NEXORA_HOST` for one run                       |

If either secret or the target is missing, the workflow ends with a notice and does nothing.
The email is masked in logs; the password is never printed. The email is also masked in
screenshots and removed from the report text.

Use an account with the role whose view you want to see. The Admin nav group is hidden for
non-admin roles (a UI convenience; the server still checks every role), but the audit visits
its pages anyway, so a non-admin run records how those pages refuse access. Plan-gated
modules show an upgrade prompt on plans without the feature.

## What it does

1. Signs in through the real `/auth` form (`#email`, `#password`, the submit button) and waits
   for the console shell. If sign-in fails, the alert text is recorded and the run exits 1.
2. Builds the page list from `NAV_GROUPS` in `src/components/nexora/nav.ts` (every nav `to`
   path, grouped Monitor / Build / Govern / Insights / Admin) plus `/overview`. Routes folded
   into a nav section (each item's `also` list: route-backed tabs and legacy `/module/<slug>`
   redirects) are added as **Section** entries so old deep links are checked too. Any file in
   `src/routes/_authenticated/` that is in neither list is added and flagged **unlinked**.
   Public pages (`/`, `/auth`, `/pricing`, ...) are included too. `tests/routes.test.mjs`
   parses the same file and fails if a nav link or section route has no route file.
3. For each page: navigates, waits for network idle (20 s by default) and for the workspace or
   module loading screens to clear, then takes a full-page screenshot.
4. Takes 390x844 screenshots of `/overview` and of the open mobile sidebar.

It is read-only. It only navigates. The only form it submits is sign-in. The only control it
clicks is the mobile **Toggle navigation** button, which changes local state only. Opening a
console page still runs that page's normal read queries, including the layout's
`ensureWorkspace` call, exactly as a browser visit would.

## Reading the report

The artifact `ui-audit-<run id>` contains `report.md`, `report.json` and `screens/`. The run
summary shows the same table as `report.md`.

| Status        | Meaning                                                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `OK`          | Rendered with no error signal                                                                                              |
| `ERROR`       | Uncaught exception, router error boundary, 404 page, workspace failure, HTTP >= 400 or failed navigation                   |
| `PLACEHOLDER` | Text such as "coming soon", "not implemented", "placeholder", "TODO", "lorem ipsum", `NOT_CONFIGURED` or "Unknown module." |
| `REDIRECT`    | Ended on a different path (in `--skip-login` mode, the expected redirect to `/auth`)                                       |

**Key issues** also lists console errors, failed requests (status >= 400 or network failure;
favicon, aborted and analytics requests are ignored), `role="alert"` text, empty-state text
such as "No records yet.", pages that never reached network idle, and **generic module
template** for `/module/<slug>` pages. Those pages all share `module.$slug.tsx` and differ only
in a note and a table; they are flagged for the redesign, not counted as placeholders.

`report.json` has the full detail per page: final URL, HTTP status, every console error,
exception and failed request, h1 and document title, and load time.

Exit code: 1 if sign-in fails or any page has an uncaught exception or error boundary.
Placeholders and other issues are warnings only.

## Running locally

```bash
# Playwright must be resolvable, for example:
#   mkdir /tmp/pw && cd /tmp/pw && bun add --exact playwright@1.63.0 \
#     && ./node_modules/.bin/playwright install chromium
NODE_PATH=/tmp/pw/node_modules E2E_EMAIL=... E2E_PASSWORD=... \
  node scripts/ui-audit.mjs --base-url https://console.example.com

# Without credentials: public pages, plus a check that every console route redirects to /auth.
node scripts/ui-audit.mjs --base-url http://127.0.0.1:8787 --skip-login
```

Options: `--out <dir>` (default `ui-audit`, git-ignored) and `--timeout <ms>` (default 20000).
