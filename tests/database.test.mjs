import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

test("migration versions are unique", async () => {
  const names = (await readdir("supabase/migrations")).filter((name) => name.endsWith(".sql"));
  const versions = names.map((name) => name.split("_")[0]);
  assert.equal(
    new Set(versions).size,
    versions.length,
    "Duplicate migration versions skip production DDL",
  );
});

test("first-member bootstrap with RETURNING succeeds without exposing other tenants", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email varchar(255));
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT null::uuid $$;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
    `);
    for (const name of (await readdir("supabase/migrations"))
      .filter((n) => n.endsWith(".sql"))
      .sort()) {
      await db.exec(await readFile("supabase/migrations/" + name, "utf8"));
    }
    const founder = "00000000-0000-4000-8000-000000000301";
    const stranger = "00000000-0000-4000-8000-000000000302";
    const founderOrg = "00000000-0000-4000-8000-000000000303";
    const strangerOrg = "00000000-0000-4000-8000-000000000304";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [founder, stranger]);
    // Another tenant with its own member, created outside RLS.
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'s','s',$2)", [
      strangerOrg,
      stranger,
    ]);
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
      strangerOrg,
      stranger,
    ]);
    await db.exec(
      `CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT ''${founder}''::uuid';`,
    );
    await db.exec("SET ROLE authenticated");
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'f','f',$2)", [
      founderOrg,
      founder,
    ]);
    // PostgREST return=representation issues INSERT ... RETURNING.
    const inserted = await db.query(
      "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin') RETURNING org_id, user_id",
      [founderOrg, founder],
    );
    assert.deepEqual(inserted.rows, [{ org_id: founderOrg, user_id: founder }]);
    // Negative path: the founder still cannot read or join the other tenant.
    const foreign = await db.query("SELECT count(*)::int AS n FROM org_members WHERE org_id=$1", [
      strangerOrg,
    ]);
    assert.equal(foreign.rows[0].n, 0);
    await assert.rejects(
      db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
        strangerOrg,
        founder,
      ]),
    );
    await db.exec("RESET ROLE");
  } finally {
    await db.close();
  }
});

test("migration, atomic admission, tenant separation, grants and single-use approvals", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email varchar(255));
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT null::uuid $$;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
    `);
    for (const name of (await readdir("supabase/migrations"))
      .filter((n) => n.endsWith(".sql"))
      .sort()) {
      await db.exec(await readFile("supabase/migrations/" + name, "utf8"));
    }
    // A newly authenticated organization creator must be able to bootstrap only
    // themselves as the first org_admin. This reproduces the production RLS path.
    const bootstrapUser = "00000000-0000-4000-8000-000000000101";
    const bootstrapOther = "00000000-0000-4000-8000-000000000102";
    const bootstrapOrg = "00000000-0000-4000-8000-000000000103";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [bootstrapUser, bootstrapOther]);
    await db.exec(
      `CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT ''${bootstrapUser}''::uuid';`,
    );
    await db.exec("SET ROLE authenticated");
    await db.query(
      "INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'bootstrap','bootstrap',$2)",
      [bootstrapOrg, bootstrapUser],
    );
    await assert.rejects(
      db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
        bootstrapOrg,
        bootstrapOther,
      ]),
    );
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
      bootstrapOrg,
      bootstrapUser,
    ]);
    await db.exec("RESET ROLE");
    await db.exec(
      "CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT null::uuid';",
    );

    const org = "00000000-0000-4000-8000-000000000001";
    const other = "00000000-0000-4000-8000-000000000002";
    const user = "00000000-0000-4000-8000-000000000003";
    const approver = "00000000-0000-4000-8000-000000000004";
    const approval = "00000000-0000-4000-8000-000000000005";
    await db.query(
      "INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'a','a',$3),($2,'b','b',$3)",
      [org, other, user],
    );
    await db.query("INSERT INTO budgets(org_id,name,limit_usd) VALUES($1,'cap',1),($2,'cap',1)", [
      org,
      other,
    ]);
    const reserve = async (id, key, cost) =>
      (await db.query("SELECT nexora_reserve($1,$2,$3) AS r", [id, key, cost])).rows[0].r;
    assert.equal((await reserve(org, "one", 0.7)).admitted, true);
    assert.equal((await reserve(org, "two", 0.7)).admitted, false);
    assert.equal((await reserve(other, "one", 0.7)).admitted, true);
    assert.equal((await reserve(org, "one", 0.1)).admitted, false);
    await assert.rejects(db.query("SELECT nexora_settle($1,'one')", [org]));
    await db.query(
      "INSERT INTO requests(org_id,idempotency_key,decision,status,cost_usd) VALUES($1,'one','ALLOW','completed',.2)",
      [org],
    );
    await db.query("SELECT nexora_settle($1,'one')", [org]);
    assert.equal((await reserve(org, "three", 0.7)).admitted, true);
    assert.equal((await reserve(org, "four", 0.2)).admitted, false);
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
      org,
      approver,
    ]);
    await db.query(
      "INSERT INTO approvals(id,org_id,requester_id,action) VALUES($1,$2,$3,'gateway.execute')",
      [approval, org, user],
    );
    await assert.rejects(
      db.query("SELECT nexora_decide_approval($1,$2,$3,'approved')", [org, approval, user]),
    );
    await assert.rejects(
      db.query("SELECT nexora_decide_approval($1,$2,$3,'approved')", [other, approval, approver]),
    );
    await db.query("SELECT nexora_decide_approval($1,$2,$3,'approved')", [org, approval, approver]);
    await assert.rejects(
      db.query("SELECT nexora_decide_approval($1,$2,$3,'approved')", [org, approval, approver]),
    );
    const privileges = await db.query(`SELECT
      has_function_privilege('authenticated','nexora_reserve(uuid,text,numeric)','EXECUTE') AS reserve,
      has_table_privilege('authenticated','approvals','UPDATE') AS approval,
      has_table_privilege('authenticated','requests','INSERT') AS requests`);
    assert.deepEqual(privileges.rows[0], {
      reserve: false,
      approval: false,
      requests: false,
    });
    const agentPrivileges = await db.query(`SELECT
      has_column_privilege('authenticated','agents','name','SELECT') AS metadata,
      has_column_privilege('authenticated','agents','token_hash','SELECT') AS secret,
      has_table_privilege('authenticated','agent_capabilities','INSERT') AS grant_capability,
      has_table_privilege('authenticated','agents','UPDATE') AS alter_agent,
      has_table_privilege('anon','requests','TRUNCATE') AS truncate_requests,
      has_function_privilege('authenticated','nexora_provision_trial()','EXECUTE') AS provision_trial,
      has_function_privilege('authenticated','nexora_enforce_plan_resource_limit()','EXECUTE') AS plan_trigger,
      has_function_privilege('authenticated','nexora_enforce_seat_limit()','EXECUTE') AS seat_trigger`);
    assert.deepEqual(agentPrivileges.rows[0], {
      metadata: true,
      secret: false,
      grant_capability: false,
      alter_agent: false,
      truncate_requests: false,
      provision_trial: false,
      plan_trigger: false,
      seat_trigger: false,
    });

    const seatLimitHardening = await db.query(`SELECT
      p.prosecdef AS security_definer
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname = 'nexora_enforce_seat_limit'`);
    assert.equal(seatLimitHardening.rows.length, 1);
    assert.equal(seatLimitHardening.rows[0].security_definer, true);

    const billingPrivileges = await db.query(`SELECT
      has_table_privilege('anon','billing_plans','SELECT') AS public_plan_read,
      has_table_privilege('anon','billing_plans','TRUNCATE') AS public_plan_truncate,
      has_table_privilege('authenticated','billing_plans','UPDATE') AS plan_write,
      has_table_privilege('authenticated','billing_subscriptions','SELECT') AS subscription_read,
      has_table_privilege('authenticated','billing_subscriptions','UPDATE') AS subscription_write,
      has_table_privilege('anon','profiles','SELECT') AS anonymous_profile_read,
      has_function_privilege('anon','update_updated_at_column()','EXECUTE') AS timestamp_rpc,
      has_function_privilege('authenticated','nexora_billing_usage(uuid)','EXECUTE') AS billing_rpc,
      has_table_privilege('authenticated','device_ai_inventory','INSERT') AS device_inventory_write`);
    assert.deepEqual(billingPrivileges.rows[0], {
      public_plan_read: true,
      public_plan_truncate: false,
      plan_write: false,
      subscription_read: true,
      subscription_write: false,
      anonymous_profile_read: false,
      timestamp_rpc: false,
      billing_rpc: false,
      device_inventory_write: false,
    });

    await db.exec(`
      CREATE TABLE public.default_privilege_probe(id integer);
      CREATE FUNCTION public.default_function_probe()
      RETURNS integer LANGUAGE sql AS 'SELECT 1';
    `);
    const defaultPrivileges = await db.query(`SELECT
      has_table_privilege('anon','default_privilege_probe','SELECT') AS anon_table,
      has_table_privilege('authenticated','default_privilege_probe','SELECT') AS authenticated_table,
      has_function_privilege('anon','default_function_probe()','EXECUTE') AS anon_function,
      has_function_privilege('authenticated','default_function_probe()','EXECUTE') AS authenticated_function`);
    assert.deepEqual(defaultPrivileges.rows[0], {
      anon_table: false,
      authenticated_table: false,
      anon_function: false,
      authenticated_function: false,
    });

    const controlPrivileges = await db.query(`SELECT
      has_table_privilege('authenticated','org_ai_controls','SELECT') AS controls_read,
      has_table_privilege('authenticated','org_ai_controls','UPDATE') AS controls_write,
      has_table_privilege('authenticated','execution_events','SELECT') AS events_read,
      has_table_privilege('authenticated','execution_events','INSERT') AS events_write,
      has_table_privilege('anon','execution_events','SELECT') AS anon_events_read`);
    assert.deepEqual(controlPrivileges.rows[0], {
      controls_read: true,
      controls_write: false,
      events_read: true,
      events_write: false,
      anon_events_read: false,
    });

    const seededControls = (
      await db.query(
        "SELECT execution_enabled,console_enabled,agents_enabled,max_request_cost_usd FROM org_ai_controls WHERE org_id=$1",
        [org],
      )
    ).rows[0];
    assert.deepEqual(seededControls, {
      execution_enabled: true,
      console_enabled: true,
      agents_enabled: true,
      max_request_cost_usd: null,
    });

    const deviceHash = "a".repeat(64);
    const tokenHash = "b".repeat(64);
    const key = "00000000-0000-4000-8000-000000000006";
    await db.query(
      "SELECT nexora_start_connection($1,'ABCDEF1234','Test agent',ARRAY['requests:read']::text[])",
      [deviceHash],
    );
    await assert.rejects(
      db.query(
        "SELECT nexora_consent_connection('ABCDEF1234',$1,$2,true,ARRAY['requests:read','model:invoke']::text[])",
        [org, approver],
      ),
    );
    const consent = await db.query(
      "SELECT nexora_consent_connection('ABCDEF1234',$1,$2,true,ARRAY['requests:read']::text[]) AS id",
      [org, approver],
    );
    const agent = consent.rows[0].id;
    const exchange = await db.query(
      "SELECT nexora_exchange_connection($1,$2,'nxr_1234567') AS result",
      [deviceHash, tokenHash],
    );
    assert.equal(exchange.rows[0].result.agent_id, agent);
    assert.equal(exchange.rows[0].result.scope, "requests:read");
    assert.equal(
      (
        await db.query("SELECT nexora_exchange_connection($1,$2,'nxr_1234567') AS result", [
          deviceHash,
          tokenHash,
        ])
      ).rows[0].result.error,
      "invalid_grant",
    );
    assert.equal(
      (
        await db.query("SELECT nexora_claim_agent($1,$2,$3,NULL) AS result", [
          agent,
          key,
          tokenHash,
        ])
      ).rows[0].result.id,
      agent,
    );
    await db.query(
      "INSERT INTO requests(org_id,agent_id,idempotency_key,decision,status,cost_usd,input_tokens,output_tokens) VALUES($1,$2,'agent-usage','LOG','completed',0.125,10,20)",
      [org, agent],
    );
    const usage = (await db.query("SELECT * FROM nexora_agent_usage($1)", [org])).rows[0];
    assert.equal(usage.agent_id, agent);
    assert.equal(Number(usage.request_count), 1);
    assert.equal(Number(usage.cost_usd), 0.125);
    await assert.rejects(
      db.query("SELECT nexora_claim_agent($1,$2,$3,NULL)", [agent, key, tokenHash]),
    );
    await db.query("SELECT nexora_revoke_connection($1,$2,$3)", [org, agent, approver]);

    const applied = await db.query(
      "SELECT nexora_apply_paddle_event($1,$2,$3,$4,true,'team','active','ctm_1','sub_1',NULL,NULL,false) AS result",
      ["evt_new", "2026-09-17T10:00:00Z", "subscription.updated", org],
    );
    assert.equal(applied.rows[0].result.result, "processed");
    assert.equal(
      (
        await db.query("SELECT private.has_feature_entitlement($1,'mcp_controls') AS allowed", [
          org,
        ])
      ).rows[0].allowed,
      true,
    );

    const duplicate = await db.query(
      "SELECT nexora_apply_paddle_event($1,$2,$3,$4,true,'team','active','ctm_1','sub_1',NULL,NULL,false) AS result",
      ["evt_new", "2026-09-17T10:00:00Z", "subscription.updated", org],
    );
    assert.equal(duplicate.rows[0].result.result, "duplicate");
    const stale = await db.query(
      "SELECT nexora_apply_paddle_event($1,$2,$3,$4,true,'solo','canceled','ctm_1','sub_1',NULL,NULL,false) AS result",
      ["evt_old", "2026-09-16T10:00:00Z", "subscription.canceled", org],
    );
    assert.equal(stale.rows[0].result.result, "stale");
    const subscription = (
      await db.query(
        "SELECT plan_key,status,last_event_id FROM billing_subscriptions WHERE org_id=$1",
        [org],
      )
    ).rows[0];
    assert.deepEqual(subscription, {
      plan_key: "team",
      status: "active",
      last_event_id: "evt_new",
    });

    await assert.rejects(
      db.query(
        "SELECT nexora_apply_paddle_event($1,$2,$3,$4,true,'solo','active','ctm_1','sub_2',NULL,NULL,false)",
        ["evt_replace_active", "2026-09-17T10:30:00Z", "subscription.created", org],
      ),
    );
    await db.query(
      "SELECT nexora_apply_paddle_event($1,$2,$3,$4,true,'team','canceled','ctm_1','sub_1',NULL,NULL,false)",
      ["evt_canceled", "2026-09-17T11:00:00Z", "subscription.canceled", org],
    );
    await assert.rejects(
      db.query(
        "SELECT nexora_apply_paddle_event($1,$2,$3,$4,false,'solo','active','ctm_1','sub_2',NULL,NULL,false)",
        ["evt_replace_unsigned", "2026-09-17T12:00:00Z", "subscription.created", org],
      ),
    );
    const replacement = await db.query(
      "SELECT nexora_apply_paddle_event($1,$2,$3,$4,true,'solo','active','ctm_1','sub_2',NULL,NULL,false) AS result",
      ["evt_replace", "2026-09-17T12:00:00Z", "subscription.created", org],
    );
    assert.deepEqual(replacement.rows[0].result, {
      result: "processed",
      subscription_replaced: true,
    });
    const replaced = (
      await db.query(
        "SELECT plan_key,status,provider_subscription_id,last_event_id FROM billing_subscriptions WHERE org_id=$1",
        [org],
      )
    ).rows[0];
    assert.deepEqual(replaced, {
      plan_key: "solo",
      status: "active",
      provider_subscription_id: "sub_2",
      last_event_id: "evt_replace",
    });
    assert.equal(
      (
        await db.query("SELECT private.has_feature_entitlement($1,'mcp_controls') AS allowed", [
          org,
        ])
      ).rows[0].allowed,
      false,
    );
    await assert.rejects(
      db.query(
        "INSERT INTO device_ai_inventory(org_id,agent_id,device_fingerprint,platform,observation_key,observation_type,app_name) VALUES($1,$2,$3,'linux',$4,'desktop_app','ChatGPT')",
        [org, agent, "c".repeat(64), "d".repeat(64)],
      ),
    );

    await assert.rejects(
      db.query("SELECT nexora_claim_agent($1,$2,$3,NULL)", [
        agent,
        "00000000-0000-4000-8000-000000000007",
        tokenHash,
      ]),
    );
  } finally {
    await db.close();
  }
});

