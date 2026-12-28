// Numbers for the admin Members & Visitors Report:
//   - who clicked "Tailor My Resume to This Job" (ai_resume_clicks)
//   - who used the free try, or bought credits (tables from aiResumeTailor.ts)
//   - who started a paid subscription, and when (subscription_records)
import { query } from "../../db";
import { isMissingInStripe } from "./stripeAccount";

// ---------- DB setup (safe to run on every start) ----------
export async function ensureMemberActivityTables() {
  await query(`
    CREATE TABLE IF NOT EXISTS ai_resume_clicks (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      job_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_ai_resume_clicks_user_date ON ai_resume_clicks (user_id, created_at);
    CREATE TABLE IF NOT EXISTS subscription_records (
      subscription_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      plan_type TEXT NOT NULL,          -- 'student' | 'company'
      amount_cents INTEGER,
      status TEXT NOT NULL,
      cancelling BOOLEAN NOT NULL DEFAULT FALSE,
      started_at TIMESTAMPTZ NOT NULL,
      ended_at TIMESTAMPTZ
    );
  `);
}

// ---------- Recording ----------
export async function recordTailorClick(userId: number, rawJobId: unknown) {
  const n = Number(rawJobId);
  const jobId = Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
  // A double click counts once
  await query(
    `INSERT INTO ai_resume_clicks (user_id, job_id)
     SELECT $1::int, $2::int
     WHERE NOT EXISTS (
       SELECT 1 FROM ai_resume_clicks
       WHERE user_id = $1::int AND job_id IS NOT DISTINCT FROM $2::int
         AND created_at > NOW() - INTERVAL '10 seconds'
     )`,
    [userId, jobId]
  );
}

const fromUnix = (s: any): Date | null => (s ? new Date(Number(s) * 1000) : null);

// Called for every Stripe subscription event. A subscription is added once it is
// paid (active) or trialing; later events only update it.
export async function recordSubscription(userId: number, sub: any) {
  const status = String(sub.status);
  const cancelling = !!(sub.cancel_at_period_end || sub.cancel_at);
  const endedAt = fromUnix(sub.ended_at);

  const updated = await query(
    `UPDATE subscription_records SET status = $2, cancelling = $3, ended_at = $4 WHERE subscription_id = $1`,
    [sub.id, status, cancelling, endedAt]
  );
  if (updated.rowCount || (status !== "active" && status !== "trialing")) return;

  await query(
    `INSERT INTO subscription_records
       (subscription_id, user_id, plan_type, amount_cents, status, cancelling, started_at, ended_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (subscription_id) DO UPDATE
       SET status = EXCLUDED.status, cancelling = EXCLUDED.cancelling, ended_at = EXCLUDED.ended_at`,
    [
      sub.id,
      userId,
      sub.metadata?.subscriptionType === "company" ? "company" : "student",
      sub.items?.data?.[0]?.price?.unit_amount ?? null,
      status,
      cancelling,
      fromUnix(sub.start_date || sub.created) || new Date(),
      endedAt,
    ]
  );
}

// Subscriptions that started before this file existed: look them up once in Stripe
// (read only) to get their real start date.
export async function backfillSubscriptions(stripe: any) {
  const r = await query(
    `SELECT s.user_id, s.sub_id FROM (
       SELECT id AS user_id, subscription_id AS sub_id FROM users
       UNION ALL
       SELECT id, company_subscription_id FROM users
     ) s
     WHERE s.sub_id LIKE 'sub\\_%'
       AND NOT EXISTS (SELECT 1 FROM subscription_records r WHERE r.subscription_id = s.sub_id)
     ORDER BY s.user_id DESC LIMIT 100`
  );
  for (const row of r.rows) {
    try {
      await recordSubscription(row.user_id, await stripe.subscriptions.retrieve(row.sub_id));
    } catch (err) {
      if (!isMissingInStripe(err)) throw err; // ids from the previous Stripe account are skipped
    }
  }
}

