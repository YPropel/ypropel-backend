// =====================================================================
// AI Resume Tailoring routes  (mounted at /ai-resume)
//
//   GET  /ai-resume/status            -> what the member can use right now
//   POST /ai-resume/click             -> count a click on the Tailor button (admin report)
//   POST /ai-resume/tailor            -> upload resume + jobId, get tailored
//                                        resume, gap analysis, interview guide
//   POST /ai-resume/download          -> confirmed resume as .docx or .pdf
//   POST /ai-resume/checkout          -> Stripe checkout ($8/mo or credit pack)
//   POST /ai-resume/confirm-checkout  -> apply a finished checkout right away
//
// Access rules (in this order):
//   1. Premium members (is_premium) or admins: up to AI_RESUME_MONTHLY_LIMIT per month
//   2. Every member gets 1 free try
//   3. Otherwise 1 credit per job (credit packs bought one-time)
//
// The uploaded resume is never stored: it is read in memory, sent to the AI,
// and discarded. Only a usage row (user, job, date) is saved for billing.
// =====================================================================
import express, { Request, Response, NextFunction, RequestHandler } from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import OpenAI from "openai";
import { query, pool } from "../../db";
import { getOrCreateStripeCustomer } from "../services/stripeAccount";
import { recordTailorClick } from "../services/memberActivity";
import {
  extractResumeText,
  buildJobText,
  tailorResume,
  normalizeResume,
  renderDocx,
  renderPdf,
  safeFileName,
  UserFacingError,
  MAX_RESUME_BYTES,
} from "../services/resumeTailor";

// ---------- Pricing / limits (change in Render env vars, no code change) ----------
const num = (v: string | undefined, d: number) => (v && !isNaN(Number(v)) ? Number(v) : d);
export const AI_RESUME_CONFIG = {
  monthlyLimit: num(process.env.AI_RESUME_MONTHLY_LIMIT, 30),
  premiumPriceCents: num(process.env.AI_PREMIUM_PRICE_CENTS, 800), // $8.00 / month
  packs: {
    credits_1: { credits: 1, priceCents: num(process.env.AI_CREDITS_1_PRICE_CENTS, 299) },
    credits_5: { credits: 5, priceCents: num(process.env.AI_CREDITS_5_PRICE_CENTS, 999) },
  } as Record<string, { credits: number; priceCents: number }>,
  miniCoursePriceCents: num(process.env.MINI_COURSE_PRICE_CENTS, 499), // $4.99 one course, lifetime
};

const FRONTEND_URL = (process.env.FRONTEND_BASE_URL || "https://www.ypropel.com").replace(/\/$/, "");