// ---------------------------------------------------------------------------
// Shared helpers for the coverage and RLS-hardening tests below. They use the
// same Supabase role/auth shims and migration replay as the tests above.
// ---------------------------------------------------------------------------
async function migratedDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email varchar(255));
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT null::uuid $$;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
  `);
  for (const name of (await readdir("supabase/migrations"))
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    await db.exec(await readFile("supabase/migrations/" + name, "utf8"));
  }
  return db;
}

// Switch the simulated JWT subject (and email claim). Always called while the
// session runs as the migration owner, never as an API role.
async function actAs(db, uid, email = null) {
  const sub = uid ? `'${uid}'::uuid` : "null::uuid";
  const claims = JSON.stringify(email ? { sub: uid, email } : {}).replace(/'/g, "''");
  await db.exec(`
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT ${sub} $$;
    CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '${claims}'::jsonb $$;
  `);
}

async function asAuthenticated(db, uid, fn, email = null) {
  await actAs(db, uid, email);
  await db.exec("SET ROLE authenticated");
  try {
    return await fn();
  } finally {
    await db.exec("RESET ROLE");
    await actAs(db, null);
  }
}

async function asAnon(db, fn) {
  await db.exec("SET ROLE anon");
  try {
    return await fn();
  } finally {
    await db.exec("RESET ROLE");
  }
}

const reserveOn = async (db, org, key, cost = 0.01) =>
  (await db.query("SELECT nexora_reserve($1,$2,$3) AS r", [org, key, cost])).rows[0].r;

test("admission fails closed for expired trials and inactive subscriptions", async () => {
  const db = await migratedDb();
  try {
    const owner = "00000000-0000-4000-8000-000000000401";
    const org = "00000000-0000-4000-8000-000000000402";
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'t','t',$2)", [
      org,
      owner,
    ]);
    // Positive control: the provisioned 14-day Team trial admits.
    const trial = (
      await db.query("SELECT plan_key,status FROM billing_subscriptions WHERE org_id=$1", [org])
    ).rows[0];
    assert.deepEqual(trial, { plan_key: "team", status: "trialing" });
    assert.equal((await reserveOn(db, org, "trial-live")).admitted, true);

    await db.query(
      "UPDATE billing_subscriptions SET trial_ends_at=now()-interval '1 second' WHERE org_id=$1",
      [org],
    );
    const expired = await reserveOn(db, org, "trial-expired");
    assert.deepEqual(expired, {
      admitted: false,
      reason: "An active subscription is required.",
    });
    for (const status of ["past_due", "canceled", "incomplete"]) {
      await db.query(
        "UPDATE billing_subscriptions SET status=$2,trial_ends_at=NULL WHERE org_id=$1",
        [org, status],
      );
      const denied = await reserveOn(db, org, `inactive-${status}`);
      assert.equal(denied.admitted, false, status);
      assert.equal(denied.reason, "An active subscription is required.", status);
    }
    // A trialing row with no end date is not an open-ended trial.
    await db.query(
      "UPDATE billing_subscriptions SET status='trialing',trial_ends_at=NULL WHERE org_id=$1",
      [org],
    );
    assert.equal((await reserveOn(db, org, "trial-null-end")).admitted, false);
    // Missing subscription row fails closed as well.
    await db.query("DELETE FROM billing_subscriptions WHERE org_id=$1", [org]);
    assert.equal((await reserveOn(db, org, "no-subscription")).admitted, false);

    // No reservation (and therefore no billable dispatch) for any denied call.
    const held = await db.query(
      "SELECT array_agg(idempotency_key ORDER BY idempotency_key) AS keys FROM gateway_reservations WHERE org_id=$1",
      [org],
    );
    assert.deepEqual(held.rows[0].keys, ["trial-live"]);
    // Premium entitlements and plan-limited resources fail closed too.
    assert.equal(
      (await db.query("SELECT private.has_feature_entitlement($1,'mcp_controls') AS ok", [org]))
        .rows[0].ok,
      false,
    );
    await assert.rejects(
      db.query("INSERT INTO agents(org_id,name,slug,owner_id) VALUES($1,'a','a',$2)", [org, owner]),
      /An active subscription is required/,
    );
  } finally {
    await db.close();
  }
});

test("agent call rate limit admits the 60th call in a minute and rejects the 61st", async () => {
  const db = await migratedDb();
  try {
    const owner = "00000000-0000-4000-8000-000000000411";
    const org = "00000000-0000-4000-8000-000000000412";
    const agent = "00000000-0000-4000-8000-000000000413";
    const tokenHash = "e".repeat(64);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'r','r',$2)", [
      org,
      owner,
    ]);
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'agent_admin')", [
      org,
      owner,
    ]);
    await db.query(
      "INSERT INTO agents(id,org_id,name,slug,owner_id,status,token_hash,credential_expires_at) VALUES($1,$2,'rl','rl',$3,'active',$4,now()+interval '1 day')",
      [agent, org, owner, tokenHash],
    );
    const claim = () =>
      db.query("SELECT nexora_claim_agent($1,gen_random_uuid(),$2,NULL) AS r", [agent, tokenHash]);
    for (let i = 1; i <= 59; i++) await claim();
    const sixtieth = await claim();
    assert.equal(sixtieth.rows[0].r.id, agent);
    await assert.rejects(claim(), /Agent rate limit exceeded/);
    const calls = await db.query("SELECT count(*)::int AS n FROM agent_calls WHERE agent_id=$1", [
      agent,
    ]);
    assert.equal(calls.rows[0].n, 60);
    // The window is one minute: once older calls age out, admission resumes.
    await db.query(
      "UPDATE agent_calls SET created_at=now()-interval '61 seconds' WHERE agent_id=$1",
      [agent],
    );
    assert.equal((await claim()).rows[0].r.id, agent);
  } finally {
    await db.close();
  }
});

test("connection-code rate limit: 10 starts per source per minute, 300 globally", async () => {
  const db = await migratedDb();
  try {
    const source = (n) => "c" + n.toString(16).padStart(63, "0");
    const start = (i, src) =>
      db.query(
        "SELECT nexora_start_connection($1,$2,'Rate test',ARRAY['requests:read']::text[],$3)",
        [i.toString(16).padStart(64, "0"), i.toString(16).toUpperCase().padStart(10, "0"), src],
      );
    const count = async () =>
      (await db.query("SELECT count(*)::int AS n FROM agent_connections")).rows[0].n;
    // F8: one source (the audit PoC flooder) is held to 10 per minute ...
    for (let i = 1; i <= 10; i++) await start(i, source(1));
    await assert.rejects(start(11, source(1)), /Connection rate limit/);
    assert.equal(await count(), 10);
    // ... and does not block anyone else.
    await start(12, source(2));
    // Global ceiling: the 300th start in a minute is admitted, the 301st is not.
    let i = 100;
    while ((await count()) < 300) {
      await start(i, source(i));
      i++;
    }
    await assert.rejects(start(i, source(i)), /Connection rate limit/);
    assert.equal(await count(), 300);
    // The window is one minute.
    await db.query("UPDATE agent_connections SET created_at=now()-interval '61 seconds'");
    await start(i + 1, source(1));
    // Only salted hashes are stored; a malformed source is refused.
    await assert.rejects(start(i + 2, "198.51.100.7"), /Invalid connection/);
    const stored = await db.query(
      "SELECT count(*)::int AS n FROM agent_connections WHERE source_hash !~ '^[a-f0-9]{64}$'",
    );
    assert.equal(stored.rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test("monthly plan request limit is enforced at admission", async () => {
  const db = await migratedDb();
  try {
    const owner = "00000000-0000-4000-8000-000000000421";
    const org = "00000000-0000-4000-8000-000000000422";
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'q','q',$2)", [
      org,
      owner,
    ]);
    await db.query(
      "UPDATE billing_subscriptions SET plan_key='solo',status='active',trial_ends_at=NULL WHERE org_id=$1",
      [org],
    );
    const limit = (
      await db.query("SELECT monthly_request_limit AS n FROM billing_plans WHERE plan_key='solo'")
    ).rows[0].n;
    assert.equal(limit, 25000);
    // Last month's traffic does not count against this month.
    await db.query(
      "INSERT INTO requests(org_id,decision,status,created_at) SELECT $1,'ALLOW','completed',date_trunc('month',now())-interval '1 day' FROM generate_series(1,10)",
      [org],
    );
    await db.query(
      "INSERT INTO requests(org_id,decision,status) SELECT $1,'ALLOW','completed' FROM generate_series(1,$2::int)",
      [org, limit - 1],
    );
    // The limit-th request of the month is admitted ...
    assert.deepEqual(await reserveOn(db, org, "at-limit"), { admitted: true, reason: "Reserved" });
    // ... and the next one is denied, counting the in-flight reservation.
    assert.deepEqual(await reserveOn(db, org, "over-limit"), {
      admitted: false,
      reason: "Monthly plan request limit reached.",
    });
    const reserved = await db.query(
      "SELECT count(*)::int AS n FROM gateway_reservations WHERE org_id=$1 AND idempotency_key='over-limit'",
      [org],
    );
    assert.equal(reserved.rows[0].n, 0);
    // Enterprise (no request ceiling) admits the same organization.
    await db.query("UPDATE billing_subscriptions SET plan_key='enterprise' WHERE org_id=$1", [org]);
    assert.equal((await reserveOn(db, org, "enterprise")).admitted, true);
  } finally {
    await db.close();
  }
});

test("an org A member reads no org B rows from any org-scoped public table", async () => {
  const db = await migratedDb();
  try {
    const userA = "00000000-0000-4000-8000-000000000431";
    const userB = "00000000-0000-4000-8000-000000000432";
    const orgA = "00000000-0000-4000-8000-000000000433";
    const orgB = "00000000-0000-4000-8000-000000000434";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [userA, userB]);
    await db.query(
      "INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'A','a',$3),($2,'B','b',$4)",
      [orgA, orgB, userA, userB],
    );
    await db.query(
      "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin'),($3,$4,'org_admin')",
      [orgA, userA, orgB, userB],
    );
    // Seed org B across the schema as the migration owner (outside RLS).
    await db.exec(`
      DO $$
      DECLARE b uuid := '${orgB}'; u uuid := '${userB}';
        prov uuid; pol uuid; req uuid; ag uuid; srv uuid; tool uuid; it uuid; it2 uuid;
      BEGIN
        INSERT INTO public.profiles(id,email) VALUES(u,'b@example.test');
        INSERT INTO public.providers(org_id,name,vendor) VALUES(b,'p','openai') RETURNING id INTO prov;
        INSERT INTO public.models(org_id,provider_id,model_key,display_name) VALUES(b,prov,'m','M');
        INSERT INTO public.policies(org_id,name,action,created_by) VALUES(b,'p','LOG',u) RETURNING id INTO pol;
        INSERT INTO public.policy_versions(org_id,policy_id,version,snapshot,created_by) VALUES(b,pol,1,'{}',u);
        INSERT INTO public.requests(org_id,user_id,decision,idempotency_key) VALUES(b,u,'ALLOW','b-req') RETURNING id INTO req;
        INSERT INTO public.security_findings(org_id,request_id,severity,category,title) VALUES(b,req,'high','c','t');
        INSERT INTO public.audit_events(org_id,actor_id,action,resource) VALUES(b,u,'x','y');
        INSERT INTO public.budgets(org_id,name,limit_usd) VALUES(b,'cap',10);
        INSERT INTO public.approvals(org_id,requester_id,action) VALUES(b,u,'gateway.execute');
        INSERT INTO public.agents(org_id,name,slug,owner_id,status,token_hash,credential_expires_at)
          VALUES(b,'ag','ag',u,'active',repeat('f',64),now()+interval '1 day') RETURNING id INTO ag;
        INSERT INTO public.agent_capabilities(org_id,agent_id,capability,granted_by) VALUES(b,ag,'requests:read',u);
        INSERT INTO public.agent_calls(org_id,agent_id,idempotency_key) VALUES(b,ag,gen_random_uuid());
        INSERT INTO public.agent_connections(device_hash,user_code,client_name,scopes,org_id,agent_id,status)
          VALUES(repeat('1',64),'1111111111','c',ARRAY['requests:read'],b,ag,'approved');
        INSERT INTO public.org_invites(org_id,email,role,invited_by) VALUES(b,'x@example.test','viewer',u);
        INSERT INTO public.mcp_servers(org_id,name,url,created_by) VALUES(b,'s','https://mcp.example.test',u) RETURNING id INTO srv;
        INSERT INTO public.mcp_tools(org_id,server_id,tool_name,required_capability) VALUES(b,srv,'t','requests:read') RETURNING id INTO tool;
        INSERT INTO public.mcp_tool_grants(org_id,agent_id,tool_id,granted_by) VALUES(b,ag,tool,u);
        INSERT INTO public.tool_invocations(org_id,agent_id,tool_id,idempotency_key) VALUES(b,ag,tool,gen_random_uuid());
        INSERT INTO public.device_ai_inventory(org_id,agent_id,device_fingerprint,platform,observation_key,observation_type,app_name)
          VALUES(b,ag,repeat('a',64),'linux',repeat('b',64),'desktop_app','ChatGPT');
        INSERT INTO public.execution_events(org_id,execution_id,actor_type,stage,status,summary)
          VALUES(b,gen_random_uuid(),'user','identity','passed','s');
        INSERT INTO public.gateway_reservations(org_id,idempotency_key,reserved_usd) VALUES(b,'b-res',1);
        INSERT INTO public.intents(org_id,objective_fingerprint) VALUES(b,repeat('c',32)) RETURNING id INTO it;
        INSERT INTO public.intents(org_id,objective_fingerprint) VALUES(b,repeat('d',32)) RETURNING id INTO it2;
        INSERT INTO public.intent_lineage_events(org_id,parent_intent_id,child_intent_id,event_type,confidence,reason)
          VALUES(b,it,it2,'LINKED',0.5,'r');
        INSERT INTO public.governed_executions(org_id,intent_id,trace_id,actor_type) VALUES(b,it,repeat('e',32),'user');
        INSERT INTO public.governance_risk_thresholds(org_id,severity,max_violations) VALUES(b,'high',3);
        INSERT INTO public.paddle_webhook_events(event_id,occurred_at,event_type,org_id,provider_subscription_id,result)
          VALUES('evt_b',now(),'subscription.updated',b,'sub_b','processed');
      END $$;
    `);
    // Positive control so the authenticated session is not trivially empty.
    await db.query("INSERT INTO providers(org_id,name,vendor) VALUES($1,'pa','openai')", [orgA]);

    const tables = (
      await db.query(`SELECT c.table_name AS t FROM information_schema.columns c
        JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema='public' AND c.column_name='org_id' AND t.table_type='BASE TABLE'
        ORDER BY 1`)
    ).rows.map((r) => r.t);
    assert.ok(tables.length >= 30, `expected the full org-scoped schema, got ${tables.length}`);

    // Make the denial non-vacuous: org B really owns rows in these tables.
    const seeded = [];
    for (const t of tables) {
      const n = (
        await db.query(`SELECT count(*)::int AS n FROM public.${t} WHERE org_id=$1`, [orgB])
      ).rows[0].n;
      if (n > 0) seeded.push(t);
    }
    assert.ok(seeded.length >= 28, `org B seeded in only ${seeded.join(",")}`);

    const leaks = [];
    const denied = [];
    await asAuthenticated(db, userA, async () => {
      for (const t of tables) {
        try {
          const n = (
            await db.query(`SELECT count(*)::int AS n FROM public.${t} WHERE org_id=$1`, [orgB])
          ).rows[0].n;
          if (n !== 0) leaks.push(`${t}:${n}`);
        } catch (error) {
          // No grant at all is also a denial; anything else is a test failure.
          assert.match(String(error.message), /permission denied/, t);
          denied.push(t);
        }
      }
      const foreignOrg = await db.query(
        "SELECT count(*)::int AS n FROM organizations WHERE id=$1",
        [orgB],
      );
      if (foreignOrg.rows[0].n !== 0) leaks.push("organizations");
      const foreignProfile = await db.query("SELECT count(*)::int AS n FROM profiles WHERE id=$1", [
        userB,
      ]);
      if (foreignProfile.rows[0].n !== 0) leaks.push("profiles");

      const own = await db.query(
        `SELECT (SELECT count(*)::int FROM organizations WHERE id=$1) AS org,
          (SELECT count(*)::int FROM providers WHERE org_id=$1) AS providers,
          (SELECT count(*)::int FROM billing_subscriptions WHERE org_id=$1) AS subscription`,
        [orgA],
      );
      assert.deepEqual(own.rows[0], { org: 1, providers: 1, subscription: 1 });
    });
    assert.deepEqual(leaks, [], `cross-tenant rows visible: ${leaks.join(", ")}`);
    // Server-only tables must stay ungranted to the browser role.
    for (const t of [
      "agent_calls",
      "agent_connections",
      "gateway_reservations",
      "paddle_webhook_events",
    ]) {
      assert.ok(denied.includes(t), `${t} should not be readable by authenticated`);
    }
  } finally {
    await db.close();
  }
});

test("RLS hardening: invites, stray grants, dead write policies, helper search_path", async () => {
  const db = await migratedDb();
  try {
    // The hardening migration is idempotent: replaying it changes nothing.
    await db.exec(await readFile("supabase/migrations/20261126000100_rls_hardening.sql", "utf8"));
    const admin = "00000000-0000-4000-8000-000000000441";
    const platform = "00000000-0000-4000-8000-000000000442";
    const outsider = "00000000-0000-4000-8000-000000000443";
    const developer = "00000000-0000-4000-8000-000000000444";
    const org = "00000000-0000-4000-8000-000000000445";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2),($3),($4)", [
      admin,
      platform,
      outsider,
      developer,
    ]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'h','h',$2)", [
      org,
      admin,
    ]);
    await db.query(
      "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin'),($1,$3,'platform_admin'),($1,$4,'developer')",
      [org, admin, platform, developer],
    );

    // L2: an org_admin cannot mint a platform_admin invite, but can invite others.
    await asAuthenticated(db, admin, async () => {
      await assert.rejects(
        db.query(
          "INSERT INTO org_invites(org_id,email,role,invited_by) VALUES($1,'esc@example.test','platform_admin',$2)",
          [org, admin],
        ),
        /row-level security/,
      );
      const ok = await db.query(
        "INSERT INTO org_invites(org_id,email,role,invited_by) VALUES($1,'dev@example.test','developer',$2) RETURNING role",
        [org, admin],
      );
      assert.deepEqual(ok.rows, [{ role: "developer" }]);
      // Nor can an existing invite be escalated in place.
      await assert.rejects(
        db.query("UPDATE org_invites SET role='platform_admin' WHERE org_id=$1", [org]),
        /row-level security/,
      );
    });
    // A platform_admin still can, mirroring the org_members insert policy.
    await asAuthenticated(db, platform, async () => {
      const ok = await db.query(
        "INSERT INTO org_invites(org_id,email,role,invited_by) VALUES($1,'pa@example.test','platform_admin',$2) RETURNING role",
        [org, platform],
      );
      assert.deepEqual(ok.rows, [{ role: "platform_admin" }]);
    });
    // Non-admins still cannot create invites at all.
    await asAuthenticated(db, developer, async () => {
      await assert.rejects(
        db.query(
          "INSERT INTO org_invites(org_id,email,role,invited_by) VALUES($1,'v@example.test','viewer',$2)",
          [org, developer],
        ),
      );
    });
    // Invitees still read their own invite through the (wrapped) jwt policy.
    await asAuthenticated(
      db,
      outsider,
      async () => {
        const mine = await db.query(
          "SELECT role FROM org_invites WHERE lower(email)='dev@example.test'",
        );
        assert.deepEqual(mine.rows, [{ role: "developer" }]);
        assert.equal((await db.query("SELECT count(*)::int AS n FROM org_invites")).rows[0].n, 1);
      },
      "DEV@example.test",
    );

    // L4: grants that no policy uses are gone.
    const grants = await db.query(`SELECT
      has_table_privilege('authenticated','public.org_members','UPDATE') AS member_update,
      has_table_privilege('authenticated','public.organizations','DELETE') AS org_delete,
      has_table_privilege('authenticated','public.profiles','DELETE') AS profile_delete,
      has_table_privilege('authenticated','public.policy_versions','DELETE') AS version_delete,
      has_table_privilege('authenticated','public.org_members','INSERT') AS member_insert,
      has_table_privilege('authenticated','public.org_members','DELETE') AS member_delete,
      has_table_privilege('authenticated','public.organizations','UPDATE') AS org_update,
      has_table_privilege('authenticated','public.profiles','UPDATE') AS profile_update,
      has_table_privilege('authenticated','public.policy_versions','INSERT') AS version_insert`);
    assert.deepEqual(grants.rows[0], {
      member_update: false,
      org_delete: false,
      profile_delete: false,
      version_delete: false,
      member_insert: true,
      member_delete: true,
      org_update: true,
      profile_update: true,
      // F5 (20261201000300): policy history is written only by the server path.
      version_insert: false,
    });

    // L4/L5: write policies without a matching grant are dropped.
    const dead = await db.query(`SELECT tablename || ':' || policyname AS p FROM pg_policies
      WHERE schemaname='public' AND (tablename, policyname) IN (
        ('approvals','members create approvals'), ('approvals','approvers decide'),
        ('audit_events','members insert audit'), ('requests','members insert requests'),
        ('security_findings','members insert findings'),
        ('security_findings','security updates findings'))`);
    assert.deepEqual(dead.rows, []);
    // The read policies and the entitlement guard on approvals remain.
    const kept =
      await db.query(`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname='public'
      AND (tablename, policyname) IN (('approvals','members read approvals'),
        ('approvals','approvals require entitlement'), ('audit_events','members read audit'),
        ('requests','members read requests'), ('security_findings','members read findings'))`);
    assert.equal(kept.rows[0].n, 5);

    // auth_rls_initplan: no policy evaluates auth.uid()/auth.jwt() per row.
    const perRow = await db.query(`SELECT tablename || ':' || policyname AS p FROM pg_policies
      WHERE schemaname='public'
        AND regexp_replace(coalesce(qual,'') || ' ' || coalesce(with_check,''),
          '\\(\\s*SELECT auth\\.(uid|jwt)\\(\\) AS (uid|jwt)\\)', '', 'g') ~ 'auth\\.(uid|jwt)\\(\\)'`);
    assert.deepEqual(perRow.rows, []);

    // M1: helpers pin an empty search_path and keep owner/grants.
    const helpers = await db.query(`SELECT p.proname, p.prosecdef, p.proconfig,
        pg_get_userbyid(p.proowner) AS owner,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='private' AND p.proname IN ('is_org_member','has_org_role') ORDER BY 1`);
    assert.deepEqual(
      helpers.rows.map((r) => ({ ...r })),
      ["has_org_role", "is_org_member"].map((proname) => ({
        proname,
        prosecdef: true,
        proconfig: ['search_path=""'],
        owner: "postgres",
        auth_exec: true,
        service_exec: true,
        anon_exec: false,
      })),
    );

    // RLS still works through the hardened helpers.
    await asAuthenticated(db, developer, async () => {
      const own = await db.query("SELECT id FROM organizations");
      assert.deepEqual(own.rows, [{ id: org }]);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM org_members")).rows[0].n, 3);
      // has_org_role: a developer is not an org admin.
      const renamed = await db.query("UPDATE organizations SET name='x' WHERE id=$1 RETURNING id", [
        org,
      ]);
      assert.equal(renamed.rows.length, 0);
    });
    await asAuthenticated(db, admin, async () => {
      const renamed = await db.query("UPDATE organizations SET name='y' WHERE id=$1 RETURNING id", [
        org,
      ]);
      assert.deepEqual(renamed.rows, [{ id: org }]);
      // Own profile policies (wrapped auth.uid()) still work, others are denied.
      await db.query("INSERT INTO profiles(id,email) VALUES($1,'a@example.test')", [admin]);
      await assert.rejects(
        db.query("INSERT INTO profiles(id,email) VALUES($1,'o@example.test')", [outsider]),
      );
      assert.deepEqual((await db.query("SELECT id FROM profiles")).rows, [{ id: admin }]);
    });
    await asAuthenticated(db, outsider, async () => {
      assert.equal((await db.query("SELECT count(*)::int AS n FROM organizations")).rows[0].n, 0);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM org_members")).rows[0].n, 0);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM org_invites")).rows[0].n, 0);
    });
  } finally {
    await db.close();
  }
});

test("approvals.decision_token is withheld from authenticated; other columns and RLS remain", async () => {
  const db = await migratedDb();
  try {
    // Idempotent: replaying the column-grant migration changes nothing.
    await db.exec(
      await readFile("supabase/migrations/20261126000200_hide_approval_decision_token.sql", "utf8"),
    );
    // The exact column list listApprovals sends through the authenticated client.
    const source = await readFile("src/lib/nexora.functions.ts", "utf8");
    const listColumns = [
      ...source.match(/APPROVAL_LIST_COLUMNS =([^;]*);/)[1].matchAll(/"([^"]*)"/g),
    ]
      .map((m) => m[1])
      .join("");
    const tableColumns = (
      await db.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='approvals'",
      )
    ).rows.map((r) => r.column_name);
    assert.deepEqual(
      listColumns
        .split(",")
        .map((c) => c.trim())
        .sort(),
      tableColumns.filter((c) => c !== "decision_token").sort(),
      "listApprovals selects every approvals column except decision_token",
    );
    const grants = (
      await db.query(`
        SELECT column_name,
          has_column_privilege('authenticated','public.approvals',column_name,'SELECT') AS auth_read,
          has_column_privilege('service_role','public.approvals',column_name,'SELECT') AS service_read
        FROM information_schema.columns WHERE table_schema='public' AND table_name='approvals'`)
    ).rows;
    for (const g of grants) {
      assert.equal(
        g.auth_read,
        g.column_name !== "decision_token",
        `authenticated ${g.column_name}`,
      );
      assert.equal(g.service_read, true, `service_role ${g.column_name}`);
    }
    const tablePriv = (
      await db.query(`SELECT
        has_table_privilege('authenticated','public.approvals','SELECT') AS auth_select,
        has_table_privilege('authenticated','public.approvals','INSERT') AS auth_insert,
        has_table_privilege('authenticated','public.approvals','UPDATE') AS auth_update,
        has_table_privilege('service_role','public.approvals','SELECT') AS service_select,
        has_table_privilege('service_role','public.approvals','UPDATE') AS service_update`)
    ).rows[0];
    assert.deepEqual(
      { ...tablePriv },
      {
        auth_select: false,
        auth_insert: false,
        auth_update: false,
        service_select: true,
        service_update: true,
      },
    );

    const member = "00000000-0000-4000-8000-000000000451";
    const stranger = "00000000-0000-4000-8000-000000000452";
    const org = "00000000-0000-4000-8000-000000000453";
    const otherOrg = "00000000-0000-4000-8000-000000000454";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [member, stranger]);
    await db.query(
      "INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'t','t',$3),($2,'o','o',$4)",
      [org, otherOrg, member, stranger],
    );
    await db.query(
      "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'viewer'),($3,$4,'org_admin')",
      [org, member, otherOrg, stranger],
    );
    await db.query(
      "UPDATE billing_subscriptions SET plan_key='team',status='active',trial_ends_at=NULL WHERE org_id IN ($1,$2)",
      [org, otherOrg],
    );
    const own = (
      await db.query(
        "INSERT INTO approvals(org_id,requester_id,action) VALUES($1,$2,'gateway.execute') RETURNING id, decision_token",
        [org, member],
      )
    ).rows[0];
    await db.query(
      "INSERT INTO approvals(org_id,requester_id,action) VALUES($1,$2,'gateway.execute')",
      [otherOrg, stranger],
    );

    await asAuthenticated(db, member, async () => {
      // The listApprovals projection works and is scoped to the member's org.
      const listed = await db.query(`SELECT ${listColumns} FROM approvals`);
      assert.equal(listed.rows.length, 1);
      assert.equal(listed.rows[0].id, own.id);
      assert.equal(listed.rows[0].org_id, org);
      assert.equal("decision_token" in listed.rows[0], false);
      // The token itself is denied, alone, via *, and in a predicate.
      for (const sql of [
        "SELECT decision_token FROM approvals",
        "SELECT * FROM approvals",
        "SELECT id FROM approvals WHERE decision_token IS NOT NULL",
      ])
        await assert.rejects(db.query(sql), /permission denied/, sql);
    });
    await asAuthenticated(db, stranger, async () => {
      const listed = await db.query(`SELECT id, org_id FROM approvals`);
      assert.equal(listed.rows.length, 1);
      assert.equal(listed.rows[0].org_id, otherOrg, "RLS still scopes rows to the caller's org");
    });
    // The service role (gateway decide path) still reads the token.
    await db.exec("SET ROLE service_role");
    try {
      const token = await db.query("SELECT decision_token FROM approvals WHERE id=$1", [own.id]);
      assert.equal(token.rows[0].decision_token, own.decision_token);
    } finally {
      await db.exec("RESET ROLE");
    }
  } finally {
    await db.close();
  }
});

test("audit:export capability: start accepts it, consent requires an export role, export columns are readable and tenant-scoped", async () => {
  const db = await migratedDb();
  try {
    // Idempotent: replaying the capability migration changes nothing.
    await db.exec(
      await readFile("supabase/migrations/20261129000100_audit_export_capability.sql", "utf8"),
    );
    const anyone = (
      await db.query(`SELECT
        has_function_privilege('anon','public.nexora_consent_connection(text,uuid,uuid,boolean,text[])','EXECUTE') AS anon_consent,
        has_function_privilege('authenticated','public.nexora_consent_connection(text,uuid,uuid,boolean,text[])','EXECUTE') AS auth_consent,
        has_function_privilege('authenticated','public.nexora_start_connection(text,text,text,text[])','EXECUTE') AS auth_start,
        has_function_privilege('service_role','public.nexora_consent_connection(text,uuid,uuid,boolean,text[])','EXECUTE') AS service_consent`)
    ).rows[0];
    assert.deepEqual(
      { ...anyone },
      { anon_consent: false, auth_consent: false, auth_start: false, service_consent: true },
    );

    const admin = "00000000-0000-4000-8000-000000000461";
    const viewer = "00000000-0000-4000-8000-000000000462";
    const agentAdmin = "00000000-0000-4000-8000-000000000463";
    const stranger = "00000000-0000-4000-8000-000000000464";
    const org = "00000000-0000-4000-8000-000000000465";
    const otherOrg = "00000000-0000-4000-8000-000000000466";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2),($3),($4)", [
      admin,
      viewer,
      agentAdmin,
      stranger,
    ]);
    await db.query(
      "INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'e','e',$3),($2,'f','f',$4)",
      [org, otherOrg, admin, stranger],
    );
    await db.query(
      `INSERT INTO org_members(org_id,user_id,role) VALUES
        ($1,$2,'governance_admin'),($1,$3,'viewer'),($1,$4,'agent_admin'),($5,$6,'org_admin')`,
      [org, admin, viewer, agentAdmin, otherOrg, stranger],
    );
    await db.query(
      "UPDATE billing_subscriptions SET plan_key='team',status='active',trial_ends_at=NULL WHERE org_id IN ($1,$2)",
      [org, otherOrg],
    );

    // Unknown scopes are still refused; six scopes (all known) are accepted.
    await assert.rejects(
      db.query("SELECT nexora_start_connection($1,'AAAAAAAAA1','x',ARRAY['audit:write']::text[])", [
        "1".repeat(64),
      ]),
      /Invalid connection/,
    );
    const start = (hash, code, scopes) =>
      db.query(`SELECT nexora_start_connection($1,$2,'Exporter',$3::text[])`, [hash, code, scopes]);
    await start("2".repeat(64), "AAAAAAAAA2", [
      "requests:read",
      "findings:read",
      "policies:read",
      "model:invoke",
      "findings:resolve",
      "audit:export",
    ]);
    await start("3".repeat(64), "AAAAAAAAA3", ["audit:export"]);
    await start("4".repeat(64), "AAAAAAAAA4", ["audit:export"]);

    const consent = (code, actor) =>
      db.query(
        "SELECT nexora_consent_connection($1,$2,$3,true,ARRAY['audit:export']::text[]) AS id",
        [code, org, actor],
      );
    // Roles outside the export set cannot grant it, including agent_admin.
    await assert.rejects(consent("AAAAAAAAA3", viewer), /Role cannot grant record export/);
    await assert.rejects(consent("AAAAAAAAA3", agentAdmin), /Role cannot grant record export/);
    // A member of another org cannot grant into this org.
    await assert.rejects(consent("AAAAAAAAA3", stranger), /Forbidden/);
    const granted = (await consent("AAAAAAAAA4", admin)).rows[0].id;
    const caps = await db.query(
      "SELECT org_id,capability FROM agent_capabilities WHERE agent_id=$1",
      [granted],
    );
    assert.deepEqual(caps.rows, [{ org_id: org, capability: "audit:export" }]);
    // Existing rules are unchanged: a viewer still cannot grant model execution.
    await assert.rejects(
      db.query(
        "SELECT nexora_consent_connection('AAAAAAAAA2',$1,$2,true,ARRAY['model:invoke']::text[])",
        [org, viewer],
      ),
      /Role cannot grant model execution/,
    );

    // Every exported column exists and is readable by authenticated, every
    // table column is either exported or deliberately excluded, and rows stay
    // tenant-scoped under RLS.
    const source = await readFile("src/lib/nexora/audit-export.server.ts", "utf8");
    const block = source.slice(source.indexOf("export const EXPORT_DATASETS"));
    const datasets = {};
    for (const m of block.matchAll(/table: "([a-z_]+)"[\s\S]*?columns: \[([\s\S]*?)\]/g))
      datasets[m[1]] = [...m[2].matchAll(/"([a-z_]+)"/g)].map((c) => c[1]);
    assert.deepEqual(Object.keys(datasets).sort(), [
      "audit_checkpoints",
      "audit_events",
      "execution_events",
      "governance_audit_events",
      "governed_executions",
      "requests",
      "security_findings",
    ]);
    const excluded = { requests: ["prompt_preview", "response_preview"] };
    for (const [table, columns] of Object.entries(datasets)) {
      const tableColumns = (
        await db.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1",
          [table],
        )
      ).rows.map((r) => r.column_name);
      assert.deepEqual(
        [...columns].sort(),
        tableColumns.filter((c) => !(excluded[table] ?? []).includes(c)).sort(),
        `${table}: export columns = table columns minus deliberate exclusions`,
      );
    }
    await db.query(
      "INSERT INTO audit_events(org_id,action,resource) VALUES($1,'a','r'),($2,'b','r')",
      [org, otherOrg],
    );
    await asAuthenticated(db, admin, async () => {
      for (const [table, columns] of Object.entries(datasets)) {
        const rows = (await db.query(`SELECT ${columns.join(",")} FROM ${table}`)).rows;
        assert.ok(
          rows.every((r) => r.org_id === org),
          `${table} rows are scoped to the caller's org`,
        );
      }
      const audit = (await db.query(`SELECT ${datasets.audit_events.join(",")} FROM audit_events`))
        .rows;
      assert.ok(audit.some((r) => r.action === "a"));
      assert.equal(
        audit.some((r) => r.action === "b"),
        false,
      );
    });
  } finally {
    await db.close();
  }
});

