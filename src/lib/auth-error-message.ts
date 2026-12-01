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

/** Shown after every sign-up that did not return a session. */
export const SIGNUP_CONFIRMATION_MESSAGE =
  "Check your inbox to confirm this address, then sign in.";

/**
 * The sign-up form's outcome. A rejection by the one-account-per-email
 * trigger is shown exactly like a normal sign-up awaiting confirmation, so the
 * page does not reveal whether an address (or an alias of it) is registered.
 * Supabase Auth already answers an exact duplicate this way.
 *
 * Residual risk: the Auth API still returns HTTP 500 "Database error saving
 * new user" for the alias case, so a client watching the network response
 * (or calling the Auth REST API directly) can tell the difference. Removing
 * that needs a server-side change in Supabase Auth, not in this page.
 */
export function signupOutcome(
  error: unknown,
  hasSession: boolean,
): { status: string } | { error: string } | { session: true } {
  if (error) {
    const message = error instanceof Error ? error.message : "";
    if (SIGNUP_DATABASE_ERROR.test(message)) return { status: SIGNUP_CONFIRMATION_MESSAGE };
    return { error: authErrorMessage(error) };
  }
  return hasSession ? { session: true } : { status: SIGNUP_CONFIRMATION_MESSAGE };
}