// ---------- DB setup (safe to run on every start) ----------
export async function ensureAiResumeTables() {
  await query(`
    CREATE TABLE IF NOT EXISTS ai_resume_entitlements (
      user_id INTEGER PRIMARY KEY,
      credits INTEGER NOT NULL DEFAULT 0,
      free_trial_used BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS ai_resume_usage (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      job_id INTEGER,
      source TEXT NOT NULL,            -- 'premium' | 'free_trial' | 'credit' | 'admin'
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_ai_resume_usage_user_date ON ai_resume_usage (user_id, created_at);
    CREATE TABLE IF NOT EXISTS mini_course_purchases (
      stripe_session_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      course_id INTEGER NOT NULL,
      amount_cents INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_mini_course_purchases_user ON mini_course_purchases (user_id, course_id);
    CREATE TABLE IF NOT EXISTS ai_resume_credit_purchases (
      stripe_session_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      credits INTEGER NOT NULL,
      amount_cents INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

// ---------- Credits granted from a paid Stripe Checkout (idempotent) ----------
// Called from the Stripe webhook AND from /confirm-checkout; whichever runs
// first grants the credits, the other is a no-op.
export async function grantCreditsFromSession(session: any): Promise<boolean> {
  if (session?.metadata?.paymentType !== "ai_resume_credits") return false;
  if (session.payment_status !== "paid") return false;
  const userId = Number(session.metadata.userId);
  const credits = Number(session.metadata.credits);
  if (!userId || !credits) return false;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ins = await client.query(
      `INSERT INTO ai_resume_credit_purchases (stripe_session_id, user_id, credits, amount_cents)
       VALUES ($1, $2, $3, $4) ON CONFLICT (stripe_session_id) DO NOTHING RETURNING stripe_session_id`,
      [session.id, userId, credits, session.amount_total ?? null]
    );
    if (ins.rowCount) {
      await client.query(
        `INSERT INTO ai_resume_entitlements (user_id, credits) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET credits = ai_resume_entitlements.credits + $2, updated_at = NOW()`,
        [userId, credits]
      );
    }
    await client.query("COMMIT");
    return true;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

// ---------- Single mini course purchases ($4.99, lifetime access) ----------
export async function grantMiniCourseFromSession(session: any): Promise<boolean> {
  if (session?.metadata?.paymentType !== "mini_course") return false;
  if (session.payment_status !== "paid") return false;
  const userId = Number(session.metadata.userId);
  const courseId = Number(session.metadata.courseId);
  if (!userId || !courseId) return false;
  await query(
    `INSERT INTO mini_course_purchases (stripe_session_id, user_id, course_id, amount_cents)
     VALUES ($1, $2, $3, $4) ON CONFLICT (stripe_session_id) DO NOTHING`,
    [session.id, userId, courseId, session.amount_total ?? null]
  );
  return true;
}

export async function getOwnedCourseIds(userId: number): Promise<number[]> {
  const r = await query("SELECT DISTINCT course_id FROM mini_course_purchases WHERE user_id = $1", [userId]);
  return r.rows.map((x: any) => Number(x.course_id));
}

// Premium members and admins can open every course; others only courses they bought
export async function canAccessMiniCourse(userId: number, isAdmin: boolean, courseId: number): Promise<boolean> {
  if (isAdmin) return true;
  const u = await query("SELECT is_premium FROM users WHERE id = $1", [userId]);
  if (u.rows[0]?.is_premium === true) return true;
  const r = await query(
    "SELECT 1 FROM mini_course_purchases WHERE user_id = $1 AND course_id = $2 LIMIT 1",
    [userId, courseId]
  );
  return r.rows.length > 0;
}

// ---------- Entitlement helpers ----------
async function getStatus(userId: number, isAdmin: boolean) {
  const u = await query("SELECT is_premium FROM users WHERE id = $1", [userId]);
  const isPremium = isAdmin || u.rows[0]?.is_premium === true || u.rows[0]?.is_premium === "t";
  const e = await query("SELECT credits, free_trial_used FROM ai_resume_entitlements WHERE user_id = $1", [userId]);
  const used = await query(
    `SELECT COUNT(*)::int AS n FROM ai_resume_usage
     WHERE user_id = $1 AND source IN ('premium','admin') AND created_at >= date_trunc('month', NOW())`,
    [userId]
  );
  const credits = e.rows[0]?.credits ?? 0;
  const freeTrialAvailable = !(e.rows[0]?.free_trial_used ?? false);
  const monthlyUsed = used.rows[0]?.n ?? 0;
  const premiumRemaining = isPremium ? Math.max(0, AI_RESUME_CONFIG.monthlyLimit - monthlyUsed) : 0;
  return {
    isPremium,
    monthlyUsed,
    monthlyLimit: AI_RESUME_CONFIG.monthlyLimit,
    credits,
    freeTrialAvailable,
    canTailor: premiumRemaining > 0 || freeTrialAvailable || credits > 0,
    pricing: {
      premiumMonthly: AI_RESUME_CONFIG.premiumPriceCents,
      packs: Object.entries(AI_RESUME_CONFIG.packs).map(([id, p]) => ({ id, ...p })),
      miniCourse: AI_RESUME_CONFIG.miniCoursePriceCents,
    },
  };
}

type Reservation = { usageId: number; source: string; userId: number };

// Reserve one use BEFORE calling the AI (row-locked so double clicks can't overspend).
async function reserveUse(userId: number, isAdmin: boolean, jobId: number): Promise<Reservation | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO ai_resume_entitlements (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );
    const ent = (
      await client.query(
        "SELECT credits, free_trial_used FROM ai_resume_entitlements WHERE user_id = $1 FOR UPDATE",
        [userId]
      )
    ).rows[0];
    const u = await client.query("SELECT is_premium FROM users WHERE id = $1", [userId]);
    const isPremium = u.rows[0]?.is_premium === true || u.rows[0]?.is_premium === "t";

    let source: string | null = null;
    if (isAdmin || isPremium) {
      const used = await client.query(
        `SELECT COUNT(*)::int AS n FROM ai_resume_usage
         WHERE user_id = $1 AND source IN ('premium','admin') AND created_at >= date_trunc('month', NOW())`,
        [userId]
      );
      if (isAdmin || used.rows[0].n < AI_RESUME_CONFIG.monthlyLimit) source = isAdmin ? "admin" : "premium";
    }
    if (!source && !ent.free_trial_used) {
      await client.query("UPDATE ai_resume_entitlements SET free_trial_used = TRUE, updated_at = NOW() WHERE user_id = $1", [userId]);
      source = "free_trial";
    }
    if (!source && ent.credits > 0) {
      await client.query("UPDATE ai_resume_entitlements SET credits = credits - 1, updated_at = NOW() WHERE user_id = $1", [userId]);
      source = "credit";
    }
    if (!source) {
      await client.query("ROLLBACK");
      return null;
    }
    const ins = await client.query(
      "INSERT INTO ai_resume_usage (user_id, job_id, source) VALUES ($1, $2, $3) RETURNING id",
      [userId, jobId, source]
    );
    await client.query("COMMIT");
    return { usageId: ins.rows[0].id, source, userId };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

// Give the use back if the AI step failed, so members never pay for an error.
async function refundUse(r: Reservation) {
  await query("DELETE FROM ai_resume_usage WHERE id = $1", [r.usageId]);
  if (r.source === "free_trial") {
    await query("UPDATE ai_resume_entitlements SET free_trial_used = FALSE WHERE user_id = $1", [r.userId]);
  } else if (r.source === "credit") {
    await query("UPDATE ai_resume_entitlements SET credits = credits + 1 WHERE user_id = $1", [r.userId]);
  }
}

// ---------- Router ----------
export function createAiResumeRouter(deps: {
  openai: OpenAI;
  stripe: any;
  authenticateToken: RequestHandler;
}) {
  const { openai, stripe, authenticateToken } = deps;
  const router = express.Router();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_RESUME_BYTES, files: 1 },
  });

  // Protect AI spend from scripts: 10 tailoring requests per member per hour
  const tailorLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) => `ai-resume-${req.user?.userId ?? "anon"}`,
    validate: { keyGeneratorIpFallback: false },
    message: { error: "You've tailored a lot of resumes in the last hour. Please try again a bit later." },
  });

  const wrap =
    (fn: (req: Request, res: Response) => Promise<any>) =>
    (req: Request, res: Response, next: NextFunction) =>
      fn(req, res).catch(next);

  // ---- status ----
  router.get(
    "/status",
    authenticateToken,
    wrap(async (req, res) => {
      res.json(await getStatus(req.user!.userId, !!req.user!.isAdmin));
    })
  );

  // ---- a member clicked "Tailor My Resume to This Job" ----
  router.post(
    "/click",
    authenticateToken,
    wrap(async (req, res) => {
      await recordTailorClick(req.user!.userId, req.body?.jobId);
      res.status(204).end();
    })
  );

  // ---- mini courses this member bought one by one ----
  router.get(
    "/my-courses",
    authenticateToken,
    wrap(async (req, res) => {
      res.json({ courseIds: await getOwnedCourseIds(req.user!.userId) });
    })
  );

  // ---- tailor ----
  router.post(
    "/tailor",
    authenticateToken,
    tailorLimiter,
    (req, res, next) =>
      upload.single("resume")(req, res, (err: any) => {
        if (err?.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({ error: "Your resume file is too large (max 5 MB)." });
        }
        if (err) return next(err);
        next();
      }),
    wrap(async (req, res) => {
      const userId = req.user!.userId;
      const jobId = Number(req.body?.jobId);
      const file = (req as any).file as Express.Multer.File | undefined;

      if (!jobId) return res.status(400).json({ error: "Missing job." });
      if (!file) return res.status(400).json({ error: "Please upload your resume." });

      const jobRes = await query(
        `SELECT id, title, company, description, requirements, job_type, location, city, state, country
         FROM jobs WHERE id = $1`,
        [jobId]
      );
      const job = jobRes.rows[0];
      if (!job) return res.status(404).json({ error: "Job not found." });

      // Read the file first so an unreadable file doesn't use up a credit
      let resumeText: string;
      try {
        resumeText = await extractResumeText(file);
      } catch (e: any) {
        if (e instanceof UserFacingError) return res.status(e.statusCode).json({ error: e.message });
        return res.status(400).json({ error: "We couldn't read this file. Please upload a PDF or Word (.docx) resume." });
      }

      const reservation = await reserveUse(userId, !!req.user!.isAdmin, jobId);
      if (!reservation) {
        return res.status(402).json({
          code: "AI_RESUME_PAYWALL",
          error: "Upgrade to keep tailoring your resume.",
          status: await getStatus(userId, !!req.user!.isAdmin),
        });
      }

      try {
        const result = await tailorResume(openai, resumeText, buildJobText(job));
        return res.json({
          job: { id: job.id, title: job.title, company: job.company },
          result,
          usedFrom: reservation.source,
          status: await getStatus(userId, !!req.user!.isAdmin),
        });
      } catch (e: any) {
        await refundUse(reservation).catch((err) => console.error("AI resume refund failed:", err));
        console.error("AI resume tailoring failed:", e?.message || e);
        const msg = e instanceof UserFacingError ? e.message : "Something went wrong while tailoring your resume. You were not charged. Please try again.";
        return res.status(502).json({ error: msg });
      }
    })
  );

  // ---- download (no charge: renders what the member confirmed) ----
  router.post(
    "/download",
    authenticateToken,
    wrap(async (req, res) => {
      const format = req.body?.format === "pdf" ? "pdf" : "docx";
      const resume = normalizeResume(req.body?.resume);
      if (!resume.name && !resume.sections.length) return res.status(400).json({ error: "Nothing to download." });
      const jobTitle = String(req.body?.jobTitle || "").slice(0, 100);

      const buf = format === "pdf" ? await renderPdf(resume) : await renderDocx(resume);
      res.setHeader(
        "Content-Type",
        format === "pdf"
          ? "application/pdf"
          : "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      );
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileName(resume.name, jobTitle, format)}"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(buf);
    })
  );

  // ---- checkout: $8/mo Premium or a credit pack ----
  router.post(
    "/checkout",
    authenticateToken,
    wrap(async (req, res) => {
      const userId = req.user!.userId;
      const kind = String(req.body?.kind || "");
      const jobId = Number(req.body?.jobId) || "";

      const userRes = await query("SELECT id, email, stripe_customer_id FROM users WHERE id = $1", [userId]);
      const user = userRes.rows[0];
      if (!user) return res.status(404).json({ error: "User not found" });

      // Always attach a Stripe customer so the webhook can find this member later
      const customerId = await getOrCreateStripeCustomer(stripe, user);

      // Optional same-site page to come back to (e.g. "/freelance"); never an outside URL
      const rawReturn = String(req.body?.returnPath || "");
      const returnPath = /^\/[a-zA-Z0-9\-_/?=&]*$/.test(rawReturn) && !rawReturn.startsWith("//") ? rawReturn : "";
      const successUrl =
        `${FRONTEND_URL}/ai-resume-success?session_id={CHECKOUT_SESSION_ID}` +
        (jobId ? `&job=${jobId}` : "") +
        (returnPath ? `&return=${encodeURIComponent(returnPath)}` : "");
      const cancelUrl = jobId
        ? `${FRONTEND_URL}/jobs/${jobId}`
        : `${FRONTEND_URL}${returnPath || "/jobs"}`;

      if (kind === "subscription") {
        const metadata = { subscriptionType: "student", userId: String(user.id), plan: "student_premium_8" };
        const session = await stripe.checkout.sessions.create({
          mode: "subscription",
          customer: customerId,
          line_items: [
            {
              price_data: {
                currency: "usd",
                product_data: {
                  name: "YPropel Student Premium",
                  description:
                    "AI resume tailoring, gap analysis & interview guides, freelance service listing, same-day job alerts, premium mini courses",
                },
                unit_amount: AI_RESUME_CONFIG.premiumPriceCents,
                recurring: { interval: "month" },
              },
              quantity: 1,
            },
          ],
          metadata,
          subscription_data: { metadata },
          success_url: successUrl,
          cancel_url: cancelUrl,
        });
        return res.json({ url: session.url });
      }

      if (kind === "mini_course") {
        const courseId = Number(req.body?.courseId);
        const c = courseId ? await query("SELECT id, title FROM mini_courses WHERE id = $1", [courseId]) : null;
        const course = c?.rows[0];
        if (!course) return res.status(404).json({ error: "Course not found." });
        if (await canAccessMiniCourse(userId, !!req.user!.isAdmin, courseId)) {
          return res.status(400).json({ error: "You already have access to this course." });
        }
        const back = `/mini-courses?course=${courseId}`;
        const session = await stripe.checkout.sessions.create({
          mode: "payment",
          customer: customerId,
          line_items: [
            {
              price_data: {
                currency: "usd",
                product_data: {
                  name: `YPropel Mini Course: ${String(course.title).slice(0, 200)}`,
                  description: "Lifetime access to this course",
                },
                unit_amount: AI_RESUME_CONFIG.miniCoursePriceCents,
              },
              quantity: 1,
            },
          ],
          metadata: { paymentType: "mini_course", userId: String(user.id), courseId: String(courseId) },
          success_url: `${FRONTEND_URL}/ai-resume-success?session_id={CHECKOUT_SESSION_ID}&return=${encodeURIComponent(back)}`,
          cancel_url: `${FRONTEND_URL}/mini-courses`,
        });
        return res.json({ url: session.url });
      }

      const pack = AI_RESUME_CONFIG.packs[kind];
      if (!pack) return res.status(400).json({ error: "Unknown plan." });

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        customer: customerId,
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: `YPropel AI Resume Tailoring – ${pack.credits} job${pack.credits > 1 ? "s" : ""}`,
                description: "Tailored resume + gap analysis + interview guide for each job",
              },
              unit_amount: pack.priceCents,
            },
            quantity: 1,
          },
        ],
        metadata: { paymentType: "ai_resume_credits", userId: String(user.id), credits: String(pack.credits) },
        success_url: successUrl,
        cancel_url: cancelUrl,
      });
      return res.json({ url: session.url });
    })
  );

  // ---- confirm a finished checkout (so access is instant, even before the webhook) ----
  router.post(
    "/confirm-checkout",
    authenticateToken,
    wrap(async (req, res) => {
      const userId = req.user!.userId;
      const sessionId = String(req.body?.sessionId || "");
      if (!sessionId.startsWith("cs_")) return res.status(400).json({ error: "Missing session." });

      const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["subscription"] });
      if (String(session.metadata?.userId) !== String(userId)) {
        return res.status(403).json({ error: "This payment belongs to a different account." });
      }

      if (session.metadata?.paymentType === "ai_resume_credits") {
        if (session.payment_status !== "paid") return res.json({ ok: false, pending: true });
        await grantCreditsFromSession(session);
      } else if (session.metadata?.paymentType === "mini_course") {
        if (session.payment_status !== "paid") return res.json({ ok: false, pending: true });
        await grantMiniCourseFromSession(session);
      } else if (session.mode === "subscription") {
        const sub = session.subscription;
        const active = sub && (sub.status === "active" || sub.status === "trialing");
        if (!active) return res.json({ ok: false, pending: true });
        await query(
          `UPDATE users SET is_premium = TRUE, subscription_id = $1, subscription_status = $2 WHERE id = $3`,
          [sub.id, sub.status, userId]
        );
      } else {
        return res.status(400).json({ error: "Unknown payment." });
      }
      return res.json({ ok: true, status: await getStatus(userId, !!req.user!.isAdmin) });
    })
  );

  // Errors from this router -> JSON
  router.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    console.error("AI resume route error:", err);
    const code = err?.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    res.status(code).json({ error: code === 500 ? "Something went wrong. Please try again." : err.message });
  });

  return router;
}