test("one account per normalized email: normalizer cases", async () => {
  const db = await migratedDb();
  try {
    const cases = [
      ["a.b+x@gmail.com", "ab@gmail.com"],
      ["A.B@Gmail.com", "ab@gmail.com"],
      ["ab+y@googlemail.com", "ab@gmail.com"],
      ["  AB@GMAIL.COM \n", "ab@gmail.com"],
      ["a.b@example.com", "a.b@example.com"],
      ["A.B+news@Example.com", "a.b@example.com"],
      ["ab@example.com", "ab@example.com"],
      ["a.b@sub.gmail.com", "a.b@sub.gmail.com"],
      ["user+one+two@example.org", "user@example.org"],
      ["+tag@example.org", "+tag@example.org"],
      ["no-at-sign", "no-at-sign"],
      ["", ""],
      [null, null],
    ];
    for (const [input, expected] of cases) {
      const { rows } = await db.query("SELECT private.nexora_normalize_email($1) AS n", [input]);
      assert.equal(rows[0].n, expected, `normalize(${JSON.stringify(input)})`);
    }
    const grants = await db.query(`SELECT
      has_function_privilege('anon','private.nexora_normalize_email(text)','EXECUTE') AS anon_norm,
      has_function_privilege('authenticated','private.nexora_normalize_email(text)','EXECUTE') AS auth_norm,
      has_function_privilege('anon','private.nexora_enforce_one_account_per_email()','EXECUTE') AS anon_trig,
      has_function_privilege('authenticated','private.nexora_enforce_one_account_per_email()','EXECUTE') AS auth_trig`);
    assert.deepEqual(grants.rows[0], {
      anon_norm: false,
      auth_norm: false,
      anon_trig: false,
      auth_trig: false,
    });
    const def = (
      await db.query(
        "SELECT pg_get_functiondef('private.nexora_enforce_one_account_per_email()'::regprocedure) AS d",
      )
    ).rows[0].d;
    assert.match(def, /pg_advisory_xact_lock\(hashtextextended\(/);
    assert.match(def, /SECURITY DEFINER/);
    assert.match(def, /search_path TO ''/);
  } finally {
    await db.close();
  }
});

test("one account per normalized email: auth.users trigger rejects aliases only", async () => {
  const db = await migratedDb();
  const id = (n) => `00000000-0000-4000-8000-0000000009${String(n).padStart(2, "0")}`;
  const insert = (n, email) =>
    db.query("INSERT INTO auth.users(id,email) VALUES($1,$2)", [id(n), email]);
  const duplicate = { code: "23505", message: "An account already exists for this email address" };
  try {
    await insert(1, "a.b+x@gmail.com");
    for (const [n, alias] of [
      [2, "ab@gmail.com"],
      [3, "A.B@Gmail.com"],
      [4, "ab+y@googlemail.com"],
      [5, "a.b@gmail.com"],
    ]) {
      await assert.rejects(insert(n, alias), duplicate, `${alias} is an alias`);
    }
    // Dots are only ignored for Gmail: these are two different mailboxes.
    await insert(10, "a.b@example.com");
    await insert(11, "ab@example.com");
    await assert.rejects(insert(12, "A.B+promo@example.com"), duplicate);
    // Phone-only / anonymous users carry no email and never collide.
    await insert(20, null);
    await insert(21, null);
    // Re-saving the same user (same or aliased address) is not a conflict.
    await db.query("UPDATE auth.users SET email=email WHERE id=$1", [id(1)]);
    await db.query("UPDATE auth.users SET email='ab+new@gmail.com' WHERE id=$1", [id(1)]);
    // Changing another user's email to an alias is rejected; the row is unchanged.
    await assert.rejects(
      db.query("UPDATE auth.users SET email='a.b@googlemail.com' WHERE id=$1", [id(11)]),
      duplicate,
    );
    // A rejected alias does not block an unrelated signup afterwards.
    await assert.rejects(insert(30, "ab+again@gmail.com"), duplicate);
    await insert(31, "someone.else@gmail.com");
    const { rows } = await db.query("SELECT id, email FROM auth.users ORDER BY id");
    assert.deepEqual(rows, [
      { id: id(1), email: "ab+new@gmail.com" },
      { id: id(10), email: "a.b@example.com" },
      { id: id(11), email: "ab@example.com" },
      { id: id(20), email: null },
      { id: id(21), email: null },
      { id: id(31), email: "someone.else@gmail.com" },
    ]);

    // Pre-existing alias duplicates (created before the migration) stay
    // usable: re-saving them is allowed, but new aliases are still refused.
    await db.exec("ALTER TABLE auth.users DISABLE TRIGGER nexora_one_account_per_email");
    await insert(40, "legacy@example.net");
    await insert(41, "legacy+old@example.net");
    await db.exec("ALTER TABLE auth.users ENABLE TRIGGER nexora_one_account_per_email");
    await db.query("UPDATE auth.users SET email=email WHERE id=$1", [id(41)]);
    await assert.rejects(insert(42, "Legacy@example.net"), duplicate);
  } finally {
    await db.close();
  }
});

// Mirrors the registry half of the gateway's executability check
// (src/lib/nexora/pipeline.ts and listAgentModels): model AND provider active.
// The credential half (providerReadiness) is checked in the Worker at dispatch.
const EXECUTABLE_MODELS_SQL = `SELECT m.model_key, m.status::text AS status, m.display_name,
    m.input_cost_per_1k::text AS input, m.output_cost_per_1k::text AS output
  FROM models m JOIN providers p ON p.id = m.provider_id AND p.org_id = m.org_id
  WHERE m.org_id = $1 AND m.status = 'active' AND p.status = 'active'
  ORDER BY m.model_key`;

test("default Gemini models: a new org gets active, correctly priced Gemini models", async () => {
  const db = await migratedDb();
  try {
    const founder = "00000000-0000-4000-8000-000000000901";
    const org = "00000000-0000-4000-8000-000000000902";
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [founder]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'n','n',$2)", [
      org,
      founder,
    ]);
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
      org,
      founder,
    ]);
    // Same provider rows ensureWorkspace inserts (src/lib/nexora/catalog.ts SEED_PROVIDERS).
    await db.query(
      `INSERT INTO providers(org_id,name,vendor,credential_state,region) VALUES
        ($1,'OpenAI','openai','MANAGED','global'),
        ($1,'Google','google','NOT_CONFIGURED','global'),
        ($1,'Anthropic','anthropic','NOT_CONFIGURED','global')`,
      [org],
    );
    // The bootstrap's own SEED_MODELS insert must not collide with the trigger rows.
    const openai = (
      await db.query("SELECT id FROM providers WHERE org_id=$1 AND vendor='openai'", [org])
    ).rows[0].id;
    await db.query(
      `INSERT INTO models(org_id,provider_id,model_key,display_name,classification,status)
       VALUES($1,$2,'openai/gpt-4.1-mini','GPT-4.1 Mini','standard','active')`,
      [org, openai],
    );

    await actAs(db, founder);
    await db.exec("SET ROLE authenticated");
    const visible = (await db.query(EXECUTABLE_MODELS_SQL, [org])).rows;
    await db.exec("RESET ROLE");
    const gemini = visible.filter((m) => m.model_key.startsWith("google/"));
    assert.deepEqual(gemini, [
      {
        model_key: "google/gemini-flash-latest",
        status: "active",
        display_name: "Gemini Flash (latest)",
        input: "0.000300",
        output: "0.002500",
      },
      {
        model_key: "google/gemini-flash-lite-latest",
        status: "active",
        display_name: "Gemini Flash-Lite (latest)",
        input: "0.000100",
        output: "0.000400",
      },
    ]);
    // No model is registered for vendors other than the one seeded here.
    const anthropic = await db.query(
      `SELECT count(*)::int AS n FROM models m JOIN providers p ON p.id=m.provider_id
       WHERE m.org_id=$1 AND p.vendor='anthropic'`,
      [org],
    );
    assert.equal(anthropic.rows[0].n, 0);

    // A suspended Google provider gets the rows as draft, not active.
    const org2 = "00000000-0000-4000-8000-000000000903";
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'s','s',$2)", [
      org2,
      founder,
    ]);
    await db.query(
      "INSERT INTO providers(org_id,name,vendor,status) VALUES($1,'Google','google','suspended')",
      [org2],
    );
    const suspended = await db.query(
      "SELECT model_key, status::text AS status FROM models WHERE org_id=$1 ORDER BY model_key",
      [org2],
    );
    assert.deepEqual(
      suspended.rows.map((r) => r.status),
      ["draft", "draft"],
    );

    // The seed function and trigger function are not callable by API roles.
    const grants = await db.query(`SELECT
      has_function_privilege('anon','private.nexora_seed_default_models(uuid,uuid)','EXECUTE') AS a,
      has_function_privilege('authenticated','private.nexora_seed_default_models(uuid,uuid)','EXECUTE') AS b,
      has_function_privilege('anon','private.nexora_seed_default_models_trigger()','EXECUTE') AS c,
      has_function_privilege('authenticated','private.nexora_seed_default_models_trigger()','EXECUTE') AS d`);
    assert.deepEqual(grants.rows[0], { a: false, b: false, c: false, d: false });
  } finally {
    await db.close();
  }
});

