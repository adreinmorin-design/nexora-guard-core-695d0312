import test from "node:test";
import assert from "node:assert/strict";
import { resolvePublicSupabaseConfig } from "../src/integrations/supabase/public-config.ts";

test("public Supabase config prefers Vite browser values", () => {
  const config = resolvePublicSupabaseConfig(
    {
      VITE_SUPABASE_URL: "https://browser.example.supabase.co",
      VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_browser",
    },
    {
      SUPABASE_URL: "https://server.example.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_server",
    },
  );

  assert.equal(config.url, "https://browser.example.supabase.co");
  assert.equal(config.publishableKey, "sb_publishable_browser");
  assert.deepEqual(config.missing, []);
});

test("public Supabase config safely falls back to server values", () => {
  const config = resolvePublicSupabaseConfig(undefined, {
    SUPABASE_URL: "https://server.example.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_server",
  });

  assert.equal(config.url, "https://server.example.supabase.co");
  assert.equal(config.publishableKey, "sb_publishable_server");
  assert.deepEqual(config.missing, []);
});

test("public Supabase config has no hard-coded project fallback", () => {
  const config = resolvePublicSupabaseConfig({}, {});

  assert.equal(config.url, undefined);
  assert.equal(config.publishableKey, undefined);
  assert.deepEqual(config.missing, ["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY"]);
});

test("auth error mapping hides the signup trigger failure behind a non-enumerating message", async () => {
  const { authErrorMessage, SIGNUP_REJECTED_MESSAGE } =
    await import("../src/lib/auth-error-message.ts");
  // Supabase Auth surfaces the one-account-per-email trigger as this 500.
  assert.equal(
    authErrorMessage(new Error("Database error saving new user")),
    SIGNUP_REJECTED_MESSAGE,
  );
  assert.doesNotMatch(SIGNUP_REJECTED_MESSAGE, /already exists|registered|alias/i);
  assert.match(
    authErrorMessage(new Error("Missing Supabase environment variable: SUPABASE_URL")),
    /missing its Supabase public configuration/,
  );
  assert.equal(
    authErrorMessage(new Error("Invalid login credentials")),
    "Invalid login credentials",
  );
  assert.equal(authErrorMessage("not an error"), "Authentication failed.");
});

test("F10: an alias-collision sign-up is shown exactly like a normal sign-up", async () => {
  const { signupOutcome, SIGNUP_CONFIRMATION_MESSAGE } =
    await import("../src/lib/auth-error-message.ts");
  const normal = signupOutcome(null, false);
  const alias = signupOutcome(new Error("Database error saving new user"), false);
  assert.deepEqual(alias, normal, "indistinguishable on the page");
  assert.deepEqual(normal, { status: SIGNUP_CONFIRMATION_MESSAGE });
  assert.deepEqual(signupOutcome(null, true), { session: true });
  assert.deepEqual(signupOutcome(new Error("Password should be at least 8 characters"), false), {
    error: "Password should be at least 8 characters",
  });
  const page = await (
    await import("node:fs/promises")
  ).readFile(new URL("../src/routes/auth.tsx", import.meta.url), "utf8");
  assert.match(page, /signupOutcome\(signUpError/);
  assert.doesNotMatch(page, /if \(signUpError\) throw signUpError/);
});