// ---------- Report ----------
// memberFilterSql: conditions on users that leave out admins, bots; it uses $1 (excluded emails).
export async function getMemberActivityReport(opts: {
  from: string;
  to: string;
  tzOffset: number; // minutes, as given by the browser's getTimezoneOffset()
  memberFilterSql: string;
  excludedEmails: string[];
}) {
  const { from, to, memberFilterSql, excludedEmails } = opts;
  const tz = Number.isFinite(opts.tzOffset) ? Math.trunc(opts.tzOffset) : 0;
  const members = `user_id IN (SELECT id FROM users WHERE ${memberFilterSql})`;

  // One row per event, with the day in the admin's own time zone
  const events = `
    SELECT user_id, kind, ((at AT TIME ZONE 'UTC') - make_interval(mins => $2::int))::date AS day
    FROM (
      SELECT user_id, 'click' AS kind, created_at AS at FROM ai_resume_clicks
      UNION ALL
      SELECT user_id, 'free_try', created_at FROM ai_resume_usage WHERE source = 'free_trial'
      UNION ALL
      SELECT user_id, 'credits', created_at FROM ai_resume_credit_purchases
      UNION ALL
      SELECT user_id, 'subscription', started_at FROM subscription_records
    ) e
    WHERE ${members}`;
  const counts = `
    COUNT(*) FILTER (WHERE kind = 'click')::int AS clicks,
    COUNT(DISTINCT user_id) FILTER (WHERE kind = 'click')::int AS click_members,
    COUNT(*) FILTER (WHERE kind = 'free_try')::int AS free_tries,
    COUNT(*) FILTER (WHERE kind = 'credits')::int AS credit_purchases,
    COUNT(*) FILTER (WHERE kind = 'subscription')::int AS subscriptions`;

  const [daily, totals, active, perMember] = await Promise.all([
    query(
      `SELECT TO_CHAR(day, 'YYYY-MM-DD') AS day, ${counts} FROM (${events}) x
       WHERE day BETWEEN $3::date AND $4::date GROUP BY 1 ORDER BY 1`,
      [excludedEmails, tz, from, to]
    ),
    query(`SELECT ${counts} FROM (${events}) x WHERE day BETWEEN $3::date AND $4::date`, [
      excludedEmails,
      tz,
      from,
      to,
    ]),
    query(
      `SELECT COUNT(*)::int AS n FROM subscription_records
       WHERE status IN ('active', 'trialing') AND ${members}`,
      [excludedEmails]
    ),
    // All-time activity of each member who has any
    query(
      `SELECT u.id AS user_id,
              (SELECT COUNT(*)::int FROM ai_resume_clicks c WHERE c.user_id = u.id) AS clicks,
              (SELECT MAX(created_at) FROM ai_resume_clicks c WHERE c.user_id = u.id) AS last_click_at,
              (SELECT MIN(created_at) FROM ai_resume_usage g WHERE g.user_id = u.id AND g.source = 'free_trial') AS free_try_at,
              (SELECT COUNT(*)::int FROM ai_resume_credit_purchases p WHERE p.user_id = u.id) AS credit_purchases,
              s.plan_type, s.amount_cents, s.status AS subscription_status, s.cancelling, s.started_at, s.ended_at
       FROM users u
       LEFT JOIN LATERAL (
         SELECT * FROM subscription_records r WHERE r.user_id = u.id
         ORDER BY (r.status IN ('active', 'trialing')) DESC, r.started_at DESC LIMIT 1
       ) s ON TRUE
       WHERE u.id IN (
         SELECT user_id FROM ai_resume_clicks
         UNION SELECT user_id FROM ai_resume_usage
         UNION SELECT user_id FROM ai_resume_credit_purchases
         UNION SELECT user_id FROM subscription_records
       )
       AND u.id IN (SELECT id FROM users WHERE ${memberFilterSql})`,
      [excludedEmails]
    ),
  ]);

  return {
    totals: { ...totals.rows[0], active_subscriptions: active.rows[0]?.n ?? 0 },
    daily: daily.rows,
    perMember: perMember.rows,
  };
}