test("default Gemini models: backfill is idempotent and never overrides an existing row", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email varchar(255));
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT null::uuid $$;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
    `);
    const names = (await readdir("supabase/migrations")).filter((n) => n.endsWith(".sql")).sort();
    const target = "20261130000200_default_gemini_models.sql";
    assert.ok(names.includes(target));
    for (const name of names.filter((n) => n < target)) {
      await db.exec(await readFile("supabase/migrations/" + name, "utf8"));
    }
    // An existing org as the old bootstrap left it: retired 2.5 Flash as draft,
    // and an administrator-suspended flash-latest row with custom pricing.
    const user = "00000000-0000-4000-8000-000000000911";
    const org = "00000000-0000-4000-8000-000000000912";
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [user]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'e','e',$2)", [
      org,
      user,
    ]);
    const google = (
      await db.query(
        "INSERT INTO providers(org_id,name,vendor,credential_state) VALUES($1,'Google','google','NOT_CONFIGURED') RETURNING id",
        [org],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO models(org_id,provider_id,model_key,display_name,input_cost_per_1k,output_cost_per_1k,classification,status) VALUES
        ($1,$2,'google/gemini-2.5-flash','Gemini 2.5 Flash (not configured)',0.0003,0.0025,'standard','draft'),
        ($1,$2,'google/gemini-flash-latest','Custom',0.009,0.009,'frontier','suspended')`,
      [org, google],
    );
    const sql = await readFile("supabase/migrations/" + target, "utf8");
    await db.exec(sql);
    await db.exec(sql); // re-applying is harmless
    const rows = (
      await db.query(
        `SELECT model_key, display_name, status::text AS status, input_cost_per_1k::text AS input
         FROM models WHERE org_id=$1 ORDER BY model_key`,
        [org],
      )
    ).rows;
    assert.deepEqual(rows, [
      {
        model_key: "google/gemini-2.5-flash",
        display_name: "Gemini 2.5 Flash (retired)",
        status: "draft",
        input: "0.000300",
      },
      {
        model_key: "google/gemini-flash-latest",
        display_name: "Custom",
        status: "suspended",
        input: "0.009000",
      },
      {
        model_key: "google/gemini-flash-lite-latest",
        display_name: "Gemini Flash-Lite (latest)",
        status: "active",
        input: "0.000100",
      },
    ]);
  } finally {
    await db.close();
  }
});

