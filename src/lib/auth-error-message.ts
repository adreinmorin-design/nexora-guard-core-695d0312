// Pure mapping from a Supabase Auth error to the message shown on /auth.
// Kept free of browser and Supabase imports so it can be unit tested.

const MISSING_CONFIG = "Missing Supabase environment variable";

// Supabase Auth reports any failing auth.users trigger, including the
// one-account-per-normalized-email check, as this generic HTTP 500 message.
const SIGNUP_DATABASE_ERROR = /database error saving new user/i;

export const SIGNUP_REJECTED_MESSAGE =
  "We couldn't create an account with this email. If you already have an account, sign in or reset your password.";

export function authErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : "Authentication failed.";
  if (message.includes(MISSING_CONFIG)) {
    return "Authentication is temporarily unavailable because this deployment is missing its Supabase public configuration.";
  }
  if (SIGNUP_DATABASE_ERROR.test(message)) {
    return SIGNUP_REJECTED_MESSAGE;
  }
  return message;
}