test("a DRAFT model is not executable: it is excluded from the executable registry set", async () => {
  const db = await migratedDb();
  try {
    const user = "00000000-0000-4000-8000-000000000921";
    const org = "00000000-0000-4000-8000-000000000922";
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [user]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'d','d',$2)", [
      org,
      user,
    ]);
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
      org,
      user,
    ]);
    const google = (
      await db.query(
        "INSERT INTO providers(org_id,name,vendor) VALUES($1,'Google','google') RETURNING id",
        [org],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO models(org_id,provider_id,model_key,display_name,classification,status)
       VALUES($1,$2,'google/gemini-2.5-flash','Gemini 2.5 Flash (retired)','standard','draft')`,
      [org, google],
    );
    await actAs(db, user);
    await db.exec("SET ROLE authenticated");
    const all = (
      await db.query("SELECT model_key FROM models WHERE org_id=$1 ORDER BY model_key", [org])
    ).rows.map((r) => r.model_key);
    const executable = (await db.query(EXECUTABLE_MODELS_SQL, [org])).rows.map((r) => r.model_key);
    await db.exec("RESET ROLE");
    assert.ok(all.includes("google/gemini-2.5-flash"), "the draft row is visible to members");
    assert.ok(!executable.includes("google/gemini-2.5-flash"), "the draft row is not executable");
    assert.deepEqual(executable, ["google/gemini-flash-latest", "google/gemini-flash-lite-latest"]);
    // Suspending the provider makes every model of that provider non-executable.
    await db.query("UPDATE providers SET status='suspended' WHERE id=$1", [google]);
    assert.deepEqual((await db.query(EXECUTABLE_MODELS_SQL, [org])).rows, []);
  } finally {
    await db.close();
  }
});

test("control-plane select lists resolve against the schema; ambiguous embeds name their FK", async () => {
  // Node strips types from this dependency-free module.
  const { CONTROL_PLANE_SELECT } = await import("../src/lib/nexora/control-plane-columns.ts");
  const db = await migratedDb();
  try {
    const fks = async (from, to) =>
      (
        await db.query(
          `SELECT conname FROM pg_constraint WHERE contype='f'
            AND ((conrelid=$1::regclass AND confrelid=$2::regclass)
              OR (conrelid=$2::regclass AND confrelid=$1::regclass))`,
          [`public.${from}`, `public.${to}`],
        )
      ).rows.map((r) => r.conname);
    const columnsOf = async (table) =>
      (
        await db.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1",
          [table],
        )
      ).rows.map((r) => r.column_name);

    // Regression: the agent-tools page failed because agents(name) is ambiguous.
    assert.equal((await fks("agent_capabilities", "agents")).length, 2);

    for (const [module, spec] of Object.entries(CONTROL_PLANE_SELECT)) {
      const cols = await columnsOf(spec.table);
      assert.ok(cols.length > 0, `${module}: table ${spec.table} exists`);
      assert.ok(cols.includes("org_id"), `${module}: tenant-scoped by org_id`);
      assert.ok(cols.includes("created_at"), `${module}: ordered by created_at`);
      const embeds = [...spec.columns.matchAll(/(\w+)(?:!(\w+))?\(([^)]*)\)/g)];
      const plain = spec.columns
        .replace(/\w+(?:!\w+)?\([^)]*\)/g, "")
        .split(",")
        .filter(Boolean);
      for (const c of plain) assert.ok(cols.includes(c), `${module}: ${spec.table}.${c} exists`);
      for (const [, ref, hint, inner] of embeds) {
        const rels = await fks(spec.table, ref);
        if (hint) {
          assert.ok(rels.includes(hint), `${module}: FK ${hint} links ${spec.table} and ${ref}`);
        } else {
          assert.equal(rels.length, 1, `${module}: ${spec.table} -> ${ref} must be unambiguous`);
        }
        const refCols = await columnsOf(ref);
        for (const c of inner.split(",")) assert.ok(refCols.includes(c), `${ref}.${c} exists`);
      }
    }
  } finally {
    await db.close();
  }
});

// ---------------------------------------------------------------------------
// Security audit 2026-12-01 (migrations 20261201000100 onward).
// ---------------------------------------------------------------------------
test("F1: platform model catalogue is service-role owned; org admins cannot write models", async () => {
  const db = await migratedDb();
  try {
    const admin = "00000000-0000-4000-8000-00000000f1a1";
    const org = "00000000-0000-4000-8000-00000000f1a2";
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [admin]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'f1','f1',$2)", [
      org,
      admin,
    ]);
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
      org,
      admin,
    ]);
    const google = (
      await db.query(
        "INSERT INTO providers(org_id,name,vendor,status) VALUES($1,'Google','google','active') RETURNING id",
        [org],
      )
    ).rows[0].id;

    const catalogue = await db.query(
      "SELECT model_key, vendor, input_cost_per_1k::text AS i, output_cost_per_1k::text AS o, status FROM platform_models ORDER BY model_key",
    );
    assert.deepEqual(
      catalogue.rows.map((r) => [r.model_key, r.vendor, Number(r.i), Number(r.o), r.status]),
      [
        ["anthropic/claude-haiku-5-5", "anthropic", 0.0001, 0.0005, "active"],
        ["google/gemini-2.5-flash", "google", 0.0003, 0.0025, "retired"],
        ["google/gemini-flash-latest", "google", 0.0003, 0.0025, "active"],
        ["google/gemini-flash-lite-latest", "google", 0.0001, 0.0004, "active"],
        ["openai/gpt-4.1", "openai", 0.002, 0.008, "active"],
        ["openai/gpt-4.1-mini", "openai", 0.0004, 0.0016, "active"],
        ["openai/gpt-4o-mini", "openai", 0.00015, 0.0006, "active"],
      ],
    );
    // The vendor is the key prefix.
    await assert.rejects(
      db.query(
        "INSERT INTO platform_models(model_key,vendor,display_name,input_cost_per_1k,output_cost_per_1k) VALUES('openai/x','google','x',1,1)",
      ),
      /platform_models_vendor_prefix/,
    );

    await asAuthenticated(db, admin, async () => {
      // Readable for the Models page.
      const visible = await db.query("SELECT count(*)::int AS n FROM platform_models");
      assert.equal(visible.rows[0].n, 7);
      // The audit PoC: an org admin registers an arbitrary upstream model at a near-zero price.
      await assert.rejects(
        db.query(
          `INSERT INTO models(org_id,provider_id,model_key,display_name,input_cost_per_1k,output_cost_per_1k,status)
           VALUES($1,$2,'openai/o1-pro','cheap',0.000001,0.000001,'active')`,
          [org, google],
        ),
        /permission denied/,
      );
      await assert.rejects(
        db.query("UPDATE models SET input_cost_per_1k=0.000001 WHERE org_id=$1", [org]),
        /permission denied/,
      );
      await assert.rejects(
        db.query("DELETE FROM models WHERE org_id=$1", [org]),
        /permission denied/,
      );
      await assert.rejects(
        db.query(
          "INSERT INTO platform_models(model_key,vendor,display_name,input_cost_per_1k,output_cost_per_1k) VALUES('openai/o1-pro','openai','x',0.000001,0.000001)",
        ),
        /permission denied/,
      );
      await assert.rejects(
        db.query("UPDATE platform_models SET input_cost_per_1k=0.000001"),
        /permission denied/,
      );
    });
    // Negative-path evidence: no row was written and catalogue prices are unchanged.
    const models = await db.query("SELECT model_key FROM models WHERE org_id=$1 ORDER BY 1", [org]);
    assert.deepEqual(
      models.rows.map((r) => r.model_key),
      ["google/gemini-flash-latest", "google/gemini-flash-lite-latest"],
    );
    const price = await db.query(
      "SELECT input_cost_per_1k::text AS i FROM platform_models WHERE model_key='openai/gpt-4.1'",
    );
    assert.equal(Number(price.rows[0].i), 0.002);
  } finally {
    await db.close();
  }
});

test("F1: a trialing org is held to the platform trial spend ceiling at admission", async () => {
  const db = await migratedDb();
  try {
    const owner = "00000000-0000-4000-8000-00000000f1b1";
    const org = "00000000-0000-4000-8000-00000000f1b2";
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'tc','tc',$2)", [
      org,
      owner,
    ]);
    // A tenant-raised budget does not lift the platform ceiling.
    await db.query(
      "INSERT INTO budgets(org_id,name,scope,period,limit_usd,action_on_exceed,status) VALUES($1,'b','organization','monthly',1000000000,'ALLOW','active')",
      [org],
    );
    const caps = await db.query(
      "SELECT plan_key, trial_monthly_spend_cap_usd::float8 AS cap FROM billing_plans ORDER BY plan_key",
    );
    assert.deepEqual(caps.rows, [
      { plan_key: "enterprise", cap: 25 },
      { plan_key: "solo", cap: 10 },
      { plan_key: "team", cap: 25 },
    ]);
    assert.equal((await reserveOn(db, org, "trial-1", 20)).admitted, true);
    // 20 held + 6 > 25: refused, nothing reserved.
    assert.deepEqual(await reserveOn(db, org, "trial-2", 6), {
      admitted: false,
      reason: "Trial spend ceiling reached.",
    });
    // Settled spend counts too.
    await db.query(
      "INSERT INTO requests(org_id,decision,idempotency_key,cost_usd,status) VALUES($1,'ALLOW','trial-1',20,'completed')",
      [org],
    );
    await db.query("SELECT nexora_settle($1,'trial-1')", [org]);
    assert.equal((await reserveOn(db, org, "trial-3", 6)).admitted, false);
    assert.equal((await reserveOn(db, org, "trial-4", 4)).admitted, true);
    const held = await db.query(
      "SELECT array_agg(idempotency_key ORDER BY idempotency_key) AS k FROM gateway_reservations WHERE org_id=$1",
      [org],
    );
    assert.deepEqual(held.rows[0].k, ["trial-1", "trial-4"]);
    // A paid subscription is governed by its own budgets, not the trial ceiling.
    await db.query(
      "UPDATE billing_subscriptions SET status='active',trial_ends_at=NULL WHERE org_id=$1",
      [org],
    );
    assert.equal((await reserveOn(db, org, "paid-1", 50)).admitted, true);
  } finally {
    await db.close();
  }
});

test("F4: rotation is limited to the owner or a dominating role and never reactivates", async () => {
  const db = await migratedDb();
  try {
    const org = "00000000-0000-4000-8000-00000000f4a1";
    const admin = "00000000-0000-4000-8000-00000000f4a2";
    const agadm = "00000000-0000-4000-8000-00000000f4a3";
    const agadm2 = "00000000-0000-4000-8000-00000000f4a4";
    const adminBot = "00000000-0000-4000-8000-00000000f4a5";
    const draftBot = "00000000-0000-4000-8000-00000000f4a6";
    const peerBot = "00000000-0000-4000-8000-00000000f4a7";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2),($3)", [admin, agadm, agadm2]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'r4','r4',$2)", [
      org,
      admin,
    ]);
    await db.query(
      "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin'),($1,$3,'agent_admin'),($1,$4,'agent_admin')",
      [org, admin, agadm, agadm2],
    );
    await db.query(
      `INSERT INTO agents(id,org_id,name,slug,owner_id,status) VALUES
        ($1,$4,'admin-bot','admin-bot',$5,'suspended'),
        ($2,$4,'draft-bot','draft-bot',$5,'draft'),
        ($3,$4,'peer-bot','peer-bot',$6,'active')`,
      [adminBot, draftBot, peerBot, org, admin, agadm2],
    );
    await db.query(
      "INSERT INTO agent_capabilities(org_id,agent_id,capability,granted_by) VALUES($1,$2,'audit:export',$3),($1,$4,'model:invoke',$5)",
      [org, adminBot, admin, peerBot, agadm2],
    );
    let rotation = 0;
    const rotate = (agent, actor) =>
      db.query("SELECT nexora_rotate_agent($1,$2,$3,$4,'nxr_aaaaaaaa')", [
        org,
        agent,
        actor,
        (++rotation).toString(16).padStart(64, "b"),
      ]);
    const state = async (agent) =>
      (await db.query("SELECT status::text, token_hash FROM agents WHERE id=$1", [agent])).rows[0];

    // The audit PoC: an agent_admin takes over the org_admin's suspended agent.
    await assert.rejects(rotate(adminBot, agadm), /Forbidden/);
    assert.deepEqual(await state(adminBot), { status: "suspended", token_hash: null });
    // Even the owner cannot reactivate a suspended agent by rotating it.
    await assert.rejects(rotate(adminBot, admin), /Agent unavailable/);
    assert.deepEqual(await state(adminBot), { status: "suspended", token_hash: null });
    // A claim against the would-be credential fails: nothing was issued.
    await assert.rejects(
      db.query("SELECT nexora_claim_agent($1, gen_random_uuid(), $2)", [adminBot, "b".repeat(64)]),
      /Agent unavailable/,
    );
    // agent_admin cannot rotate a draft agent owned by an org_admin either.
    await assert.rejects(rotate(draftBot, agadm), /Forbidden/);
    // Positive: the owner issues the first credential of a draft agent.
    await rotate(draftBot, admin);
    assert.equal((await state(draftBot)).status, "active");
    // Positive: a peer agent_admin holds every role of the owner and can
    // grant model:invoke, so it may rotate the peer's agent.
    await rotate(peerBot, agadm);
    assert.match((await state(peerBot)).token_hash, /^b+[0-9a-f]$/);
    // ...but not once the agent holds a capability the caller cannot grant.
    await db.query(
      "INSERT INTO agent_capabilities(org_id,agent_id,capability,granted_by) VALUES($1,$2,'findings:resolve',$3)",
      [org, peerBot, admin],
    );
    await assert.rejects(rotate(peerBot, agadm), /Forbidden/);
    // org_admin dominates the agent_admin owner.
    await rotate(peerBot, admin);
    const audits = await db.query(
      "SELECT actor_id, resource_id FROM audit_events WHERE org_id=$1 AND action='agent.credential_rotated' ORDER BY created_at, id",
      [org],
    );
    assert.equal(audits.rows.length, 3);
    assert.equal(
      audits.rows.some((r) => r.resource_id === adminBot),
      false,
    );
  } finally {
    await db.close();
  }
});

test("F4: capability grants cannot exceed the granter's roles", async () => {
  const db = await migratedDb();
  try {
    const org = "00000000-0000-4000-8000-00000000f4b1";
    const admin = "00000000-0000-4000-8000-00000000f4b2";
    const agadm = "00000000-0000-4000-8000-00000000f4b3";
    const dev = "00000000-0000-4000-8000-00000000f4b4";
    const bot = "00000000-0000-4000-8000-00000000f4b5";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2),($3)", [admin, agadm, dev]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'g4','g4',$2)", [
      org,
      admin,
    ]);
    await db.query(
      "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin'),($1,$3,'agent_admin'),($1,$4,'developer')",
      [org, admin, agadm, dev],
    );
    await db.query(
      "INSERT INTO agents(id,org_id,name,slug,owner_id,status) VALUES($1,$2,'bot','bot',$3,'active')",
      [bot, org, admin],
    );
    const grant = (actor, capability) =>
      db.query("SELECT nexora_grant_agent_capability($1,$2,$3,$4) AS id", [
        org,
        bot,
        actor,
        capability,
      ]);
    const caps = async () =>
      (
        await db.query(
          "SELECT capability FROM agent_capabilities WHERE agent_id=$1 ORDER BY capability",
          [bot],
        )
      ).rows.map((r) => r.capability);

    // The audit PoC: agent_admin grants audit:export to an org_admin-owned agent.
    await assert.rejects(grant(agadm, "audit:export"), /Role cannot grant this capability/);
    await assert.rejects(grant(agadm, "findings:resolve"), /Role cannot grant this capability/);
    await assert.rejects(grant(dev, "model:invoke"), /Forbidden/);
    assert.deepEqual(await caps(), []);
    // Positive paths, each audited in the same transaction.
    await grant(agadm, "model:invoke");
    await grant(admin, "audit:export");
    assert.deepEqual(await caps(), ["audit:export", "model:invoke"]);
    const audited = await db.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE org_id=$1 AND action='control.grant-capability'",
      [org],
    );
    assert.equal(audited.rows[0].n, 2);
    // Cross-tenant: the grant is bound to the agent's organization.
    const other = "00000000-0000-4000-8000-00000000f4b6";
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'o4','o4',$2)", [
      other,
      admin,
    ]);
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
      other,
      admin,
    ]);
    await assert.rejects(
      db.query("SELECT nexora_grant_agent_capability($1,$2,$3,'model:invoke')", [
        other,
        bot,
        admin,
      ]),
      /Agent unavailable/,
    );
  } finally {
    await db.close();
  }
});

test("F5: a direct PostgREST policy edit is refused; content changes always bump the version", async () => {
  const db = await migratedDb();
  try {
    const org = "00000000-0000-4000-8000-00000000f5a1";
    const owner = "00000000-0000-4000-8000-00000000f5a2";
    const gov = "00000000-0000-4000-8000-00000000f5a3";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [owner, gov]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'p5','p5',$2)", [
      org,
      owner,
    ]);
    await db.query(
      "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin'),($1,$3,'governance_admin')",
      [org, owner, gov],
    );
    const policy = (
      await db.query(
        `INSERT INTO policies(org_id,created_by,name,priority,action,scope,status,conditions)
         VALUES($1,$2,'Restricted Data Protection',10,'BLOCK','organization','active','[{"field":"detection_category","op":"in","value":["ssn","credit_card"]}]')
         RETURNING id`,
        [org, owner],
      )
    ).rows[0].id;
    const counts = async () =>
      (
        await db.query(
          "SELECT (SELECT count(*) FROM audit_events WHERE org_id=$1)::int AS audits, (SELECT count(*) FROM policy_versions WHERE org_id=$1)::int AS versions",
          [org],
        )
      ).rows[0];
    const before = await counts();

    await asAuthenticated(db, gov, async () => {
      // The audit PoC: BLOCK -> LOG with no version bump.
      await assert.rejects(
        db.query("UPDATE policies SET action='LOG', conditions='[]' WHERE id=$1", [policy]),
        /permission denied/,
      );
      await assert.rejects(
        db.query("DELETE FROM policies WHERE id=$1", [policy]),
        /permission denied/,
      );
      await assert.rejects(
        db.query(
          "INSERT INTO policies(org_id,created_by,name,action) VALUES($1,$2,'shadow','ALLOW')",
          [org, gov],
        ),
        /permission denied/,
      );
      await assert.rejects(
        db.query(
          "INSERT INTO policy_versions(org_id,policy_id,version,snapshot,created_by) VALUES($1,$2,9,'{}',$3)",
          [org, policy, gov],
        ),
        /permission denied/,
      );
      // Reads still work.
      const visible = await db.query("SELECT action::text, version FROM policies WHERE id=$1", [
        policy,
      ]);
      assert.deepEqual(visible.rows, [{ action: "BLOCK", version: 1 }]);
    });
    assert.deepEqual(await counts(), before);

    // Even the service role cannot change content under an existing version.
    await assert.rejects(
      db.query("UPDATE policies SET action='LOG' WHERE id=$1", [policy]),
      /require a new policy version/,
    );
    await assert.rejects(
      db.query("UPDATE policies SET version=0 WHERE id=$1", [policy]),
      /cannot decrease/,
    );
    // The server path (version bump) is accepted.
    await db.query("UPDATE policies SET action='LOG', version=version+1 WHERE id=$1", [policy]);
    const after = await db.query("SELECT action::text, version FROM policies WHERE id=$1", [
      policy,
    ]);
    assert.deepEqual(after.rows, [{ action: "LOG", version: 2 }]);
  } finally {
    await db.close();
  }
});

test("F7: nexora_release_reservation frees a never-dispatched hold at zero and keeps replay protection", async () => {
  const db = await migratedDb();
  try {
    const owner = "00000000-0000-4000-8000-00000000f7a1";
    const org = "00000000-0000-4000-8000-00000000f7a2";
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'f7','f7',$2)", [
      org,
      owner,
    ]);
    await db.query(
      "INSERT INTO budgets(org_id,name,scope,period,limit_usd,action_on_exceed,status) VALUES($1,'b','organization','monthly',1,'BLOCK','active')",
      [org],
    );
    assert.equal((await reserveOn(db, org, "k1", 0.9)).admitted, true);
    // Held funds block the next call until the hold is resolved.
    assert.equal((await reserveOn(db, org, "k2", 0.5)).admitted, false);
    await db.query(
      "INSERT INTO requests(org_id,decision,idempotency_key,cost_usd,status) VALUES($1,'LOG','k1',0,'provider_error')",
      [org],
    );
    // nexora_settle refuses provider_error by design (ambiguous spend).
    await assert.rejects(db.query("SELECT nexora_settle($1,'k1')", [org]), /terminal result/);
    await db.query("SELECT nexora_release_reservation($1,'k1')", [org]);
    const row = await db.query(
      "SELECT settled, reserved_usd::float8 AS r FROM gateway_reservations WHERE org_id=$1 AND idempotency_key='k1'",
      [org],
    );
    assert.deepEqual(row.rows, [{ settled: true, r: 0 }]);
    assert.equal((await reserveOn(db, org, "k2", 0.5)).admitted, true);
    // The key still cannot be replayed.
    assert.equal((await reserveOn(db, org, "k1", 0.1)).admitted, false);
    // A request with recorded cost is never released.
    await db.query(
      "INSERT INTO requests(org_id,decision,idempotency_key,cost_usd,status) VALUES($1,'LOG','k2',0.2,'completed')",
      [org],
    );
    await assert.rejects(
      db.query("SELECT nexora_release_reservation($1,'k2')", [org]),
      /recorded cost/,
    );
    const priv = await db.query(
      "SELECT has_function_privilege('authenticated','public.nexora_release_reservation(uuid,text)','EXECUTE') AS a, has_function_privilege('anon','public.nexora_release_reservation(uuid,text)','EXECUTE') AS n",
    );
    assert.deepEqual(priv.rows[0], { a: false, n: false });
  } finally {
    await db.close();
  }
});

test("F9: an org admin cannot add another user to the organization through PostgREST", async () => {
  const db = await migratedDb();
  try {
    const admin = "00000000-0000-4000-8000-00000000f9a1";
    const platform = "00000000-0000-4000-8000-00000000f9a2";
    const victim = "00000000-0000-4000-8000-00000000f9a3";
    const founder = "00000000-0000-4000-8000-00000000f9a4";
    const org = "00000000-0000-4000-8000-00000000f9a5";
    const fresh = "00000000-0000-4000-8000-00000000f9a6";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2),($3),($4)", [
      admin,
      platform,
      victim,
      founder,
    ]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'m9','m9',$2)", [
      org,
      admin,
    ]);
    await db.query(
      "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin'),($1,$3,'platform_admin')",
      [org, admin, platform],
    );
    for (const actor of [admin, platform]) {
      await asAuthenticated(db, actor, async () => {
        for (const role of ["viewer", "org_admin"])
          await assert.rejects(
            db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,$3)", [
              org,
              victim,
              role,
            ]),
            /row-level security/,
          );
      });
    }
    const victimRows = await db.query(
      "SELECT count(*)::int AS n FROM org_members WHERE user_id=$1",
      [victim],
    );
    assert.equal(victimRows.rows[0].n, 0, "the victim was not added");
    // Bootstrap of one's own new organization still works.
    await asAuthenticated(db, founder, async () => {
      await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'f9','f9',$2)", [
        fresh,
        founder,
      ]);
      const ok = await db.query(
        "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin') RETURNING role",
        [fresh, founder],
      );
      assert.deepEqual(ok.rows, [{ role: "org_admin" }]);
      // ...but not a second, self-granted role once the org has a member.
      await assert.rejects(
        db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
          fresh,
          victim,
        ]),
      );
    });
  } finally {
    await db.close();
  }
});

test("F11: inventory:write is backfilled for agents that already report inventory", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email varchar(255));
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT null::uuid $$;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
    `);
    const names = (await readdir("supabase/migrations")).filter((n) => n.endsWith(".sql")).sort();
    const target = "20261201000700_inventory_write_capability.sql";
    for (const name of names.filter((n) => n < target))
      await db.exec(await readFile("supabase/migrations/" + name, "utf8"));
    const owner = "00000000-0000-4000-8000-0000000011a1";
    const org = "00000000-0000-4000-8000-0000000011a2";
    const device = "00000000-0000-4000-8000-0000000011a3";
    const reader = "00000000-0000-4000-8000-0000000011a4";
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'i','i',$2)", [
      org,
      owner,
    ]);
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
      org,
      owner,
    ]);
    await db.query(
      "INSERT INTO agents(id,org_id,name,slug,owner_id,status) VALUES($1,$3,'d','d',$4,'active'),($2,$3,'r','r',$4,'active')",
      [device, reader, org, owner],
    );
    await db.query(
      "INSERT INTO agent_capabilities(org_id,agent_id,capability,granted_by) VALUES($1,$2,'requests:read',$3),($1,$4,'requests:read',$3)",
      [org, device, owner, reader],
    );
    for (const key of ["a".repeat(64), "b".repeat(64)])
      await db.query(
        "INSERT INTO device_ai_inventory(org_id,agent_id,device_fingerprint,platform,observation_key,observation_type,app_name) VALUES($1,$2,$3,'linux',$4,'desktop_app','ChatGPT')",
        [org, device, "c".repeat(64), key],
      );
    await db.exec(await readFile("supabase/migrations/" + target, "utf8"));
    // Idempotent replay.
    await db.exec(await readFile("supabase/migrations/" + target, "utf8"));
    const caps = await db.query(
      "SELECT agent_id, capability, granted_by FROM agent_capabilities WHERE capability='inventory:write'",
    );
    assert.deepEqual(caps.rows, [
      { agent_id: device, capability: "inventory:write", granted_by: owner },
    ]);
    const audited = await db.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action='agent.capability_backfilled'",
    );
    assert.equal(audited.rows[0].n, 1);

    // Connect flow: the scope can be requested; only agent administration roles grant it.
    const dev = "00000000-0000-4000-8000-0000000011a5";
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'developer')", [
      org,
      dev,
    ]);
    await db.query(
      "SELECT nexora_start_connection($1,'ABCDEF0011','Collector',ARRAY['inventory:write']::text[],$2)",
      ["d".repeat(64), "e".repeat(64)],
    );
    await assert.rejects(
      db.query(
        "SELECT nexora_consent_connection('ABCDEF0011',$1,$2,true,ARRAY['inventory:write']::text[])",
        [org, dev],
      ),
      /Role cannot grant inventory uploads/,
    );
    const aid = (
      await db.query(
        "SELECT nexora_consent_connection('ABCDEF0011',$1,$2,true,ARRAY['inventory:write']::text[]) AS id",
        [org, owner],
      )
    ).rows[0].id;
    assert.ok(aid);
  } finally {
    await db.close();
  }
});

test("F11: inventory:write is also backfilled for connectors whose earlier reports were empty", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email varchar(255));
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT null::uuid $$;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
    `);
    const names = (await readdir("supabase/migrations")).filter((n) => n.endsWith(".sql")).sort();
    const target = "20261201000800_inventory_write_backfill_empty_reports.sql";
    for (const name of names.filter((n) => n < target))
      await db.exec(await readFile("supabase/migrations/" + name, "utf8"));
    const owner = "00000000-0000-4000-8000-0000000012a1";
    const org = "00000000-0000-4000-8000-0000000012a2";
    const empty = "00000000-0000-4000-8000-0000000012a3";
    const failed = "00000000-0000-4000-8000-0000000012a4";
    const never = "00000000-0000-4000-8000-0000000012a5";
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'e','e',$2)", [
      org,
      owner,
    ]);
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
      org,
      owner,
    ]);
    await db.query(
      "INSERT INTO agents(id,org_id,name,slug,owner_id,status) VALUES($1,$4,'a','a',$5,'active'),($2,$4,'b','b',$5,'active'),($3,$4,'c','c',$5,'active')",
      [empty, failed, never, org, owner],
    );
    // An empty report writes no inventory row but records a successful audit event.
    for (const [agent, result] of [
      [empty, "success"],
      [failed, "failure"],
    ])
      await db.query(
        "INSERT INTO audit_events(org_id,actor_type,action,resource,result,metadata) VALUES($1,'agent','device.ai_inventory_reported','device_ai_inventory',$2,jsonb_build_object('agentId',$3::text,'observationCount',0))",
        [org, result, agent],
      );
    const sql = await readFile("supabase/migrations/" + target, "utf8");
    // Before this migration the empty reporter has no inventory:write.
    const before = await db.query(
      "SELECT count(*)::int AS n FROM agent_capabilities WHERE capability='inventory:write'",
    );
    assert.equal(before.rows[0].n, 0);
    await db.exec(sql);
    await db.exec(sql); // idempotent replay
    const caps = await db.query(
      "SELECT agent_id, granted_by FROM agent_capabilities WHERE capability='inventory:write'",
    );
    assert.deepEqual(caps.rows, [{ agent_id: empty, granted_by: owner }]);
    const audited = await db.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action='agent.capability_backfilled'",
    );
    assert.equal(audited.rows[0].n, 1);
  } finally {
    await db.close();
  }
});

test("2026-12-01 migration verification script passes after 000100..000800 and catches regressions", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email varchar(255));
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT null::uuid $$;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
      CREATE SCHEMA supabase_migrations;
      CREATE TABLE supabase_migrations.schema_migrations(version text PRIMARY KEY, name text);
    `);
    const names = (await readdir("supabase/migrations")).filter((n) => n.endsWith(".sql")).sort();
    for (const name of names) {
      await db.exec(await readFile("supabase/migrations/" + name, "utf8"));
      // The Supabase connector records the filename stem as `name`.
      await db.query("INSERT INTO supabase_migrations.schema_migrations VALUES($1,$2)", [
        name.slice(0, 14),
        name.replace(/\.sql$/, ""),
      ]);
    }
    const script = await readFile("scripts/verify-migrations-20261201.sql", "utf8");
    const failing = async () => (await db.query(script)).rows.filter((r) => !r.ok).map((r) => r.id);
    assert.deepEqual(await failing(), [], "every check passes on a correctly migrated database");

    // Mutation checks: undoing each control is reported by the script.
    for (const [sql, id] of [
      ["GRANT UPDATE ON public.models TO authenticated", 13],
      ["GRANT UPDATE ON public.policies TO authenticated", 30],
      ["ALTER TABLE public.policies DISABLE TRIGGER policies_version_guard", 31],
      ["GRANT EXECUTE ON FUNCTION public.nexora_release_reservation(uuid,text) TO anon", 40],
      [
        "UPDATE public.billing_plans SET trial_monthly_spend_cap_usd = NULL WHERE plan_key = 'solo'",
        15,
      ],
      [
        'CREATE POLICY "admin add member" ON public.org_members FOR INSERT TO authenticated WITH CHECK (true)',
        60,
      ],
      ["DELETE FROM supabase_migrations.schema_migrations WHERE name LIKE '20261201000800%'", 2],
    ]) {
      await db.exec("BEGIN");
      try {
        await db.exec(sql);
        assert.ok((await failing()).includes(id), `check ${id} catches: ${sql}`);
      } finally {
        await db.exec("ROLLBACK");
      }
    }
  } finally {
    await db.close();
  }
});

test("F2: EDM fingerprints are service-role written, salts unreadable, labels tenant-scoped", async () => {
  const db = await migratedDb();
  try {
    const org = "00000000-0000-4000-8000-00000000f2a1";
    const other = "00000000-0000-4000-8000-00000000f2a2";
    const admin = "00000000-0000-4000-8000-00000000f2a3";
    const stranger = "00000000-0000-4000-8000-00000000f2a4";
    await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [admin, stranger]);
    await db.query(
      "INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'e1','e1',$3),($2,'e2','e2',$4)",
      [org, other, admin, stranger],
    );
    await db.query(
      "INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin'),($3,$4,'org_admin')",
      [org, admin, other, stranger],
    );
    // Service-role path: the salt comes from the database default.
    await db.query("INSERT INTO org_fingerprint_salts(org_id) VALUES($1),($2)", [org, other]);
    const salts = (await db.query("SELECT org_id, salt FROM org_fingerprint_salts")).rows;
    assert.equal(salts.length, 2);
    assert.ok(salts.every((s) => /^[0-9a-f]{64}$/.test(s.salt)));
    assert.notEqual(salts[0].salt, salts[1].salt);
    const fp = "a".repeat(64);
    await db.query(
      "INSERT INTO sensitive_value_fingerprints(org_id,fingerprint,label) VALUES($1,$2,'Project codename'),($3,$2,'Other tenant')",
      [org, fp, other],
    );
    await assert.rejects(
      db.query(
        "INSERT INTO sensitive_value_fingerprints(org_id,fingerprint,label) VALUES($1,'zz','x')",
        [org],
      ),
      /check constraint/,
    );

    await asAuthenticated(db, admin, async () => {
      const labels = await db.query("SELECT id, label FROM sensitive_value_fingerprints");
      assert.deepEqual(
        labels.rows.map((r) => r.label),
        ["Project codename"],
      );
      await assert.rejects(
        db.query("SELECT fingerprint FROM sensitive_value_fingerprints"),
        /permission denied/,
      );
      await assert.rejects(db.query("SELECT salt FROM org_fingerprint_salts"), /permission denied/);
      await assert.rejects(
        db.query(
          "INSERT INTO sensitive_value_fingerprints(org_id,fingerprint,label) VALUES($1,$2,'x')",
          [org, "b".repeat(64)],
        ),
        /permission denied/,
      );
      await assert.rejects(
        db.query("DELETE FROM sensitive_value_fingerprints WHERE org_id=$1", [org]),
        /permission denied/,
      );
    });
    await db.exec("SET ROLE anon");
    await assert.rejects(
      db.query("SELECT label FROM sensitive_value_fingerprints"),
      /permission denied/,
    );
    await db.exec("RESET ROLE");
  } finally {
    await db.close();
  }
});

test("P1.7: decision labels are role-gated, tenant-checked, append-only; the aggregate needs consent and 5 organizations", async () => {
  const db = await migratedDb();
  try {
    const id = (n) => `00000000-0000-4000-8000-0000000017${String(n).padStart(2, "0")}`;
    const orgs = [1, 2, 3, 4, 5, 6].map(id);
    const admins = [11, 12, 13, 14, 15, 16].map(id);
    const developer = id(20);
    for (const user of [...admins, developer])
      await db.query("INSERT INTO auth.users(id) VALUES($1)", [user]);
    const requests = [];
    for (const [i, org] of orgs.entries()) {
      await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,$2,$2,$3)", [
        org,
        `o${i}`,
        admins[i],
      ]);
      await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
        org,
        admins[i],
      ]);
      const r = await db.query(
        "INSERT INTO requests(org_id,idempotency_key,decision,status,cost_usd) VALUES($1,$2,'BLOCK','blocked',0) RETURNING id",
        [org, `p17-${i}`],
      );
      requests.push(r.rows[0].id);
    }
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'developer')", [
      orgs[0],
      developer,
    ]);
    const label = (org, actor, request, lbl = "false_positive", reason = "policy_too_strict") =>
      db.query("SELECT nexora_label_decision($1,$2,$3,NULL,NULL,$4,$5) AS id", [
        org,
        actor,
        request,
        lbl,
        reason,
      ]);

    // Role gate and tenant checks.
    await assert.rejects(label(orgs[0], developer, requests[0]), /Forbidden/);
    await assert.rejects(label(orgs[0], admins[1], requests[0]), /Forbidden/);
    await assert.rejects(label(orgs[0], admins[0], requests[1]), /Request not found/);
    await assert.rejects(
      db.query("SELECT nexora_label_decision($1,$2,$3,$4,NULL,'approved','other')", [
        orgs[0],
        admins[0],
        requests[0],
        id(99),
      ]),
      /Execution not found/,
    );
    await assert.rejects(
      db.query("SELECT nexora_label_decision($1,$2,$3,NULL,$4,'approved','other')", [
        orgs[0],
        admins[0],
        requests[0],
        "a".repeat(64),
      ]),
      /Governance event not found/,
    );
    await assert.rejects(label(orgs[0], admins[0], requests[0], "approved", "free text"), /enum/);
    for (const [i, org] of orgs.entries()) await label(org, admins[i], requests[i]);

    // Append-only, even for the service role.
    await assert.rejects(db.query("UPDATE decision_labels SET label='approved'"), /immutable/);
    await assert.rejects(db.query("DELETE FROM decision_labels"), /immutable/);

    // Members read only their own organization's labels; no direct writes or RPC calls.
    await asAuthenticated(db, admins[0], async () => {
      const rows = await db.query("SELECT org_id FROM decision_labels");
      assert.deepEqual(
        rows.rows.map((r) => r.org_id),
        [orgs[0]],
      );
      await assert.rejects(
        db.query(
          "INSERT INTO decision_labels(org_id,request_id,label,reason,labeled_by) VALUES($1,$2,'approved','other',$3)",
          [orgs[0], requests[0], admins[0]],
        ),
        /permission denied/,
      );
      await assert.rejects(
        db.query("INSERT INTO org_learning_consent(org_id,share_anonymized) VALUES($1,true)", [
          orgs[0],
        ]),
        /permission denied/,
      );
      await assert.rejects(db.query("SELECT * FROM learning_aggregate"), /permission denied/);
      await assert.rejects(
        db.query("SELECT nexora_label_decision($1,$2,$3,NULL,NULL,'approved','other')", [
          orgs[0],
          admins[0],
          requests[0],
        ]),
        /permission denied/,
      );
      await assert.rejects(
        db.query("SELECT nexora_set_learning_consent($1,$2,true)", [orgs[0], admins[0]]),
        /permission denied/,
      );
    });

    // Consent: org_admin only.
    await assert.rejects(
      db.query("SELECT nexora_set_learning_consent($1,$2,true)", [orgs[0], developer]),
      /Forbidden/,
    );
    const aggregate = async () => {
      await db.query("SELECT nexora_refresh_learning_aggregate()");
      return (await db.query("SELECT * FROM learning_aggregate")).rows;
    };
    // 4 consenting organizations: below the threshold, nothing is published.
    for (let i = 0; i < 4; i++)
      await db.query("SELECT nexora_set_learning_consent($1,$2,true)", [orgs[i], admins[i]]);
    assert.deepEqual(await aggregate(), []);
    // 5 consenting organizations: one anonymous group, no org_id column.
    await db.query("SELECT nexora_set_learning_consent($1,$2,true)", [orgs[4], admins[4]]);
    const published = await aggregate();
    assert.equal(published.length, 1);
    assert.deepEqual(Object.keys(published[0]).sort(), [
      "decision",
      "label",
      "labels",
      "organizations",
      "reason",
    ]);
    assert.equal(Number(published[0].organizations), 5);
    // The non-consenting sixth organization never counts; a revocation drops below 5 again.
    await db.query("SELECT nexora_set_learning_consent($1,$2,false)", [orgs[4], admins[4]]);
    assert.deepEqual(await aggregate(), []);
    const consent = await db.query(
      "SELECT share_anonymized, revoked_at IS NOT NULL AS revoked FROM org_learning_consent WHERE org_id=$1",
      [orgs[4]],
    );
    assert.deepEqual(consent.rows, [{ share_anonymized: false, revoked: true }]);
  } finally {
    await db.close();
  }
});

test("P1.9/P1.10: tool risk scores and sequence anomalies read only the caller's organization", async () => {
  const db = await migratedDb();
  try {
    const id = (n) => `00000000-0000-4000-8000-0000000019${String(n).padStart(2, "0")}`;
    const [orgA, orgB, owner, agentA, agentB] = [1, 2, 3, 4, 5].map(id);
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [owner]);
    for (const [org, slug] of [
      [orgA, "p19a"],
      [orgB, "p19b"],
    ])
      await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,$2,$2,$3)", [
        org,
        slug,
        owner,
      ]);
    await db.query(
      "INSERT INTO agents(id,org_id,name,slug,owner_id,status) VALUES($1,$3,'a','a',$5,'active'),($2,$4,'b','b',$5,'active')",
      [agentA, agentB, orgA, orgB, owner],
    );
    const tools = {};
    for (const [org, name] of [
      [orgA, "read"],
      [orgA, "write"],
      [orgA, "delete"],
      [orgB, "read"],
    ]) {
      const r = await db.query(
        "INSERT INTO mcp_tools(org_id,tool_name,required_capability) VALUES($1,$2,'tools:invoke') RETURNING id",
        [org, name],
      );
      tools[`${org}:${name}`] = r.rows[0].id;
    }
    let seq = 0;
    const call = (org, agent, tool, decision = "ALLOW", status = "completed") =>
      db.query(
        "INSERT INTO tool_invocations(org_id,agent_id,tool_id,idempotency_key,decision,status,created_at) VALUES($1,$2,$3,gen_random_uuid(),$4,$5,now()-make_interval(secs=>$6)) RETURNING id",
        [org, agent, tool, decision, status, 1000 - seq++],
      );
    const [read, write, del] = ["read", "write", "delete"].map((n) => tools[`${orgA}:${n}`]);
    const anomaly = async (tool, exclude = null) =>
      (
        await db.query("SELECT nexora_tool_sequence_anomaly($1,$2,$3,$4) AS a", [
          orgA,
          agentA,
          tool,
          exclude,
        ])
      ).rows[0].a;

    // Learning: under 20 calls nothing is flagged.
    for (let i = 0; i < 5; i++) await call(orgA, agentA, read);
    assert.deepEqual(await anomaly(del), { anomalous: false, baseline: "learning", history: 5 });
    // Baseline: read -> write -> read ... ; the last call is write.
    for (let i = 0; i < 16; i++) await call(orgA, agentA, i % 2 ? read : write);
    await call(orgA, agentA, write, "BLOCK", "blocked");
    assert.equal((await anomaly(read)).anomalous, false); // write -> read seen
    assert.equal((await anomaly(del)).anomalous, true); // write -> delete never seen
    // The in-flight invocation is excluded from its own baseline.
    const current = await call(orgA, agentA, del, "BLOCK", "pending_approval");
    assert.equal((await anomaly(del, current.rows[0].id)).anomalous, true);

    // Another organization's history never counts, and its tools never score here.
    for (let i = 0; i < 30; i++) await call(orgB, agentB, tools[`${orgB}:read`]);
    const scores = (await db.query("SELECT * FROM nexora_tool_risk_scores($1)", [orgA])).rows;
    assert.deepEqual(scores.map((s) => s.tool_id).sort(), [read, write, del].sort());
    const byTool = Object.fromEntries(scores.map((s) => [s.tool_id, s]));
    assert.equal(byTool[del].score, 50); // one call, held for approval
    assert.equal(byTool[del].band, "high");
    assert.equal(Number(byTool[write].blocked), 1);
    assert.equal(byTool[read].band, "low");

    // Service role only.
    await asAuthenticated(db, owner, async () => {
      await assert.rejects(
        db.query("SELECT * FROM nexora_tool_risk_scores($1)", [orgA]),
        /permission denied/,
      );
      await assert.rejects(anomaly(del), /permission denied/);
    });
  } finally {
    await db.close();
  }
});

test("Archived MCP servers free plan slots, and archiving is final", async () => {
  const db = await migratedDb();
  try {
    const org = "00000000-0000-4000-8000-000000002301";
    const user = "00000000-0000-4000-8000-000000002302";
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [user]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'arc','arc',$2)", [
      org,
      user,
    ]);
    await db.query(
      "UPDATE billing_subscriptions SET plan_key='team',status='trialing',trial_ends_at=now()+interval '7 days' WHERE org_id=$1",
      [org],
    );
    const add = (i) =>
      db.query(
        "INSERT INTO mcp_servers(org_id,name,url,created_by) VALUES($1,$2,'https://mcp.example.test',$3) RETURNING id",
        [org, `s${i}`, user],
      );
    const ids = [];
    for (let i = 0; i < 10; i++) ids.push((await add(i)).rows[0].id);
    await assert.rejects(add(10), /Plan resource limit reached/);
    // Suspended still counts; archived does not.
    await db.query("UPDATE mcp_servers SET status='suspended' WHERE id=$1", [ids[0]]);
    await assert.rejects(add(10), /Plan resource limit reached/);
    await db.query("UPDATE mcp_servers SET status='archived' WHERE id=$1", [ids[1]]);
    await add(10);
    await assert.rejects(add(11), /Plan resource limit reached/);
    // Final: an archived server cannot be reactivated (which would exceed the limit).
    for (const status of ["active", "suspended", "draft"])
      await assert.rejects(
        db.query("UPDATE mcp_servers SET status=$2 WHERE id=$1", [ids[1], status]),
        /cannot be reactivated/,
      );
  } finally {
    await db.close();
  }
});

test("BYOK: provider keys are sealed-only, admin-only, tenant-isolated and destroyed on revoke; platform access defaults to deny", async () => {
  const db = await migratedDb();
  try {
    const id = (n) => `00000000-0000-4000-8000-0000000024${String(n).padStart(2, "0")}`;
    const [orgA, orgB, adminA, adminB, developer] = [1, 2, 3, 4, 5].map(id);
    for (const u of [adminA, adminB, developer])
      await db.query("INSERT INTO auth.users(id) VALUES($1)", [u]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'ka','ka',$2)", [
      orgA,
      adminA,
    ]);
    await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'kb','kb',$2)", [
      orgB,
      adminB,
    ]);
    for (const [org, user, role] of [
      [orgA, adminA, "org_admin"],
      [orgB, adminB, "org_admin"],
      [orgA, developer, "developer"],
    ])
      await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,$3)", [
        org,
        user,
        role,
      ]);

    // Default deny: organizations created after the migration have no platform access.
    const access = async (org) =>
      Number(
        (await db.query("SELECT count(*) n FROM org_platform_key_access WHERE org_id=$1", [org]))
          .rows[0].n,
      );
    assert.equal(await access(orgA), 0);
    // Re-running the migration is idempotent and grandfathers organizations that exist then.
    const sql = await readFile("supabase/migrations/20261203000200_org_provider_keys.sql", "utf8");
    await db.exec(sql);
    await db.exec(sql);
    assert.equal(await access(orgA), 1);
    assert.equal(await access(orgB), 1);
    await db.query("DELETE FROM org_platform_key_access WHERE org_id=$1", [orgB]);

    const SEALED = "v1.AAAAAAAAAAAAAAAA.QUJDREVGR0g=";
    const set = (org, actor, vendor = "openai", value = SEALED, hint = "abcd") =>
      db.query("SELECT nexora_set_org_provider_key($1,$2,$3,$4,$5) AS id", [
        org,
        actor,
        vendor,
        value,
        hint,
      ]);

    await assert.rejects(set(orgA, developer), /Forbidden/);
    await assert.rejects(set(orgA, adminB), /Forbidden/); // another tenant's admin
    await assert.rejects(set(orgA, adminA, "openai", "sk-live-raw-key-value"), /sealed/);
    await assert.rejects(set(orgA, adminA, "mistral"), /vendor/i);
    await assert.rejects(set(orgA, adminA, "openai", SEALED, "toolong"), /check/);

    const first = (await set(orgA, adminA)).rows[0].id;
    const second = (await set(orgA, adminA, "openai", "v1.BBBBBBBBBBBBBBBB.WFla", "wxyz")).rows[0]
      .id;
    const rows = (
      await db.query(
        "SELECT id, ciphertext, revoked_at FROM org_provider_keys WHERE org_id=$1 ORDER BY created_at",
        [orgA],
      )
    ).rows;
    assert.equal(rows.length, 2);
    const old = rows.find((r) => r.id === first);
    assert.equal(old.ciphertext, null, "a replaced key's ciphertext is destroyed");
    assert.ok(old.revoked_at);
    assert.ok(rows.find((r) => r.id === second).ciphertext);
    // A second active key for the same vendor is impossible.
    await assert.rejects(
      db.query(
        "INSERT INTO org_provider_keys(org_id,vendor,ciphertext,key_hint,created_by) VALUES($1,'openai',$2,'abcd',$3)",
        [orgA, SEALED, adminA],
      ),
      /unique|duplicate/i,
    );

    // Revoke: admin only, tenant-scoped, destroys the ciphertext.
    await assert.rejects(
      db.query("SELECT nexora_revoke_org_provider_key($1,$2,'openai')", [orgA, developer]),
      /Forbidden/,
    );
    await assert.rejects(
      db.query("SELECT nexora_revoke_org_provider_key($1,$2,'openai')", [orgA, adminB]),
      /Forbidden/,
    );
    assert.equal(
      (await db.query("SELECT nexora_revoke_org_provider_key($1,$2,'openai') r", [orgA, adminA]))
        .rows[0].r,
      true,
    );
    assert.equal(
      (await db.query("SELECT nexora_revoke_org_provider_key($1,$2,'openai') r", [orgA, adminA]))
        .rows[0].r,
      false,
    );
    assert.equal(
      Number(
        (await db.query("SELECT count(*) n FROM org_provider_keys WHERE ciphertext IS NOT NULL"))
          .rows[0].n,
      ),
      0,
    );
    // Another organization is untouched by org A's revoke.
    await set(orgB, adminB);
    await db.query("SELECT nexora_revoke_org_provider_key($1,$2,'openai')", [orgA, adminA]);
    assert.equal(
      Number(
        (
          await db.query(
            "SELECT count(*) n FROM org_provider_keys WHERE org_id=$1 AND ciphertext IS NOT NULL",
            [orgB],
          )
        ).rows[0].n,
      ),
      1,
    );

    // Neither members nor anonymous users can read, write or call anything.
    for (const asUser of [(fn) => asAuthenticated(db, adminA, fn), (fn) => asAnon(db, fn)]) {
      await asUser(async () => {
        await assert.rejects(db.query("SELECT * FROM org_provider_keys"), /permission denied/);
        await assert.rejects(
          db.query("SELECT * FROM org_platform_key_access"),
          /permission denied/,
        );
        await assert.rejects(
          db.query("INSERT INTO org_platform_key_access(org_id) VALUES($1)", [orgB]),
          /permission denied/,
        );
        await assert.rejects(set(orgA, adminA), /permission denied/);
      });
    }
  } finally {
    await db.close();
  }
});

test("Audit evidence: append-only everywhere, signed checkpoints are consistent and per tenant, proof runs recorded, revoked connections archived", async () => {
  const { createHash } = await import("node:crypto");
  const db = await migratedDb();
  try {
    const id = (n) => `00000000-0000-4000-8000-0000000025${String(n).padStart(2, "0")}`;
    const [orgA, orgB, adminA, adminB] = [1, 2, 3, 4].map(id);
    for (const u of [adminA, adminB]) await db.query("INSERT INTO auth.users(id) VALUES($1)", [u]);
    for (const [org, user, slug] of [
      [orgA, adminA, "ea"],
      [orgB, adminB, "eb"],
    ]) {
      await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,$2,$2,$3)", [
        org,
        slug,
        user,
      ]);
      await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES($1,$2,'org_admin')", [
        org,
        user,
      ]);
    }
    const hash = (s) => createHash("sha256").update(s).digest("hex");
    const SIG = "A".repeat(86) + "==";

    // Append n governance events to an organization's chain; returns the hashes.
    const chains = {};
    const addEvents = async (org, n) => {
      const c = (chains[org] ??= { hashes: [], intent: null, execution: null });
      if (!c.intent) {
        c.intent = (
          await db.query(
            "INSERT INTO intents(org_id,objective_fingerprint) VALUES($1,$2) RETURNING id",
            [org, "f".repeat(16)],
          )
        ).rows[0].id;
        c.execution = (
          await db.query(
            "INSERT INTO governed_executions(org_id,intent_id,trace_id,actor_type) VALUES($1,$2,$3,'user') RETURNING id",
            [org, c.intent, "a".repeat(32)],
          )
        ).rows[0].id;
      }
      for (let i = 0; i < n; i++) {
        const h = hash(`${org}:${c.hashes.length}`);
        await db.query(
          "SELECT nexora_append_governance_event($1,gen_random_uuid(),$2,$3,NULL,$4,$5,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'PRE_EXECUTION','ALLOW','r',$6,now(),'v1','{}',$7,$8)",
          [
            org,
            "a".repeat(32),
            "b".repeat(16),
            c.execution,
            c.intent,
            "c".repeat(64),
            c.hashes.at(-1) ?? null,
            h,
          ],
        );
        c.hashes.push(h);
      }
      return c.hashes;
    };
    const candidates = async () =>
      (await db.query("SELECT * FROM nexora_checkpoint_candidates()")).rows;
    const record = (org, position, eventHash, prev, key = "0123456789abcdef") => {
      const checkpointHash = hash(`${org}:${position}:${eventHash}:${prev}`);
      return db
        .query("SELECT nexora_record_checkpoint($1,$2,$3,$4,$5,$6,$7) AS id", [
          org,
          position,
          eventHash,
          prev,
          checkpointHash,
          key,
          SIG,
        ])
        .then((r) => ({ id: r.rows[0].id, checkpointHash }));
    };

    // 1. Every evidence table is append-only and cannot be truncated, for every role.
    const evidence = [
      "audit_events",
      "governance_audit_events",
      "intent_lineage_events",
      "decision_labels",
      "execution_events",
      "audit_checkpoints",
      "proof_runs",
    ];
    for (const table of evidence) {
      const guards = await db.query(
        `SELECT
           count(*) FILTER (WHERE p.proname='nexora_reject_audit_mutation' AND (t.tgtype & 27)=27 AND (t.tgtype & 4)=0) AS row_guard,
           count(*) FILTER (WHERE p.proname='nexora_reject_audit_truncate' AND (t.tgtype & 34)=34 AND (t.tgtype & 1)=0) AS truncate_guard
         FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
         WHERE t.tgrelid=$1::regclass AND NOT t.tgisinternal`,
        [`public.${table}`],
      );
      assert.equal(Number(guards.rows[0].row_guard), 1, `${table}: update/delete guard`);
      assert.equal(Number(guards.rows[0].truncate_guard), 1, `${table}: truncate guard`);
      for (const role of ["anon", "authenticated", "service_role"])
        for (const privilege of ["UPDATE", "DELETE", "TRUNCATE"])
          assert.equal(
            (
              await db.query("SELECT has_table_privilege($1,$2,$3) AS allowed", [
                role,
                `public.${table}`,
                privilege,
              ])
            ).rows[0].allowed,
            false,
            `${role} must not ${privilege} ${table}`,
          );
      await assert.rejects(db.query(`TRUNCATE public.${table} CASCADE`), /cannot be truncated/);
    }

    // 2. Candidates, consistency and linking.
    assert.deepEqual(await candidates(), []);
    const a = await addEvents(orgA, 5);
    await addEvents(orgB, 2);
    const cand = await candidates();
    assert.equal(cand.length, 2);
    const candA = cand.find((c) => c.org_id === orgA);
    assert.equal(Number(candA.chain_position), 5);
    assert.equal(candA.event_hash, a[4]);
    assert.equal(candA.previous_checkpoint_hash, null);
    assert.equal(candA.head_matches, true);

    await assert.rejects(
      record(orgA, 5, hash("wrong"), null),
      /does not match the governance chain/,
    );
    // Another tenant's position and hash cannot be checkpointed for this organization.
    await assert.rejects(record(orgB, 5, a[4], null), /does not match the governance chain/);
    await assert.rejects(record(orgA, 5, a[4], hash("not-a-checkpoint")), /does not link/);
    const first = await record(orgA, 5, a[4], null);
    await assert.rejects(record(orgA, 5, a[4], first.checkpointHash), /not newer/);
    assert.equal((await candidates()).filter((c) => c.org_id === orgA).length, 0);

    // Appended evidence becomes a new candidate that links to the last checkpoint.
    await addEvents(orgA, 3);
    const next = (await candidates()).find((c) => c.org_id === orgA);
    assert.equal(Number(next.chain_position), 8);
    assert.equal(next.previous_checkpoint_hash, first.checkpointHash);
    await assert.rejects(record(orgA, 8, next.event_hash, null), /does not link/);

    // A rewritten link between checkpoints is refused, and a tampered head is flagged.
    await db.exec(
      "ALTER TABLE governance_audit_events DISABLE TRIGGER governance_audit_events_immutable",
    );
    await db.query(
      "UPDATE governance_audit_events SET previous_event_hash=$1 WHERE org_id=$2 AND chain_position=7",
      ["f".repeat(64), orgA],
    );
    await db.exec(
      "ALTER TABLE governance_audit_events ENABLE TRIGGER governance_audit_events_immutable",
    );
    await assert.rejects(record(orgA, 8, next.event_hash, first.checkpointHash), /chain is broken/);
    await db.query("UPDATE governance_audit_heads SET event_hash=$1 WHERE org_id=$2", [
      "e".repeat(64),
      orgB,
    ]);
    assert.equal(
      (await candidates()).find((c) => c.org_id === orgB).head_matches,
      false,
      "a head row that disagrees with the stored event is flagged",
    );

    // Checkpoints are append-only.
    await assert.rejects(
      db.query("UPDATE audit_checkpoints SET key_id='ffffffffffffffff'"),
      /immutable/,
    );
    await assert.rejects(db.query("DELETE FROM audit_checkpoints"), /immutable/);
    // Format checks: signature and hashes.
    await assert.rejects(
      db.query(
        "INSERT INTO audit_checkpoints(org_id,chain_position,event_hash,checkpoint_hash,key_id,signature) VALUES($1,99,$2,$2,'0123456789abcdef','short')",
        [orgA, "a".repeat(64)],
      ),
      /check/,
    );

    // Members read only their own organization's checkpoints; nobody else can write or call.
    await asAuthenticated(db, adminB, async () => {
      assert.equal((await db.query("SELECT org_id FROM audit_checkpoints")).rows.length, 0);
      await assert.rejects(
        db.query(
          "INSERT INTO audit_checkpoints(org_id,chain_position,event_hash,checkpoint_hash,key_id,signature) VALUES($1,1,$2,$2,'0123456789abcdef',$3)",
          [orgB, "a".repeat(64), SIG],
        ),
        /permission denied/,
      );
      await assert.rejects(
        db.query("SELECT * FROM nexora_checkpoint_candidates()"),
        /permission denied/,
      );
      await assert.rejects(db.query("SELECT * FROM proof_runs"), /permission denied/);
    });
    await asAuthenticated(db, adminA, async () => {
      assert.deepEqual(
        (await db.query("SELECT org_id FROM audit_checkpoints")).rows.map((r) => r.org_id),
        [orgA],
      );
    });
    await asAnon(db, async () => {
      await assert.rejects(db.query("SELECT * FROM audit_checkpoints"), /permission denied/);
    });

    // 3. Proof runs: idempotent per run, enumerated values, immutable, service role only.
    await db.query(
      "INSERT INTO proof_runs(proof,run_id,conclusion,trigger) VALUES('mcp','46997366682','success','schedule')",
    );
    await assert.rejects(
      db.query(
        "INSERT INTO proof_runs(proof,run_id,conclusion,trigger) VALUES('mcp','46997366682','failure','manual')",
      ),
      /unique|duplicate/i,
    );
    for (const bad of [
      "('other','1234567','success','manual')",
      "('mcp','1234567','maybe','manual')",
      "('mcp','abc','success','manual')",
      "('mcp','1234567','success','cron')",
    ])
      await assert.rejects(
        db.query(`INSERT INTO proof_runs(proof,run_id,conclusion,trigger) VALUES${bad}`),
        /check/,
      );
    await assert.rejects(db.query("UPDATE proof_runs SET conclusion='failure'"), /immutable/);
    await assert.rejects(db.query("DELETE FROM proof_runs"), /immutable/);

    // 4. A revoked connection is archived, loses its credential and frees its plan slot.
    const agent = id(30);
    await db.query(
      "INSERT INTO agents(id,org_id,name,slug,owner_id,status,token_hash,credential_expires_at) VALUES($1,$2,'conn','conn',$3,'active',$4,now()+interval '1 day')",
      [agent, orgA, adminA, "d".repeat(64)],
    );
    await db.query("SELECT nexora_revoke_connection($1,$2,$3)", [orgA, agent, adminA]);
    const revoked = (await db.query("SELECT status, token_hash FROM agents WHERE id=$1", [agent]))
      .rows[0];
    assert.equal(revoked.status, "archived");
    assert.equal(revoked.token_hash, null);
    await assert.rejects(
      db.query("SELECT nexora_revoke_connection($1,$2,$3)", [orgA, agent, adminB]),
      /Forbidden/,
    );
  } finally {
    await db.close();
  }
});

test("nexora_finalize_request writes the whole final record or none of it, per tenant, service role only", async () => {
  const db = await migratedDb();
  try {
    const u = (n) => `00000000-0000-4000-8000-00000000fa0${n}`;
    const [owner, org, other, agent, foreignAgent] = [u(1), u(2), u(3), u(4), u(5)];
    await db.query("INSERT INTO auth.users(id,email) VALUES($1,'fin@example.com')", [owner]);
    for (const [id, slug] of [
      [org, "fin-a"],
      [other, "fin-b"],
    ])
      await db.query("INSERT INTO organizations(id,name,slug,created_by) VALUES($1,$2,$2,$3)", [
        id,
        slug,
        owner,
      ]);
    for (const [id, o] of [
      [agent, org],
      [foreignAgent, other],
    ])
      await db.query("INSERT INTO agents(id,org_id,name,slug,owner_id) VALUES($1,$2,'a','a',$3)", [
        id,
        o,
        owner,
      ]);
    const request = (key, extra = {}) => ({
      // An org_id in the payload never decides the tenant.
      org_id: other,
      agent_id: agent,
      actor_type: "agent",
      source: "api",
      decision: "LOG",
      cost_usd: 0.002,
      status: "completed",
      idempotency_key: key,
      ...extra,
    });
    const finding = {
      severity: "high",
      category: "pii",
      title: "Email detected in prompt",
      detection_source: "pattern",
      confidence: 0.9,
    };
    const audit = {
      actor_type: "agent",
      source: "api",
      action: "gateway.request",
      resource: "model",
      result: "completed",
    };
    const approval = { requester_id: owner, action: "gateway.execute", risk: "high" };
    const finalize = async (
      o,
      req,
      { findings = [], approve = null, event = audit, settle } = {},
    ) =>
      (
        await db.query("SELECT nexora_finalize_request($1,$2,$3,$4,$5,$6) AS r", [
          o,
          JSON.stringify(req),
          JSON.stringify(findings),
          JSON.stringify(approve),
          JSON.stringify(event),
          settle ?? null,
        ])
      ).rows[0].r;
    const counts = async () =>
      (
        await db.query(
          `SELECT (SELECT count(*)::int FROM requests) AS requests,
             (SELECT count(*)::int FROM security_findings) AS findings,
             (SELECT count(*)::int FROM approvals) AS approvals,
             (SELECT count(*)::int FROM audit_events WHERE action='gateway.request') AS audits,
             (SELECT count(*)::int FROM gateway_reservations WHERE settled) AS settled`,
        )
      ).rows[0];
    const hold = (key) =>
      db.query(
        "INSERT INTO gateway_reservations(org_id,idempotency_key,reserved_usd) VALUES($1,$2,0.01)",
        [org, key],
      );

    await db.exec("SET ROLE service_role");
    await hold("k1");
    const saved = await finalize(org, request("k1"), { findings: [finding], settle: "settle" });
    assert.equal(saved.approval_id, null, "JSON null means no approval");
    const complete = { requests: 1, findings: 1, approvals: 0, audits: 1, settled: 1 };
    assert.deepEqual(await counts(), complete);
    const orgs = await db.query(
      `SELECT org_id, id AS request_id FROM requests UNION ALL
       SELECT org_id, request_id FROM security_findings UNION ALL
       SELECT org_id, request_id FROM audit_events WHERE action='gateway.request'`,
    );
    for (const row of orgs.rows)
      assert.deepEqual(row, { org_id: org, request_id: saved.request_id });

    // Any failing part leaves nothing behind, at every position in the record.
    await hold("k2");
    const refuse = async (message, ...args) => {
      await assert.rejects(finalize(...args), message);
      assert.deepEqual(await counts(), complete);
    };
    const bad = { ...finding, title: null };
    await refuse(/title/, org, request("k2"), { findings: [finding, bad], settle: "settle" });
    await refuse(/result/, org, request("k2"), {
      findings: [finding],
      event: { ...audit, result: null },
      settle: "settle",
    });
    await refuse(/terminal result/, org, request("k2", { status: "provider_error" }), {
      findings: [finding],
      settle: "settle",
    });
    await refuse(/recorded cost/, org, request("k2"), { settle: "release" });
    await refuse(/Invalid finalize/, org, request("k2"), { settle: "other" });
    // A replayed key cannot create a second record.
    await refuse(/requests_idempotency_unique/, org, request("k1"));
    // Another organization's agent, intent or execution is refused.
    await refuse(/Agent does not belong/, org, request("k2", { agent_id: foreignAgent }));
    await refuse(/Intent does not belong/, org, request("k2"), {
      approve: { ...approval, intent_id: u(9) },
    });
    await refuse(/Execution does not belong/, org, request("k2"), {
      approve: { ...approval, original_execution_id: u(9) },
    });

    // A call that never reached the provider releases its hold at zero.
    await finalize(org, request("k2", { status: "provider_error", cost_usd: 0 }), {
      settle: "release",
    });
    const released = await db.query(
      "SELECT settled, reserved_usd::float8 AS r FROM gateway_reservations WHERE idempotency_key='k2'",
    );
    assert.deepEqual(released.rows, [{ settled: true, r: 0 }]);
    // An ambiguous provider failure keeps its hold.
    await hold("k3");
    await finalize(org, request("k3", { status: "provider_error", cost_usd: 0 }));
    const kept = await db.query(
      "SELECT settled FROM gateway_reservations WHERE idempotency_key='k3'",
    );
    assert.deepEqual(kept.rows, [{ settled: false }]);
    await db.exec("RESET ROLE");

    for (const role of ["anon", "authenticated"]) {
      await db.exec(`SET ROLE ${role}`);
      await assert.rejects(
        finalize(org, request("k4")),
        /permission denied for function nexora_finalize_request/,
      );
      await db.exec("RESET ROLE");
    }
    // Re-applying the migration is safe.
    await db.exec(
      await readFile("supabase/migrations/20261223000100_finalize_request.sql", "utf8"),
    );
  } finally {
    await db.close();
  }
});
