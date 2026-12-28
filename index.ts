console.log("Starting backend server...");

import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { query } from "./db";
// ======= Admin: Import Indeed CSV -> jobs =======
import multer from "multer";
import crypto from "crypto";
import { parse } from "csv-parse/sync";
//import { parse as csvParse } from "csv-parse/sync";
import { parse as parseCsv } from "csv-parse/sync";



import path from "path";
import adminRoutes from "./adminbackend/BackendRoutes"; //--adminbackendroute
import { OAuth2Client } from "google-auth-library";
import { Pool } from "pg";
import rateLimit from "express-rate-limit";
import Stripe from "stripe";

//  Email Notifications

import { verifyUnsubscribeToken } from "./utils/unsubscribeTokens";
import { wrapWithUnsubscribe } from "./src/emailTemplates";
import { generateUnsubscribeToken } from "./utils/unsubscribeTokens";
import { getJobRecommendationsForUser } from "./src/services/jobRecommendations";
import { importCompanyJobs, companiesFor } from "./src/services/companyJobImport";
import { registerSlowWorkdayRoutes } from "./src/services/slowWorkdayImport";
import { registerCareerjetRoutes } from "./src/services/careerjet";
import {
  OLD_SUBSCRIPTION_MESSAGE,
  endOldAccountSubscription,
  findUserIdForSubscription,
  getOrCreateStripeCustomer,
  isMissingInStripe,
} from "./src/services/stripeAccount";
const FRONTEND_BASE_URL =
  process.env.FRONTEND_BASE_URL || "https://ypropel.com";



//--- Pathfinder
import OpenAI from "openai";
import {
  createAiResumeRouter,
  ensureAiResumeTables,
  grantCreditsFromSession,
  grantMiniCourseFromSession,
  canAccessMiniCourse,
} from "./src/routes/aiResumeTailor";
import { createShopBulkRouter, ensureShopTables } from "./src/routes/shopBulkImport";
import {
  backfillSubscriptions,
  ensureMemberActivityTables,
  getMemberActivityReport,
  recordSubscription,
} from "./src/services/memberActivity";



// Define the rate limiter middleware
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 2000, // allow 2000 requests per IP per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: "Too many requests from this IP, please try again later.",
});

//-----------------------

// index.ts or stripe setup file

// @ts-ignore - Allow Stripe to use a newer API version than TypeScript definitions
//const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  //apiVersion: "2022-11-15",
//});
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY, {
  apiVersion: '2025-07-30.basil'  // Use the exact API version you want
});


//-----------------

const pool = new Pool({
  connectionString: process.env.DATABASE_URL, // or your config
  // other config options if needed
});

//------ Pathfinder
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY!,
});
//--------------

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

//------------------------------------------------


// --- CORS setup with correct origins whitelist ---
const allowedOrigins = [
  "https://ypropel-frontend.onrender.com",
  "https://www.ypropel.com",
];

const corsOptions = {
  origin: function (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) {
    if (!origin || allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true,
};
const app = express();
app.set("trust proxy", 1);


app.use(cors(corsOptions));
//app.use(express.json());
// --- Bot & Crawler Blocking Middleware ---
const BLOCKED_SCRAPER_UAS = [
  "ahrefsbot",
  "semrushbot",
  "mj12bot",
  "dotbot",
  "bytespider",
  "gptbot",
  "claudebot",
  "perplexitybot",
  "ccbot",
  "petalbot",
  "python-requests",
  "aiohttp",
  "scrapy",
  "go-http-client",
  "node-fetch",
  "undici",
  "curl/",
  "wget/",
  "headlesschrome",
  "phantomjs",
  "puppeteer",
  "playwright",
  "selenium",
];

const STRICT_NO_BOT_PATHS = [
  /^\/auth\/signup$/i,
  /^\/auth\/signin$/i,
  /^\/auth\/forgot-password$/i,
  /^\/auth\/reset-password$/i,
  /^\/auth\/google-login$/i,
  /^\/jobs\/\d+\/apply$/i,
  /^\/jobs\/\d+\/interest$/i,
  /^\/companies\/post-job$/i,
  /^\/admin/i,
];

app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.method === "OPTIONS") {
    return next();
  }

  // Allow Render cron and Stripe webhook routes to use their own auth/signature checks
  if (req.path.startsWith("/cron/") || req.originalUrl === "/webhooks/stripe") {
    return next();
  }

  const ua = String(req.headers["user-agent"] || "").trim().toLowerCase();
  const isStrictPath = STRICT_NO_BOT_PATHS.some((rx) => rx.test(req.path));
  const isKnownBotUa =
    !ua ||
    ua.length < 10 ||
    BLOCKED_SCRAPER_UAS.some((sig) => ua.includes(sig));

  // Block known scraper/headless UAs on write/auth/admin/apply routes, or empty/tiny UAs on strict routes
  if (
    (isStrictPath && isKnownBotUa) ||
    (req.method !== "GET" && BLOCKED_SCRAPER_UAS.some((sig) => ua.includes(sig)))
  ) {
    res.status(403).json({ error: "Automated requests are not permitted." });
    return;
  }

  // Block headless browser hints on strict routes
  if (isStrictPath && String(req.headers["sec-ch-ua"] || "").includes("HeadlessChrome")) {
    res.status(403).json({ error: "Automated requests are not permitted." });
    return;
  }

  next();
});
app.use((req, res, next) => {
 const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
  console.log(`${req.method} ${fullUrl}`);
  if (req.originalUrl === "/webhooks/stripe") {
    next(); // Skip JSON parsing for Stripe webhook
  } else {
    express.json()(req, res, next); // Parse JSON for all other routes
  }
  
});

//=====================================================================
//------------------ Job Digest Email notifications cron ---------------
//------- send job digest email triggered automatically - Cron job on render
//---- It sends it in batches to members -------
async function sendJobDigestToAllUsers(jobLimitPerUser: number = 10) {
  // 🔢 How many users to email per cron run
  const USER_BATCH_LIMIT = 500; // or 100/200/etc.

  const usersRes = await query(
    `
      SELECT u.id, u.email, u.name, u.job_alert_last_sent_at
      FROM users u
      LEFT JOIN email_preferences p ON p.user_id = u.id
      WHERE u.email IS NOT NULL
        AND u.email <> ''
        -- ✅ respect unsubscribe: default TRUE, unless explicitly turned off
        AND COALESCE(p.marketing_emails_enabled, TRUE) = TRUE
        -- ⭐ Premium: same-day alerts (every daily run). Free members: weekly digest.
        AND (
          u.job_alert_last_sent_at IS NULL
          OR u.job_alert_last_sent_at < NOW() - (
            CASE WHEN COALESCE(u.is_premium, FALSE) OR COALESCE(u.is_admin, FALSE)
                 THEN INTERVAL '20 hours'
                 ELSE INTERVAL '7 days'
            END
          )
        )
        AND EXISTS (
          SELECT 1
          FROM job_interest_events jie
          WHERE jie.user_id = u.id
        )
      ORDER BY u.job_alert_last_sent_at NULLS FIRST, u.id
      LIMIT $1
    `,
    [USER_BATCH_LIMIT]
  );

  const users = usersRes.rows;
  if (!users.length) {
    console.log("Job digest: no eligible users today.");
    return {
      totalUsers: 0,
      emailsSent: 0,
      failed: 0,
      skippedNoRecommendations: 0,
    };
  }

  let emailsSent = 0;
  let failed = 0;
  let skippedNoRecommendations = 0;

  for (const user of users) {
    try {
      const recs = await getJobRecommendationsForUser(user.id, jobLimitPerUser);

      // ⛔ No recommendations: skip, but DON'T update last_sent_at
      if (!recs.length) {
        skippedNoRecommendations++;
        continue;
      }

      const unsubscribeToken = generateUnsubscribeToken(user.id);
      const unsubscribeUrl = `${FRONTEND_BASE_URL}/unsubscribe?token=${unsubscribeToken}`;

      const jobsHtml = recs
        .map((job: any) => {
          const jobUrl = `${FRONTEND_BASE_URL}/jobs/${job.id}`;
          return `
            <tr>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee;">
                <div style="font-size:16px;font-weight:600;color:#0f172a;">${job.title}</div>
                <div style="font-size:14px;color:#4b5563;">${job.company || ""}</div>
                <div style="font-size:13px;color:#6b7280;">${job.location || ""}</div>
                <div style="margin-top:8px;">
                  <a href="${jobUrl}"
                     style="display:inline-block;padding:8px 14px;background:#10b981;color:#fff;text-decoration:none;border-radius:6px;font-size:13px;">
                    View job
                  </a>
                </div>
              </td>
            </tr>
          `;
        })
        .join("");

      const html = `
        <div style="font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:600px;margin:0 auto;padding:24px;">
          <h1 style="font-size:20px;color:#0f172a;margin-bottom:12px;">
            New jobs based on what you viewed on YPropel
          </h1>
          <p style="font-size:14px;color:#4b5563;margin-bottom:16px;">
            Hi ${user.name || ""}, here are some new opportunities similar to jobs you've looked at recently.
          </p>

          <table style="width:100%;border-collapse:collapse;">
            ${jobsHtml}
          </table>

          <p style="font-size:12px;color:#9ca3af;margin-top:24px;">
            You are receiving this because you interacted with jobs on YPropel.
            To unsubscribe from these emails, click
            <a href="${unsubscribeUrl}" style="color:#2563eb;">here</a>.
          </p>
        </div>
      `;

      console.log("Job digest: sending email to", user.id, user.email);

      await sendEmail(
        user.email,
        "New jobs based on your interest on YPropel",
        html
      );

      // ✅ Mark that this user got a digest now (only after successful send)
      await query(
        `UPDATE users SET job_alert_last_sent_at = NOW() WHERE id = $1`,
        [user.id]
      );

      emailsSent++;
    } catch (e) {
      console.error("Failed to send digest to user:", user.id, e);
      failed++;
    }
  }

  return {
    totalUsers: users.length,
    emailsSent,
    failed,
    skippedNoRecommendations,
  };
}



//----
//--- Route  For Render / cron job: trigger job digests for all users
app.post(
  "/cron/email/job-digest",
  asyncHandler(async (req: any, res: any) => {
    const headerSecret = req.headers["x-cron-secret"];

    if (!process.env.CRON_SECRET) {
      console.error("CRON_SECRET is not set in environment");
      return res.status(500).json({ error: "CRON_SECRET not configured" });
    }

    if (headerSecret !== process.env.CRON_SECRET) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const { limit } = req.body || {};
    const summary = await sendJobDigestToAllUsers(limit || 10);

    return res.json({
      success: true,
      ...summary,
    });
  })
);
//------------------- End of cron trigger route for job digest--------------------------------------
//---------------------------------------------------------

app.use("/admin", adminRoutes); //--adminbackendroute

import { v2 as cloudinary } from "cloudinary";
import { CloudinaryStorage } from "multer-storage-cloudinary";

// Cloudinary configuration
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME!,
  api_key: process.env.CLOUDINARY_API_KEY!,
  api_secret: process.env.CLOUDINARY_API_SECRET!,
});

const storage = new CloudinaryStorage({
  cloudinary,
  params: async (req, file) => {
    const isVideo = file.mimetype.startsWith("video/");
    return {
      folder: "ypropel-news",
      resource_type: isVideo ? "video" : "image",
      allowed_formats: isVideo ? ["mp4", "mov", "avi", "webm", "mkv"] : ["jpg", "jpeg", "png"],
    };
  },
});
//----- cloud storage for companies logos
const companyLogoStorage = new CloudinaryStorage({
  cloudinary,
  params: async (req, file) => ({
    folder: "company-logos",
    resource_type: "image",
    allowed_formats: ["jpg", "jpeg", "png"],
  }),
});

const uploadCompanyLogo = multer({ storage: companyLogoStorage });
//------

const upload = multer({ storage });
const multerMemoryStorage = multer.memoryStorage();
const uploadMemory = multer({ storage: multerMemoryStorage });


// ==== This part deleted as part of our work to allow companies to create
//---- business accoutns as we realized it's already declared in cutom.d.ts file
/*declare global {   
  namespace Express {
    interface Request {
      user?: { userId: number; email?: string; isAdmin?: boolean };
    }
  }
}*/ 
//==================================================================

const port = 4000;
const JWT_SECRET = process.env.JWT_SECRET || "your_jwt_secret_key";

console.log(
  "JWT_SECRET used:",
  JWT_SECRET === "your_jwt_secret_key"
    ? "DEFAULT SECRET (please set env JWT_SECRET!)"
    : "SECRET SET FROM ENV"
);

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<any>
) {
  return function (req: Request, res: Response, next: NextFunction) {
    fn(req, res, next).catch(next);
  };
}

class AuthError extends Error {
  statusCode: number;
  constructor(message: string, statusCode: number = 401) {
    super(message);
    this.statusCode = statusCode;
  }
}


//------Middleware authenticate
function authenticateToken(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers["authorization"];
  const token = authHeader?.split(" ")[1];

  if (!token) {
    return next(new AuthError("No token provided", 401));
  }

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) {
      return next(new AuthError("Invalid or expired token", 403));
    }

    const payload = decoded as {
      userId: number;
      email?: string;
      is_admin?: boolean;
      account_type?: string;   // 👈 NEW
    };

    req.user = {
      userId: payload.userId,
      email: payload.email,
      isAdmin: payload.is_admin || false,
      accountType: payload.account_type || "member", // 👈 NEW
    };

    next();
  });
}

//----------------------------------
// Import sendEmail utility here
import { sendEmail } from "./utils/sendEmail";

app.use(limiter);

//-------------------------------
// Around line 308 in your file:
function optionalAuthenticateToken(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers["authorization"];
  const token = authHeader?.split(" ")[1];
  if (!token) return next();

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (!err && decoded) {
      const payload = decoded as {
        userId: number;
        email?: string;
        is_admin?: boolean;
        account_type?: string; // <-- Add this
      };
      req.user = {
        userId: payload.userId,
        email: payload.email,
        isAdmin: payload.is_admin || false,
        accountType: payload.account_type || "member", // <-- Add this
      };
    }
    next();
  });
}

app.use(optionalAuthenticateToken);  // <-- here, early middleware


app.use(async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (req.method !== "GET") {
      return next();
    }

    const userId = req.user?.userId || null;
    const visitDate = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const pageUrl = req.originalUrl || req.url;

    // Skip logging for admin users
    if (req.user?.isAdmin) {
      return next();
    }

    // Get visitor IP (handle proxy headers and fallback)
    const ipAddress =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() ||
      req.socket.remoteAddress ||
      null;

    // Check if visit already logged for this user or IP, page, and date
    // For logged-in users: check by user_id
    // For guests: check by ip_address
    const existsResult = userId
      ? await query(
          `SELECT 1 FROM visitors WHERE user_id = $1 AND visit_date = $2 AND page_url = $3 LIMIT 1`,
          [userId, visitDate, pageUrl]
        )
      : ipAddress
      ? await query(
          `SELECT 1 FROM visitors WHERE ip_address = $1 AND visit_date = $2 AND page_url = $3 LIMIT 1`,
          [ipAddress, visitDate, pageUrl]
        )
      : null;

   /* if (!existsResult || existsResult.rowCount === 0) {
      await query(
        `INSERT INTO visitors (user_id, visit_date, page_url, ip_address) VALUES ($1, $2, $3, $4)`,
        [userId, visitDate, pageUrl, ipAddress]
      );
    }*/

    next();
  } catch (error) {
    console.error("Error logging visitor:", error);
    next();
  }
});



//================= Email Notifications and broadcast ===============/

app.get(
  "/unsubscribe",
  asyncHandler(async (req: Request, res: Response) => {
    const token = req.query.token as string | undefined;
    if (!token) return res.status(400).send("Missing unsubscribe token.");

    try {
      const { userId } = verifyUnsubscribeToken(token);

      await query(
        `INSERT INTO email_preferences (user_id, marketing_emails_enabled)
         VALUES ($1, FALSE)
         ON CONFLICT (user_id)
         DO UPDATE SET marketing_emails_enabled = FALSE, updated_at = NOW()`,
        [userId]
      );

      res.send(`
        <html>
          <body style="font-family: system-ui, sans-serif; text-align:center; padding:40px;">
            <h2>You have been unsubscribed</h2>
            <p>You will no longer receive marketing emails from YPropel.</p>
          </body>
        </html>
      `);
    } catch (err) {
      console.error("Unsubscribe error:", err);
      res.status(400).send("Invalid or expired unsubscribe link.");
    }
  })
);


// ------- ADMIN EMAIL BROADCAST --------------------
type PipelineEmailMember = {
  id: number;
  email: string;
  name: string | null;
  unsubscribed: boolean;
};

const splitTargetRoles = (value: unknown): string[] => {
  let items: unknown[] = [];
  if (Array.isArray(value)) {
    items = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    try {
      const parsed = trimmed.startsWith("[") ? JSON.parse(trimmed) : null;
      items = Array.isArray(parsed) ? parsed : trimmed.split(/[,|;/]+/);
    } catch {
      items = trimmed.split(/[,|;/]+/);
    }
  }
  return items.map((r) => String(r || "").trim().toLowerCase()).filter(Boolean);
};

// Members who joined one pipeline, matched the same way as the /pipeline page.
// Returns null when the pipeline does not exist.
async function getPipelineEmailMembers(
  slug: string
): Promise<PipelineEmailMember[] | null> {
  const pillarRes = await query(
    `SELECT slug, label, short_label, keywords
     FROM pipeline_pillars
     WHERE slug = $1 AND is_active = TRUE`,
    [slug]
  );
  const pillar = pillarRes.rows[0];
  if (!pillar) return null;

  const matchValues = new Set(
    [pillar.label, pillar.short_label, pillar.slug, ...(pillar.keywords || [])]
      .filter(Boolean)
      .map((v) => String(v).trim().toLowerCase())
  );

  const usersRes = await query(
    `SELECT u.id, u.email, u.name, u.target_roles, u.target_role_other,
            (COALESCE(p.marketing_emails_enabled, TRUE) = FALSE) AS unsubscribed
     FROM users u
     LEFT JOIN email_preferences p ON p.user_id = u.id
     WHERE u.pipeline_opt_in IS TRUE
       AND u.email IS NOT NULL
       AND u.email <> ''
     ORDER BY u.id`
  );

  return usersRes.rows
    .filter((u: any) => {
      const roles = splitTargetRoles(u.target_roles);
      const other = String(u.target_role_other || "").trim().toLowerCase();
      if (other) roles.push(other);
      return roles.some((r) => matchValues.has(r));
    })
    .map((u: any) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      unsubscribed: u.unsubscribed,
    }));
}

// How many people a pipeline email would reach
app.get(
  "/admin/email/pipeline-audience",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }
    const members = await getPipelineEmailMembers(String(req.query.slug || ""));
    if (!members) return res.status(404).json({ error: "Pipeline not found" });

    const unsubscribed = members.filter((m) => m.unsubscribed).length;
    return res.json({
      total: members.length,
      unsubscribed,
      willReceive: members.length - unsubscribed,
    });
  })
);

// Pipeline sends and tests have their own paths, so they can never fall back
// to emailing every member.
app.post(
  [
    "/admin/email/broadcast",
    "/admin/email/pipeline-broadcast",
    "/admin/email/broadcast-test",
  ],
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const {
      subject,
      htmlBody,
      recipientEmails,
      jobId,
      pipelineSlug,
    } = req.body;
    const isPipelineSend = /\/pipeline-broadcast\/?$/i.test(req.path);
    const isTest = /\/broadcast-test\/?$/i.test(req.path);
    const skipAlreadySent = !isTest && (req.body.skipAlreadySent ?? true);

    if (!subject || !htmlBody) {
      return res.status(400).json({ error: "subject and htmlBody required" });
    }

    const cleanJobId = jobId ? String(jobId).trim() : "";
    const finalSubject =
      cleanJobId && !subject.includes(`#${cleanJobId}`)
        ? `${subject.trim()} [Job #${cleanJobId}]`
        : subject.trim();

    // Pipeline sends skip only people who already got this same subject
    const templateName = isPipelineSend
      ? null
      : cleanJobId
      ? `admin_targeted_job_${cleanJobId}`
      : Array.isArray(recipientEmails) && recipientEmails.length > 0
      ? "admin_targeted"
      : "admin_broadcast";

    const cleanedEmails: string[] = Array.isArray(recipientEmails)
      ? recipientEmails
          .map((e) => String(e).trim().toLowerCase())
          .filter(Boolean)
      : [];

    let usersResult;

    if (isTest) {
      usersResult = await query(
        `SELECT u.id, u.email, u.name FROM users u WHERE u.id = $1`,
        [req.user.userId]
      );
    } else if (isPipelineSend) {
      const members = await getPipelineEmailMembers(String(pipelineSlug || ""));
      if (!members) {
        return res.status(400).json({ error: "Choose a valid pipeline." });
      }
      usersResult = { rows: members.filter((m) => !m.unsubscribed) };
    } else if (cleanedEmails.length > 0) {
      usersResult = await query(
        `SELECT u.id, u.email, u.name
         FROM users u
         WHERE LOWER(u.email) = ANY($1::text[])`,
        [cleanedEmails]
      );
    } else {
      usersResult = await query(
        `SELECT u.id, u.email, u.name
         FROM users u
         LEFT JOIN email_preferences p ON p.user_id = u.id
         WHERE COALESCE(p.marketing_emails_enabled, TRUE) = TRUE
           AND u.email IS NOT NULL`
      );
    }

    const users = usersResult.rows;

    const formatBodyHtml = (raw: string, firstName: string) => {
      let personalized = raw
        .replace(/\{\{\s*name\s*\}\}|\{\s*name\s*\}/gi, firstName)
        .trim();

      const hasBlockHtml = /<(p|div|br|ul|ol|table|h[1-6])\b/i.test(personalized);

      if (!hasBlockHtml) {
        personalized = personalized
          .split(/\n\s*\n/)
          .map(
            (para) =>
              `<p style="margin: 0 0 14px 0; line-height: 1.5;">${para
                .trim()
                .replace(/\n/g, "<br />")}</p>`
          )
          .join("");
      }

      const plainStart = personalized.replace(/<[^>]+>/g, "").trim();
      if (!/^(hi|hello|dear)\b/i.test(plainStart)) {
        personalized = `<p style="margin: 0 0 14px 0; line-height: 1.5;">Hi ${firstName},</p>${personalized}`;
      }

      return personalized;
    };

    let sent = 0;
    let failed = 0;
    let skipped = 0;

    for (const user of users) {
      try {
        if (skipAlreadySent) {
          const { rows: existing } = await query(
            `SELECT 1 FROM email_log
             WHERE user_id = $1
               AND (
                 template_name = $2
                 OR LOWER(subject) = LOWER($3)
               )
             LIMIT 1`,
            [user.id, templateName, finalSubject]
          );

          if (existing.length > 0) {
            skipped++;
            continue;
          }
        }

        const firstName =
          (user.name || "").trim().split(/\s+/)[0] || "there";

        const personalizedHtml = formatBodyHtml(htmlBody, firstName);
        const finalHtml = wrapWithUnsubscribe(user.id, personalizedHtml);

        await sendEmail(user.email, finalSubject, finalHtml);

        if (!isTest) {
          await query(
            `INSERT INTO email_log (user_id, email, subject, template_name)
             VALUES ($1, $2, $3, $4)`,
            [
              user.id,
              user.email,
              finalSubject,
              templateName ?? "admin_pipeline",
            ]
          );
        }

        sent++;
      } catch (error) {
        console.error(`[EMAIL-BROADCAST] Failed for ${user.email}`, error);
        failed++;
      }
    }

    res.json({
      success: true,
      sent,
      failed,
      skipped,
      total: users.length,
    });
  })
);
//------- Users Emails notificaitons and email handling based on user preference
// Track job interest when a logged-in user views/clicks a job
app.post(
  "/jobs/:id/interest",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.userId;
    const jobId = parseInt(req.params.id, 10);

    if (isNaN(jobId)) {
      return res.status(400).json({ error: "Invalid job id" });
    }

    // Get job_type and category from jobs table
    const jobRes = await query(
      "SELECT job_type, category FROM jobs WHERE id = $1",
      [jobId]
    );

    if (jobRes.rows.length === 0) {
      return res.status(404).json({ error: "Job not found" });
    }

    const { job_type, category } = jobRes.rows[0];

    // Insert interest (ignore if already exists)
    await query(
      `INSERT INTO job_interest_events (user_id, job_id, job_type, category)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, job_id) DO NOTHING`,
      [userId, jobId, job_type, category]
    );

    res.json({ success: true });
  })
);
//--------------------------------------

// --- Admin: Test Only Route to send test job digest for ONE user Rania email ---
app.post(
  "/admin/email/job-digest/test",
  authenticateToken,
  asyncHandler(async (req: any, res: any) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const { userId, limit } = req.body || {};
    const uid = Number(userId);
    if (!uid || !Number.isFinite(uid)) {
      return res.status(400).json({ error: "userId is required and must be a number" });
    }

    // 1) Fetch user
    const userRes = await query(
      "SELECT id, name, email, email_unsubscribed FROM users WHERE id = $1 LIMIT 1",
      [uid]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    const user = userRes.rows[0];
    if (user.email_unsubscribed) {
      return res.json({
        success: true,
        message: "User is unsubscribed. No email sent.",
      });
    }

    // 2) Get recommendations
    const recs = await getJobRecommendationsForUser(uid, limit || 10);

    if (recs.length === 0) {
      return res.json({
        success: true,
        message: "No recommendations for this user (no interest history or no matching jobs).",
      });
    }

    // 3) Build email HTML
    const unsubscribeToken = generateUnsubscribeToken(user.id);
    const unsubscribeUrl = `${FRONTEND_BASE_URL}/unsubscribe?token=${unsubscribeToken}`;

    const jobsHtml = recs
      .map((job: any) => {
        const jobUrl = `${FRONTEND_BASE_URL}/jobs/${job.id}`;
        return `
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #eee;">
              <div style="font-size:16px;font-weight:600;color:#0f172a;">${job.title}</div>
              <div style="font-size:14px;color:#4b5563;">${job.company || ""}</div>
              <div style="font-size:13px;color:#6b7280;">${job.location || ""}</div>
              <div style="margin-top:8px;">
                <a href="${jobUrl}"
                   style="display:inline-block;padding:8px 14px;background:#10b981;color:#fff;text-decoration:none;border-radius:6px;font-size:13px;">
                  View job
                </a>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    const html = `
      <div style="font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:600px;margin:0 auto;padding:24px;">
        <h1 style="font-size:20px;color:#0f172a;margin-bottom:12px;">
          New jobs based on what you viewed on YPropel
        </h1>
        <p style="font-size:14px;color:#4b5563;margin-bottom:16px;">
          Hi ${user.name || ""}, here are some new opportunities similar to jobs you've looked at recently.
        </p>

        <table style="width:100%;border-collapse:collapse;">
          ${jobsHtml}
        </table>

        <p style="font-size:12px;color:#9ca3af;margin-top:24px;">
          You’re receiving this because you have a YPropel account and interacted with job listings.
          If you’d like to stop receiving these emails, you can
          <a href="${unsubscribeUrl}" style="color:#2563eb;">unsubscribe here</a>.
        </p>
      </div>
    `;

    const subject = "New jobs for you on YPropel";

    await sendEmail(user.email, subject, html);

    res.json({
      success: true,
      message: `Sent job digest to ${user.email}`,
      sentTo: user.email,
      recommendationsCount: recs.length,
    });
  })
);
//---------------------
// ============================
// Send Job Digest to *ALL* Users based on their their jobs views
// ===========Send Digest triggered by Admin only =================
app.post(
  "/email/job-digest/send-all",
  asyncHandler(async (req: any, res: any) => {

    // Admin-only security check
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    // 1) Get all users who are NOT unsubscribed
    const usersRes = await query(
      `
      SELECT id, email, name 
      FROM users
      WHERE email_unsubscribed = FALSE
      `
    );

    const users = usersRes.rows;

    if (users.length === 0) {
      return res.json({ success: true, message: "No eligible users" });
    }

    let sentCount = 0;
    let failCount = 0;

    for (const user of users) {
      try {
        const recs = await getJobRecommendationsForUser(user.id, 10);

        if (recs.length === 0) {
          continue; // no recommendations, skip but not an error
        }

        // Build email HTML
        const FRONTEND_BASE_URL =
          process.env.FRONTEND_BASE_URL || "https://ypropel.com";

        const unsubscribeToken = generateUnsubscribeToken(user.id);
        const unsubscribeUrl = `${FRONTEND_BASE_URL}/unsubscribe?token=${unsubscribeToken}`;

        const jobsHtml = recs
          .map((job: any) => {
            const jobUrl = `${FRONTEND_BASE_URL}/jobs/${job.id}`;
            return `
              <tr>
                <td style="padding: 12px 0; border-bottom: 1px solid #eee;">
                  <div style="font-size:16px;font-weight:600;color:#0f172a;">${job.title}</div>
                  <div style="font-size:14px;color:#4b5563;">${job.company || ""}</div>
                  <div style="font-size:13px;color:#6b7280;">${job.location || ""}</div>
                  <div style="margin-top:8px;">
                    <a href="${jobUrl}"
                       style="display:inline-block;padding:8px 14px;background:#10b981;color:#fff;text-decoration:none;border-radius:6px;font-size:13px;">
                      View job
                    </a>
                  </div>
                </td>
              </tr>
            `;
          })
          .join("");

        const html = `
          <div style="font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:600px;margin:0 auto;padding:24px;">
            <h1 style="font-size:20px;color:#0f172a;margin-bottom:12px;">
              New jobs based on what you viewed on YPropel
            </h1>
            <p style="font-size:14px;color:#4b5563;margin-bottom:16px;">
              Hi ${user.name || ""}, here are some new opportunities similar to jobs you've looked at recently.
            </p>

            <table style="width:100%;border-collapse:collapse;">
              ${jobsHtml}
            </table>

            <p style="font-size:12px;color:#9ca3af;margin-top:24px;">
              You are receiving this because you interacted with jobs on YPropel.
              To unsubscribe, click
              <a href="${unsubscribeUrl}" style="color:#2563eb;">here</a>.
            </p>
          </div>
        `;

        await sendEmail(
          user.email,
          "New jobs based on your interest on YPropel",
          html
        );

        sentCount++;
      } catch (e) {
        console.error("Failed to send digest to user:", user.id, e);
        failCount++;
      }
    }

    res.json({
      success: true,
      totalUsers: users.length,
      emailsSent: sentCount,
      failed: failCount,
    });
  })
);

//------------------------------------------------------

//===================== End of emails notification and broadcast =============


// Begin your full original route handlers here exactly as you sent them:
// ------ Google OAuth login
app.post(
  "/auth/google-login",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const { tokenId } = req.body;
      if (!tokenId) {
        return res.status(400).json({ error: "tokenId is required" });
      }

      const ticket = await googleClient.verifyIdToken({
        idToken: tokenId,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      const payload = ticket.getPayload();
      if (!payload || !payload.email) {
        return res.status(401).json({ error: "Invalid Google token" });
      }

      const email = payload.email.trim().toLowerCase();
      const name = (payload.name || email.split("@")[0]).trim();
      const picture = payload.picture;

      // Check if user already exists (case-insensitive)
      const existingUserRes = await query(
        "SELECT * FROM users WHERE LOWER(email) = $1",
        [email]
      );
      let user;
      if (existingUserRes.rows.length === 0) {
        // Block suspicious emails or random-character names on new account creation
        if (isSuspiciousEmail(email)) {
          return res.status(400).json({ error: "Please enter a valid email address." });
        }
        const nameParts = name.split(/\s+/).filter(Boolean);
        if (nameParts.some((part) => looksLikeRandomMash(part))) {
          return res.status(400).json({ error: "Please use a valid name to register." });
        }

        // Create a dummy password hash for Google OAuth users
        const dummyPassword = "google_oauth_dummy_password_" + Date.now();
        const dummyPasswordHash = await bcrypt.hash(dummyPassword, 10);

        const insertRes = await query(
          `INSERT INTO users (name, email, photo_url, password_hash, account_type, is_email_verified, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, TRUE, NOW(), NOW())
           RETURNING *`,
          [name, email, picture || null, dummyPasswordHash, "member"]
        );
        user = insertRes.rows[0];
      } else {
        user = existingUserRes.rows[0];
        if (user.is_email_verified === false) {
          const verifiedRes = await query(
            `UPDATE users SET is_email_verified = TRUE, updated_at = NOW() WHERE id = $1 RETURNING *`,
            [user.id]
          );
          user = verifiedRes.rows[0];
        }
      }

      const accountType = user.account_type || "member";

      const token = jwt.sign(
        {
          userId: user.id,
          email: user.email,
          is_admin: user.is_admin,
          account_type: accountType,
        },
        JWT_SECRET,
        { expiresIn: "7d" }
      );

      res.json({ user, token, isNewUser: existingUserRes.rows.length === 0 });
    } catch (error) {
      console.error("Error in /auth/google-login:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  })
);

// --- Forgot password
app.post(
  "/auth/forgot-password",
  asyncHandler(async (req: Request, res: Response) => {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    const result = await query("SELECT * FROM users WHERE email = $1", [email]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "No account found with this email" });
    }

    const user = result.rows[0];
    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        is_admin: user.is_admin,
      },
      JWT_SECRET,
      { expiresIn: "1h" }
    );

    const resetLink = `${FRONTEND_BASE_URL}/reset-password?token=${token}`;

    await sendEmail(
      email,
      "Reset your YPropel password",
      `<p>You requested a password reset.</p><p><a href="${resetLink}">Click here to reset your password</a></p>`
    );

    res.json({ message: "Password reset email sent" });
  })
);

// --- Reset password
app.post(
  "/auth/reset-password",
  asyncHandler(async (req: Request, res: Response) => {
    const { token, newPassword } = req.body;

    if (!token || !newPassword) {
      return res.status(400).json({ error: "Token and new password are required" });
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET) as { userId: number };
      const hashedPassword = await bcrypt.hash(newPassword, 10);

      await query("UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2", [
        hashedPassword,
        decoded.userId,
      ]);

      res.json({ message: "Password has been reset successfully." });
    } catch (err) {
      console.error("Invalid or expired reset token", err);
      res.status(400).json({ error: "Invalid or expired reset token." });
    }
  })
);

// --- Signup for users and companies (business) - Users Profile
// --- Signup

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
const defaultProfilePhotos = [
  "https://res.cloudinary.com/denggbgma/image/upload/v<version>/ypropel-users/default-profile1.png",
];

const signupBurstLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15, // allows a dorm/classroom of real students on shared Wi-Fi, stops rapid bot loops
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many sign-up attempts from this IP. Please try again in 15 minutes." },
});

const signupDailyLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, // 24 hours
  max: 40, // caps total daily signups per IP so bot farms can't run all day
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Daily sign-up limit reached for this network. Please try again tomorrow." },
});

const BLOCKED_SIGNUP_EMAIL_DOMAINS = new Set([
  "text.email",
  "yandex.ru",
  "mail.ru",
  "tempmail.com",
  "temp-mail.org",
  "guerrillamail.com",
  "10minutemail.com",
  "mailinator.com",
  "throwaway.email",
  "yopmail.com",
  "sharklasers.com",
  "dispostable.com",
  "trashmail.com",
  "getnada.com",
  "maildrop.cc",
  "fakeinbox.com",
  "1secmail.com",
  "1secmail.org",
  "1secmail.net",
  "emailondeck.com",
  "mohmal.com",
]);

function looksLikeRandomMash(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;

  // Reject digits inside human names (e.g., "9j78usW47U", "3vD6SiJ2b3")
  if (/\d/.test(trimmed)) return true;

  // Reject random mixed-case mid-word capitals like "rLqueUbIjX" or "C2a8ODI1wS"
  const withoutFirst = trimmed.slice(1);
  const midCaps = (withoutFirst.match(/[A-Z]/g) || []).length;
  if (trimmed.length >= 6 && midCaps >= 2) return true;

  const cleaned = trimmed.replace(/[^a-zA-Z]/g, "");
  if (cleaned.length < 4) return false;

  const lower = cleaned.toLowerCase();

  // 1) Consonant cluster of 4+ letters (treating 'y' as consonant)
  if (/[bcdfghjklmnpqrstvwxyz]{4,}/.test(lower)) return true;

  // 2) No standard vowel (a, e, i, o, u) in words of 5+ letters
  if (cleaned.length >= 5 && !/[aeiou]/.test(lower)) return true;

  // 3) Rare/unnatural bigrams & repeated rare letters
  if (/(zv|vz|qx|xq|jq|qj|zx|xz|kv$|jw$|kmw|yjw|vv|zz|kk|yy|iiy|x[bcdfghjklmnpqrstvwxyz]|q[^u])/.test(lower)) {
    return true;
  }

  return false;
}

function isSuspiciousEmail(email: string): boolean {
  const [localPart = "", domain = ""] = email.trim().toLowerCase().split("@");
  if (!localPart || !domain) return true;

  if (BLOCKED_SIGNUP_EMAIL_DOMAINS.has(domain)) return true;

  // Gmail dot-trick spam (e.g., "tr.ev.o.r..cha.dwi.c.k95@gmail.com")
  if (domain === "gmail.com" || domain === "googlemail.com") {
    const dotCount = (localPart.match(/\./g) || []).length;
    if (dotCount >= 3 || localPart.includes("..")) return true;
  }

  return false;
}

function isBotSignupAttempt(req: Request, name: string, email: string): string | null {
  const { website, honeypot, company_website, formLoadedAt, elapsedMs } = req.body || {};

  // 1) Honeypot fields
  if (
    (typeof website === "string" && website.trim() !== "") ||
    (typeof honeypot === "string" && honeypot.trim() !== "") ||
    (typeof company_website === "string" && company_website.trim() !== "")
  ) {
    return "Bot detected (honeypot triggered)";
  }

  // 2) Require valid submission timing (catches raw API script POSTs that omit timing)
  let measuredElapsedMs: number | null = null;
  if (typeof elapsedMs === "number" && Number.isFinite(elapsedMs)) {
    measuredElapsedMs = elapsedMs;
  } else if (typeof formLoadedAt === "number" && Number.isFinite(formLoadedAt)) {
    measuredElapsedMs = Date.now() - formLoadedAt;
  }

  if (measuredElapsedMs === null || measuredElapsedMs < 2000) {
    return "Please take a moment before submitting your registration.";
  }

  // 3) Suspicious / blocked email check
  if (isSuspiciousEmail(email)) {
    return "Please enter a valid email address.";
  }

  // 4) Gibberish / single-string bot name check
  const trimmedName = name.trim();
  const nameParts = trimmedName.split(/\s+/).filter(Boolean);

  if (nameParts.length === 1 && trimmedName.length >= 13) {
    return "Please enter your full name.";
  }

  if (nameParts.some((part) => looksLikeRandomMash(part))) {
    return "Please enter your real name rather than random characters.";
  }

  return null;
}
//--------------------------------------------------------
/*async function signupHandler(req: Request, res: Response) {
  const {
    name,
    email,
    password,
    title,
    university,
    graduation_year,
    major,
    experience_level,
    skills,
    company,
    courses_completed,
    country,
    birthdate,
    volunteering_work,
    projects_completed,
    photo_url,
    accountType = "member", // "member" | "employer"
  } = req.body;

  if (!name || !email || !password || typeof email !== "string" || typeof name !== "string") {
    return res.status(400).json({ error: "Name, email, and password are required" });
  }

  const normalizedEmail = email.trim().toLowerCase();

  const botReason = isBotSignupAttempt(req, name, normalizedEmail);
  if (botReason) {
    return res.status(400).json({ error: botReason });
  }

  if (String(password).length < 7) {
    return res.status(400).json({ error: "Password must be at least 7 characters" });
  }

  if (!["member", "employer"].includes(accountType)) {
    return res.status(400).json({ error: "Invalid accountType" });
  }

  const photoUrlToUse =
    photo_url && photo_url.trim() !== ""
      ? photo_url.trim()
      : accountType === "member"
      ? defaultProfilePhotos[Math.floor(Math.random() * defaultProfilePhotos.length)]
      : null;

  const parsedGraduationYear =
    graduation_year !== undefined && graduation_year !== null && graduation_year !== ""
      ? Number(graduation_year)
      : null;

  try {
    const existingUser = await query("SELECT id FROM users WHERE LOWER(email) = $1", [
      normalizedEmail,
    ]);
    if (existingUser.rows.length > 0) {
      return res.status(400).json({ error: "Email already registered" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const isEmailVerified = false;

    const result = await query(
      `INSERT INTO users 
        (name, email, password_hash, title, university, graduation_year, major, experience_level, skills, company,
         courses_completed, country, birthdate, volunteering_work, projects_completed, photo_url,
         account_type, is_email_verified, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18, NOW(), NOW())
       RETURNING id, name, email, title, university, graduation_year, major, experience_level, skills, company,
                 courses_completed, country, birthdate, volunteering_work, projects_completed,
                 photo_url, account_type, is_email_verified, is_admin`,
      [
        name.trim(),
        normalizedEmail,
        hashedPassword,
        title || null,
        university || null,
        parsedGraduationYear,
        major || null,
        experience_level || null,
        skills || null,
        company || null,
        courses_completed || null,
        country || null,
        birthdate || null,
        volunteering_work || null,
        projects_completed || null,
        photoUrlToUse,
        accountType,
        isEmailVerified,
      ]
    );

    const user = result.rows[0];

    const verifyToken = jwt.sign(
      { userId: user.id, email: user.email, purpose: "verify_email" },
      JWT_SECRET,
      { expiresIn: "24h" }
    );

    const defaultRedirect = accountType === "employer" ? "/CreateCompany" : "/";
    const redirectPath = resolveSafeRedirect(req.body.redirectTo, defaultRedirect);
    const verifyUrl = `${FRONTEND_BASE_URL}/verify-email?token=${encodeURIComponent(
      verifyToken
    )}&redirect=${encodeURIComponent(redirectPath)}`;

    const safeName = escapeHtml(user.name);
    let emailSent = true;

    try {
      if (accountType === "employer") {
        await sendEmail(
          user.email,
          "Confirm your YPropel Employer Account",
          `
          <div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px;">
            <h2 style="color:#1e3a8a;">Welcome to YPropel for Employers</h2>
            <p>Hi ${safeName},</p>
            <p>Please confirm your work email address to activate your employer account and complete your company profile:</p>
            <p style="margin:24px 0;">
              <a href="${verifyUrl}" style="display:inline-block;padding:12px 20px;background:#059669;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">
                Confirm Email &amp; Create Company Profile
              </a>
            </p>
            <p style="font-size:12px;color:#6b7280;">This link expires in 24 hours.</p>
          </div>
          `
        );
      } else {
        await sendEmail(
          user.email,
          "Confirm your YPropel Account",
          `
          <div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px;">
            <h2 style="color:#1e3a8a;">Welcome to YPropel</h2>
            <p>Hi ${safeName},</p>
            <p>Please confirm your email address to activate your YPropel member account:</p>
            <p style="margin:24px 0;">
              <a href="${verifyUrl}" style="display:inline-block;padding:12px 20px;background:#059669;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">
                Confirm Email &amp; Complete Registration
              </a>
            </p>
            <p style="font-size:12px;color:#6b7280;">This link expires in 24 hours.</p>
          </div>
          `
        );
      }
    } catch (emailErr) {
      emailSent = false;
      console.error("Failed to send verification email:", emailErr);
    }

    return res.status(201).json({
      requiresEmailVerification: true,
      emailSent,
      email: user.email,
      message: emailSent
        ? "Verification email sent. Please check your inbox to activate your account."
        : "Account created, but sending the verification email failed. Please click Resend Confirmation Email.",
    });
  } catch (error) {
    console.error("Error signing up user:", error);
    res.status(500).json({ error: (error as Error).message || "Unknown error" });
  }
} */
//--------
async function signinHandler(req: Request, res: Response) {
  const { email, password } = req.body;
  if (!email || !password || typeof email !== "string") {
    return res.status(400).json({ error: "Email and password are required" });
  }

  try {
    const normalizedEmail = email.trim().toLowerCase();
    const result = await query("SELECT * FROM users WHERE LOWER(email) = $1", [
      normalizedEmail,
    ]);
    if (result.rows.length === 0) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const user = result.rows[0];

    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    if (user.is_email_verified === false) {
      return res.status(403).json({
        error: "Please verify your email address before signing in.",
        requiresEmailVerification: true,
        email: user.email,
      });
    }

    const accountType = user.account_type || "member";

    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        is_admin: user.is_admin,
        account_type: accountType,
      },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    const { password_hash, ...userData } = user;
    res.json({ user: { ...userData, account_type: accountType }, token });
  } catch (error) {
    console.error("Error signing in user:", error);
    res.status(500).json({ error: (error as Error).message || "Unknown error" });
  }
}

// --- Register signup, signin, and email verification routes
//--------------------------------------------------------
async function signupHandler(req: Request, res: Response) {
  const {
    name,
    email,
    password,
    title,
    university,
    graduation_year,
    major,
    experience_level,
    skills,
    company,
    courses_completed,
    country,
    birthdate,
    volunteering_work,
    projects_completed,
    photo_url,
    pipelineRole,
    jobId,
    accountType = "member", // "member" | "employer"
  } = req.body;

  if (!name || !email || !password || typeof email !== "string" || typeof name !== "string") {
    return res.status(400).json({ error: "Name, email, and password are required" });
  }

  const normalizedEmail = email.trim().toLowerCase();

  const botReason = isBotSignupAttempt(req, name, normalizedEmail);
  if (botReason) {
    return res.status(400).json({ error: botReason });
  }

  if (String(password).length < 7) {
    return res.status(400).json({ error: "Password must be at least 7 characters" });
  }

  if (!["member", "employer"].includes(accountType)) {
    return res.status(400).json({ error: "Invalid accountType" });
  }

  const photoUrlToUse =
    photo_url && photo_url.trim() !== ""
      ? photo_url.trim()
      : accountType === "member"
      ? defaultProfilePhotos[Math.floor(Math.random() * defaultProfilePhotos.length)]
      : null;

  const parsedGraduationYear =
    graduation_year !== undefined && graduation_year !== null && graduation_year !== ""
      ? Number(graduation_year)
      : null;

  try {
    const existingUser = await query("SELECT id FROM users WHERE LOWER(email) = $1", [
      normalizedEmail,
    ]);
    if (existingUser.rows.length > 0) {
      return res.status(400).json({ error: "Email already registered" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const isEmailVerified = false;

    const cleanPipelineRole =
      accountType === "member" &&
      typeof pipelineRole === "string" &&
      pipelineRole.trim()
        ? pipelineRole.trim().slice(0, 120)
        : null;

    const initialTargetRoles = cleanPipelineRole ? [cleanPipelineRole] : [];
    const initialPipelineOptIn = accountType === "member" && Boolean(cleanPipelineRole);
    const initialOpenToOpportunities = accountType === "member" && Boolean(cleanPipelineRole);

    const result = await query(
      `INSERT INTO users 
        (name, email, password_hash, title, university, graduation_year, major, experience_level, skills, company,
         courses_completed, country, birthdate, volunteering_work, projects_completed, photo_url,
         account_type, is_email_verified, pipeline_opt_in, open_to_opportunities, target_roles, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21, NOW(), NOW())
       RETURNING id, name, email, title, university, graduation_year, major, experience_level, skills, company,
                 courses_completed, country, birthdate, volunteering_work, projects_completed,
                 photo_url, account_type, is_email_verified, pipeline_opt_in, open_to_opportunities, target_roles, is_admin`,
      [
        name.trim(),
        normalizedEmail,
        hashedPassword,
        title || null,
        university || null,
        parsedGraduationYear,
        major || null,
        experience_level || null,
        skills || null,
        company || null,
        courses_completed || null,
        country || null,
        birthdate || null,
        volunteering_work || null,
        projects_completed || null,
        photoUrlToUse,
        accountType,
        isEmailVerified,
        initialPipelineOptIn,
        initialOpenToOpportunities,
        initialTargetRoles,
      ]
    );

    const user = result.rows[0];

    const parsedJobId = Number(jobId);
    if (Number.isInteger(parsedJobId) && parsedJobId > 0) {
      try {
        const jobRes = await query(
          "SELECT job_type, category FROM jobs WHERE id = $1 LIMIT 1",
          [parsedJobId]
        );
        if (jobRes.rows.length > 0) {
          await query(
            `INSERT INTO job_interest_events (user_id, job_id, job_type, category)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id, job_id) DO NOTHING`,
            [
              user.id,
              parsedJobId,
              jobRes.rows[0].job_type || null,
              cleanPipelineRole || jobRes.rows[0].category || null,
            ]
          );
        }
      } catch (interestErr) {
        console.error("Failed to seed initial job interest on signup:", interestErr);
      }
    }

    const verifyToken = jwt.sign(
      { userId: user.id, email: user.email, purpose: "verify_email" },
      JWT_SECRET,
      { expiresIn: "24h" }
    );

    const defaultRedirect = accountType === "employer" ? "/CreateCompany" : "/";
    const redirectPath = resolveSafeRedirect(req.body.redirectTo, defaultRedirect);
    const verifyUrl = `${FRONTEND_BASE_URL}/verify-email?token=${encodeURIComponent(
      verifyToken
    )}&redirect=${encodeURIComponent(redirectPath)}`;

    const safeName = escapeHtml(user.name);
    let emailSent = true;

    try {
      if (accountType === "employer") {
        await sendEmail(
          user.email,
          "Confirm your YPropel Employer Account",
          `
          <div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px;">
            <h2 style="color:#1e3a8a;">Welcome to YPropel for Employers</h2>
            <p>Hi ${safeName},</p>
            <p>Please confirm your work email address to activate your employer account and complete your company profile:</p>
            <p style="margin:24px 0;">
              <a href="${verifyUrl}" style="display:inline-block;padding:12px 20px;background:#059669;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">
                Confirm Email &amp; Create Company Profile
              </a>
            </p>
            <p style="font-size:12px;color:#6b7280;">This link expires in 24 hours.</p>
          </div>
          `
        );
      } else {
        await sendEmail(
          user.email,
          "Confirm your YPropel Account",
          `
          <div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px;">
            <h2 style="color:#1e3a8a;">Welcome to YPropel</h2>
            <p>Hi ${safeName},</p>
            <p>Please confirm your email address to activate your YPropel member account:</p>
            <p style="margin:24px 0;">
              <a href="${verifyUrl}" style="display:inline-block;padding:12px 20px;background:#059669;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">
                Confirm Email &amp; Complete Registration
              </a>
            </p>
            <p style="font-size:12px;color:#6b7280;">This link expires in 24 hours.</p>
          </div>
          `
        );
      }
    } catch (emailErr) {
      emailSent = false;
      console.error("Failed to send verification email:", emailErr);
    }

    return res.status(201).json({
      requiresEmailVerification: true,
      emailSent,
      email: user.email,
      message: emailSent
        ? "Verification email sent. Please check your inbox to activate your account."
        : "Account created, but sending the verification email failed. Please click Resend Confirmation Email.",
    });
  } catch (error) {
    console.error("Error signing up user:", error);
    res.status(500).json({ error: (error as Error).message || "Unknown error" });
  }
}
app.post(
  "/auth/signup",
  signupBurstLimiter,
  signupDailyLimiter,
  asyncHandler(signupHandler)
);
app.post("/auth/signin", asyncHandler(signinHandler));

app.get(
  "/auth/verify-email",
  asyncHandler(async (req: Request, res: Response) => {
    const token = req.query.token as string | undefined;
    if (!token) {
      return res.status(400).json({ error: "Missing verification token." });
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET) as {
        userId: number;
        email: string;
        purpose?: string;
      };

      if (decoded.purpose !== "verify_email") {
        return res.status(400).json({ error: "Invalid verification token." });
      }

      const updateRes = await query(
        `UPDATE users
         SET is_email_verified = TRUE, updated_at = NOW()
         WHERE id = $1
         RETURNING id, name, email, is_admin, account_type, is_email_verified`,
        [decoded.userId]
      );

      if (updateRes.rows.length === 0) {
        return res.status(404).json({ error: "User not found." });
      }

      const user = updateRes.rows[0];
      const accountType = user.account_type || "member";

      const sessionToken = jwt.sign(
        {
          userId: user.id,
          email: user.email,
          is_admin: user.is_admin,
          account_type: accountType,
        },
        JWT_SECRET,
        { expiresIn: "7d" }
      );

      return res.json({
        verified: true,
        user: { ...user, account_type: accountType },
        token: sessionToken,
      });
    } catch {
      return res.status(400).json({ error: "Invalid or expired verification link." });
    }
  })
);
const resolveSafeRedirect = (value: unknown, fallback: string) => {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return fallback;
  return trimmed;
};

app.post(
  "/auth/resend-verification",
  asyncHandler(async (req: Request, res: Response) => {
    const { email, redirectTo } = req.body;
    if (!email || typeof email !== "string") {
      return res.status(400).json({ error: "Email is required." });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const userRes = await query(
      "SELECT id, name, email, account_type, is_email_verified FROM users WHERE LOWER(email) = $1",
      [normalizedEmail]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: "Account not found." });
    }

    const user = userRes.rows[0];
    if (user.is_email_verified) {
      return res.json({ message: "Email is already verified. You can sign in." });
    }

    const verifyToken = jwt.sign(
      { userId: user.id, email: user.email, purpose: "verify_email" },
      JWT_SECRET,
      { expiresIn: "24h" }
    );

    const isEmployer = user.account_type === "employer";
    const defaultRedirect = isEmployer ? "/CreateCompany" : "/";
    const redirectPath = resolveSafeRedirect(redirectTo, defaultRedirect);
    const verifyUrl = `${FRONTEND_BASE_URL}/verify-email?token=${encodeURIComponent(
      verifyToken
    )}&redirect=${encodeURIComponent(redirectPath)}`;

    await sendEmail(
      user.email,
      isEmployer ? "Confirm your YPropel Employer Account" : "Confirm your YPropel Account",
      `<p>Hi ${escapeHtml(user.name)},</p>
       <p><a href="${verifyUrl}">Click here to confirm your email and activate your account</a>.</p>
       <p style="font-size:12px;color:#666;">If you don't see this email in your inbox, please check your spam or junk folder.</p>`
    );

    return res.json({ message: "Verification email resent." });
  })
);
//----------------------Routes---------------------------
// -------- Protected route to get current user's profile ---------

// -------- Protected route to get current user's profile ---------

app.get(
  "/users/me",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const result = await query(
      `SELECT id, name, email, account_type, is_admin, title, university, graduation_year, major, experience_level, skills, company,
           courses_completed, country, birthdate, volunteering_work, projects_completed, photo_url, resume_url,
           is_premium, subscription_id, is_company_premium, company_subscription_id, company_subscription_status, target_roles, target_role_other
       FROM users WHERE id = $1`,
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json({
      ...result.rows[0],
      account_type: result.rows[0].account_type || "member",
      resume_url: result.rows[0].resume_url || null,
    });
  })
);
// -------- Protected route to get all users ---------
// -------- Protected route to get all users ---------
app.get(
  "/users",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const result = await query(
      // No email or birthdate: every logged-in member can call this
      `SELECT id, name, title, university, graduation_year, major, experience_level, skills, company,
        courses_completed, country, state, city, volunteering_work, projects_completed, photo_url,
        target_roles, target_role_other,
        (resume_url IS NOT NULL AND resume_url <> '' AND COALESCE(resume_visible_to_employers, FALSE)) AS has_resume
      FROM users`
    );
    res.json(result.rows);
  })
);


// -------- Posts Routes ---------

// GET all posts with author info, followed, liked flags, and comments
app.get(
  "/posts",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {

    
    const userId = req.user?.userId;
if (!userId) return res.status(401).json({ error: "Unauthorized" });


    // Get all posts with author info
   const postsResult = await query(
  `SELECT p.id, p.user_id AS author_id, u.name AS author_name, p.content, p.image_url, p.video_url, p.created_at
   FROM posts p
   JOIN users u ON p.user_id = u.id
   ORDER BY p.created_at DESC`
);


    // Get list of post IDs the user follows
    const followsResult = await query(`SELECT post_id FROM post_follows WHERE user_id = $1`, [userId]);
    const followedPostIds = new Set(followsResult.rows.map((row) => row.post_id));

    // Get list of post IDs the user liked
    const likesResult = await query(`SELECT post_id FROM post_likes WHERE user_id = $1`, [userId]);
    const likedPostIds = new Set(likesResult.rows.map((row) => row.post_id));

    // Get comments for all posts in one query
    const postIds = postsResult.rows.map((post) => post.id);
    let commentsResult = { rows: [] as any[] };
    if (postIds.length > 0) {
      commentsResult = await query(
        `SELECT c.id, c.post_id, c.user_id, u.name AS user_name, c.content, c.created_at
         FROM comments c
         JOIN users u ON c.user_id = u.id
         WHERE c.post_id = ANY($1)
         ORDER BY c.created_at ASC`,
        [postIds]
      );
    }

    // Group comments by post_id
    const commentsByPostId: { [key: number]: any[] } = {};
    commentsResult.rows.forEach((comment) => {
      if (!commentsByPostId[comment.post_id]) {
        commentsByPostId[comment.post_id] = [];
      }
      commentsByPostId[comment.post_id].push({
        id: comment.id,
        userId: comment.user_id,
        userName: comment.user_name,
        content: comment.content,
        createdAt: comment.created_at,
      });
    });

    // Map posts and add followed, liked, comments
    const postsWithExtras = postsResult.rows.map((post) => ({
      id: post.id,
      authorId: post.author_id,
      authorName: post.author_name,
      title: post.title,
      content: post.content,
      imageUrl: post.image_url,
        videoUrl: post.video_url,
      createdAt: post.created_at,
      followed: followedPostIds.has(post.id),
      liked: likedPostIds.has(post.id),
      comments: commentsByPostId[post.id] || [],
    }));

    res.json(postsWithExtras);
  })
);

// -----POST create a new post on home page----------


// POST create a new post
app.post(
  "/posts",
  authenticateToken,
  upload.fields([
    { name: "image", maxCount: 1 },
    { name: "video", maxCount: 1 },
  ]),
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const userId = req.user?.userId;
      if (!userId) return res.status(401).json({ error: "Unauthorized" });

      const { content } = req.body;

      const files = req.files as { [fieldname: string]: Express.Multer.File[] };
      const imageFile = files?.image?.[0];
      const videoFile = files?.video?.[0];

      // Log files nicely
      //console.log("Image File:----->", JSON.stringify(imageFile, null, 2));
      //console.log("Video File:----->", JSON.stringify(videoFile, null, 2));

      const imageUrl = imageFile ? imageFile.path : null;
      const videoUrl = videoFile ? videoFile.path : null;

      if (!content && !imageFile && !videoFile) {
        console.error("⚠️ Post rejected: missing content and media.");
        return res.status(400).json({ error: "Post must contain content or media." });
      }

      const result = await query(
        `INSERT INTO posts (user_id, content, image_url, video_url, created_at)
         VALUES ($1, $2, $3, $4, NOW())
         RETURNING id, user_id AS authorId, content, image_url AS imageUrl, video_url AS videoUrl, created_at`,
        [userId, content || "", imageUrl, videoUrl]
      );

      //console.log("✅ Post inserted:", result.rows[0]);
      res.status(201).json(result.rows[0]);
    } catch (error) {
      console.error("❌ Error inserting post:", error);
      res.status(500).json({ error: "Failed to create post" });
    }
  })
); 


//----- PUT update a post by ID (protected)
app.put(
  "/posts/:postId",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const postId = parseInt(req.params.postId, 10);
    const {  content, imageUrl, videoUrl } = req.body;
 

    const userId = req.user?.userId;
if (!userId) return res.status(401).json({ error: "Unauthorized" });


    if (isNaN(postId)) {
      return res.status(400).json({ error: "Invalid post ID" });
    }
    if (!content && !imageUrl && !videoUrl) {
  return res.status(400).json({ error: "Post must contain content or media." });
}


    const resultCheck = await query("SELECT user_id FROM posts WHERE id = $1", [postId]);
    if (resultCheck.rows.length === 0) {
      return res.status(404).json({ error: "Post not found" });
    }
    if (resultCheck.rows[0].user_id !== userId) {
      return res.status(403).json({ error: "Forbidden: You can only edit your own posts" });
    }

   const result = await query(
  `UPDATE posts 
   SET content = $1, image_url = $2, video_url = $3, updated_at = NOW()
   WHERE id = $4
   RETURNING id, user_id AS authorId, content, image_url AS imageUrl, video_url AS videoUrl, created_at`,
  [content, imageUrl || null, videoUrl || null, postId]
);


    res.json(result.rows[0]);
  })
);
// POST toggle follow/unfollow for a post
app.post(
  "/posts/:postId/follow",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    
    const userId = req.user?.userId;
if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const postId = parseInt(req.params.postId, 10);

    if (isNaN(postId)) {
      return res.status(400).json({ error: "Invalid post ID" });
    }

    // Check if user already follows this post
    const followCheck = await query("SELECT * FROM post_follows WHERE user_id = $1 AND post_id = $2", [userId, postId]);

    if (followCheck.rows.length > 0) {
      // User follows this post, so unfollow
      await query("DELETE FROM post_follows WHERE user_id = $1 AND post_id = $2", [userId, postId]);
      return res.json({ followed: false });
    } else {
      // User does not follow this post, so add follow
      await query("INSERT INTO post_follows (user_id, post_id) VALUES ($1, $2)", [userId, postId]);
      return res.json({ followed: true });
    }
  })
);

// POST toggle like/unlike for a post
app.post(
  "/posts/:postId/like",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
   
    const userId = req.user?.userId;
if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const postId = parseInt(req.params.postId, 10);

    if (isNaN(postId)) {
      return res.status(400).json({ error: "Invalid post ID" });
    }

    // Check if user already liked this post
    const likeCheck = await query("SELECT * FROM post_likes WHERE user_id = $1 AND post_id = $2", [userId, postId]);

    if (likeCheck.rows.length > 0) {
      // User liked this post, so unlike (remove)
      await query("DELETE FROM post_likes WHERE user_id = $1 AND post_id = $2", [userId, postId]);
      return res.json({ liked: false });
    } else {
      // User did not like yet, add like
      await query("INSERT INTO post_likes (user_id, post_id) VALUES ($1, $2)", [userId, postId]);
      return res.json({ liked: true });
    }
  })
);

// POST share a post
app.post(
  "/posts/:postId/share",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    
    const userId = req.user?.userId;
if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const postId = parseInt(req.params.postId, 10);

    if (isNaN(postId)) {
      return res.status(400).json({ error: "Invalid post ID" });
    }

    // Check if user already shared this post
    const shareCheck = await query("SELECT * FROM post_shares WHERE user_id = $1 AND post_id = $2", [userId, postId]);

    if (shareCheck.rows.length > 0) {
      return res.status(400).json({ error: "Post already shared" });
    } else {
      await query("INSERT INTO post_shares (user_id, post_id, shared_at) VALUES ($1, $2, NOW())", [userId, postId]);
      return res.json({ shared: true });
    }
  })
);

// -------- COMMENTS ROUTES ---------

// GET comments for a post
app.get(
  "/posts/:postId/comments",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const postId = parseInt(req.params.postId, 10);

    if (isNaN(postId)) {
      return res.status(400).json({ error: "Invalid post ID" });
    }

    const result = await query(
      `SELECT 
         c.id, 
         c.post_id, 
         c.user_id AS "userId", 
         u.name AS "userName", 
         c.content, 
         c.created_at
       FROM comments c
       JOIN users u ON c.user_id = u.id
       WHERE c.post_id = $1
       ORDER BY c.created_at ASC`,
      [postId]
    );

    res.json(result.rows);
  })
);
//-------------Admin News and updates-------
// GET news - no changes needed if table has url column
app.get("/news", async (req: Request, res: Response) => {
  try {
    const result = await query("SELECT * FROM news ORDER BY created_at DESC");
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch news" });
  }
});

// POST news - add url field support
app.post("/news", (req: Request, res: Response): void => {
  (async () => {
    const { title, content, image_url, url } = req.body;

    if (!title || !content) {
      res.status(400).json({ error: "Missing title or content" });
      return;
    }

    try {
      await query(
        "INSERT INTO news (title, content, image_url, url) VALUES ($1, $2, $3, $4)",
        [title, content, image_url || null, url || null]
      );
      res.status(201).json({ message: "News added successfully" });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to add news" });
    }
  })();
});

//--------Add news image------

app.post(
  "/upload-news-image",
  upload.single("image"),
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
      console.error("❌ No file uploaded.");
      res.status(400).json({ error: "No file uploaded" });
      return;
    }

    console.log("✅ Uploaded file via Cloudinary:");
    console.dir(req.file, { depth: null });

    // ✅ Use `path` instead of `secure_url`
   res.status(200).json({ imageUrl: req.file.path }); // currently only returns path? Need secure_url instead

  })
);






//-------Edit My profile routes-------------
//---------------Routes to display majors in dropdown in edit profile-------------------------
//-------Edit My profile routes-------------
//---------------Routes to display majors in dropdown in edit profile-------------------------
//---------------Routes to display majors in dropdown in edit profile-------------------------
app.get(
  "/standard_majors",
  asyncHandler(async (_req: Request, res: Response) => {
    const result = await query(
      "SELECT id, name FROM standard_majors ORDER BY name ASC"
    );
    res.json(result.rows);
  })
);
// ----- route to put and update user profile

app.put("/users/:id", authenticateToken, asyncHandler(async (req, res) => {
  const userId = Number(req.params.id);

  // List all possible fields, adding major_id, major_other, and pipeline/target role fields
  const allowedFields = [
    "name",
    "email",
    "title",
    "university",
    "graduation_year",
    "major", // keep for legacy, but ideally avoid updating this
    "major_id",
    "major_other",
    "experience_level",
    "skills",
    "company",
    "courses_completed",
    "country",
    "state",
    "city",
    "birthdate",
    "volunteering_work",
    "projects_completed",
    "photo_url",
    "open_to_opportunities",
    "pipeline_opt_in",
    "target_roles",
    "target_role_other",
  ];

  // Validate major_id if provided
  if (req.body.major_id !== undefined && req.body.major_id !== null) {
    const majorCheck = await query(
      "SELECT id FROM standard_majors WHERE id = $1",
      [req.body.major_id]
    );
    if (majorCheck.rowCount === 0) {
      return res.status(400).json({ error: "Invalid major_id" });
    }
  }

  // Filter fields present in req.body
  const fieldsToUpdate = allowedFields.filter(field => req.body[field] !== undefined);

  if (fieldsToUpdate.length === 0) {
    return res.status(400).json({ error: "No valid fields provided for update" });
  }

  // Build SET clause dynamically
  const setClause = fieldsToUpdate
    .map((field, idx) => `${field}=$${idx + 1}`)
    .join(", ");

  // Collect values in same order
  const values = fieldsToUpdate.map(field => req.body[field]);

  // Add userId as last parameter
  values.push(userId);

  // Execute dynamic query
  const result = await query(
    `UPDATE users SET ${setClause} WHERE id=$${values.length} RETURNING *`,
    values
  );

  if (result.rowCount === 0) {
    return res.status(404).json({ error: "User not found" });
  }

  res.json(result.rows[0]);
}));
//-----Routes to get experience level for drop down in edit profile

// GET all standard experience levels
app.get(
  "/standard_experience_levels",
  asyncHandler(async (req, res) => {
    const result = await query(
      `SELECT id, level_name FROM standard_experience_levels ORDER BY id`
    );
    res.json(result.rows);
  })
);


//--------------------


// -------- Protected route to delete user profile ---------
app.delete(
  "/users/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
     const userId = parseInt(req.params.id, 10);
    const tokenUserId = req.user?.userId;
if (!tokenUserId || isNaN(tokenUserId)) {
  return res.status(400).json({ error: "Invalid or missing user ID" });
}

    if (isNaN(userId)) {
      return res.status(400).json({ error: "Invalid user ID" });
    }

    // Only allow deleting own account
    if (userId !== tokenUserId) {
      return res.status(403).json({ error: "Forbidden: You can only delete your own account" });
    }

    const result = await query("DELETE FROM users WHERE id = $1 RETURNING id", [userId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json({ message: "User deleted successfully" });
  })
);


// POST add a comment to a post
app.post(
  "/posts/:postId/comments",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
  
    const userId = req.user?.userId;
if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const postId = parseInt(req.params.postId, 10);
    const { content } = req.body;

    if (isNaN(postId)) {
      return res.status(400).json({ error: "Invalid post ID" });
    }
    if (!content || content.trim() === "") {
      return res.status(400).json({ error: "Content is required" });
    }

    const result = await query(
      `INSERT INTO comments (post_id, user_id, content, created_at)
       VALUES ($1, $2, $3, NOW())
       RETURNING id, post_id, user_id, content, created_at`,
      [postId, userId, content]
    );

    res.status(201).json(result.rows[0]);
  })
);

// DELETE a comment
// -------- DELETE a post by ID (protected) --------
app.delete(
  "/posts/:postId",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const postId = parseInt(req.params.postId, 10);
    
    const userId = req.user?.userId;
if (!userId) return res.status(401).json({ error: "Unauthorized" });


    if (isNaN(postId)) {
      return res.status(400).json({ error: "Invalid post ID" });
    }

    // Check if post exists and belongs to the user
    const result = await query("SELECT user_id FROM posts WHERE id = $1", [postId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Post not found" });
    }

    if (result.rows[0].user_id !== userId) {
      return res.status(403).json({ error: "Forbidden: You can only delete your own posts" });
    }

    await query("DELETE FROM posts WHERE id = $1", [postId]);

    res.json({ message: "Post deleted successfully" });
  })
);

app.delete(
  "/comments/:commentId",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const commentId = parseInt(req.params.commentId, 10);
 
    const userId = req.user?.userId;
if (!userId) return res.status(401).json({ error: "Unauthorized" });


    if (isNaN(commentId)) {
      return res.status(400).json({ error: "Invalid comment ID" });
    }

    // Verify comment exists and belongs to user
    const commentResult = await query("SELECT user_id FROM comments WHERE id = $1", [commentId]);
    if (commentResult.rows.length === 0) {
      return res.status(404).json({ error: "Comment not found" });
    }
    if (commentResult.rows[0].user_id !== userId) {
      return res.status(403).json({ error: "Forbidden: You can only delete your own comments" });
    }

    await query("DELETE FROM comments WHERE id = $1", [commentId]);

    res.json({ message: "Comment deleted successfully" });
  })
);

// PUT update a comment
app.put(
  "/posts/:postId/comments/:commentId",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const postId = parseInt(req.params.postId, 10);
    const commentId = parseInt(req.params.commentId, 10);
    const { content } = req.body;
    
    const userId = req.user?.userId;
if (!userId) return res.status(401).json({ error: "Unauthorized" });


    if (isNaN(postId) || isNaN(commentId)) {
      return res.status(400).json({ error: "Invalid post ID or comment ID" });
    }

    if (!content || content.trim() === "") {
      return res.status(400).json({ error: "Content is required" });
    }

    // Check if the comment belongs to the user and matches the post
    const commentResult = await query(
      "SELECT * FROM comments WHERE id = $1 AND post_id = $2 AND user_id = $3",
      [commentId, postId, userId]
    );

    if (commentResult.rows.length === 0) {
      return res.status(404).json({ error: "Comment not found or you are not the author" });
    }

    const updateResult = await query(
      `UPDATE comments
       SET content = $1, created_at = NOW()
       WHERE id = $2
       RETURNING id, post_id, user_id, content, created_at`,
      [content, commentId]
    );

    res.json(updateResult.rows[0]);
  })
);

//------messages for memebers chat routes----------
//-------------chat routes---------
// GET conversation messages between two users
app.get(
  "/messages/conversation",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    const user1 = parseInt(req.query.user1 as string);
    const user2 = parseInt(req.query.user2 as string);

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (!user1 || !user2) return res.status(400).json({ error: "Missing user1 or user2 query params" });

    // Security: Ensure the logged-in user is one of the two users
    if (userId !== user1 && userId !== user2) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const sql = `
      SELECT id, sender_id, receiver_id, message_text, sent_at, read_at
      FROM messages
      WHERE (sender_id = $1 AND receiver_id = $2)
         OR (sender_id = $2 AND receiver_id = $1)
      ORDER BY sent_at ASC
    `;

    const result = await query(sql, [user1, user2]);
    res.json(result.rows);
  })
);

// POST send a message
app.post(
  "/messages",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const sender_id = req.user?.userId;
    const { receiver_id, message_text } = req.body;

    if (!sender_id) return res.status(401).json({ error: "Unauthorized" });
    if (!receiver_id || !message_text || message_text.trim() === "") {
      return res.status(400).json({ error: "receiver_id and message_text are required" });
    }

    const sql = `
      INSERT INTO messages (sender_id, receiver_id, message_text, sent_at)
      VALUES ($1, $2, $3, NOW())
      RETURNING id, sender_id, receiver_id, message_text, sent_at, read_at
    `;

    const result = await query(sql, [sender_id, receiver_id, message_text.trim()]);
    res.status(201).json(result.rows[0]);
  })
);
//---fetch all members for member-list component
app.get("/members", authenticateToken, asyncHandler(async (req, res) => {
  const userId = req.user?.userId;
  const members = await query(
    `SELECT id, name, photo_url FROM users WHERE id != $1 ORDER BY name ASC`,
    [userId]
  );
  res.json(members.rows);
}));

//-------add red notification with new message--
app.get('/messages/unread-count', authenticateToken, asyncHandler(async (req, res) => {
  const userId = req.user?.userId;
  const result = await query(
    `SELECT COUNT(*) FROM messages WHERE receiver_id = $1 AND read_at IS NULL`,
    [userId]
  );
  res.json({ unreadCount: parseInt(result.rows[0].count, 10) });
}));
app.post(
  "/messages/mark-read",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    const { otherUserId } = req.body;

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (!otherUserId) return res.status(400).json({ error: "Missing otherUserId" });

    // Update all unread messages sent from otherUserId to userId
    const result = await query(
      `UPDATE messages
       SET read_at = NOW()
       WHERE sender_id = $1 AND receiver_id = $2 AND read_at IS NULL`,
      [otherUserId, userId]
    );

    res.json({ message: "Messages marked as read" });
  })
);

app.get(
  "/members/combined-list",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const userId = req.user?.userId;

    const sql = `
      SELECT u.id, u.name, u.photo_url, recent.last_message
      FROM users u
      LEFT JOIN (
        SELECT
          CASE WHEN sender_id = $1 THEN receiver_id ELSE sender_id END AS member_id,
          MAX(sent_at) as last_message
        FROM messages
        WHERE sender_id = $1 OR receiver_id = $1
        GROUP BY member_id
      ) recent ON u.id = recent.member_id
      WHERE u.id != $1
      ORDER BY
        CASE WHEN recent.last_message IS NULL THEN 1 ELSE 0 END,
        recent.last_message DESC NULLS LAST,
        u.name ASC
    `;

    const result = await query(sql, [userId]);

    const recentMembers = result.rows.filter((m) => m.last_message !== null);
    const otherMembers = result.rows.filter((m) => m.last_message === null);

    res.json({ recentMembers, otherMembers });
  })
);

app.get(
  "/messages/unread-count-by-sender",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const result = await query(
      `SELECT sender_id, COUNT(*) AS unread_count
       FROM messages
       WHERE receiver_id = $1 AND read_at IS NULL
       GROUP BY sender_id`,
      [userId]
    );

    // Format as { sender_id: unread_count, ... }
    const unreadCounts: Record<number, number> = {};
    result.rows.forEach((row) => {
      unreadCounts[row.sender_id] = parseInt(row.unread_count, 10);
    });

    res.json(unreadCounts);
  })
);

//---------------------------------------------
// --------------Discussion Topics route---------------
//--------------Post Discussion Topic---------------

app.post(
  "/discussion_topics",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const { title, topic } = req.body;
    //const { topic } = req.body;
    const userId = req.user?.userId;

    if (!userId) 
       if (!title || title.trim() === "") {
      return res.status(401).json({ error: "Unauthorized" });
       }
    if (!topic || topic.trim() === "") {
      return res.status(400).json({ error: "Topic content is required" });
    }

    // 1. Insert topic & title
      const insertResult = await query(
      `INSERT INTO discussion_topics (user_id, title, topic, created_at)
       VALUES ($1, $2, $3, NOW())
       RETURNING id, user_id, title, topic, created_at`,
      [userId, title.trim(), topic.trim()]
    );
    const newTopic = insertResult.rows[0];

    // 2. Get author name
    const authorResult = await query("SELECT name FROM users WHERE id = $1", [userId]);
    const authorName = authorResult.rows[0]?.name || "Unknown";

    // 3. Return enriched topic object
    res.status(201).json({
      id: newTopic.id,
      title: newTopic.title,
      topic: newTopic.topic,
      createdAt: newTopic.created_at,
      author: authorName,
      authorId: userId,
      liked: false,
      followed: false,
      upvoted: false,
      likes: 0,
      shares: 0,
      upvotes: 0,
      comments: [],
    });
  })
);



//----Post discussion topics likes-----
app.post(
  "/discussion_topics/:topicId/like",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const topicId = parseInt(req.params.topicId, 10);
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (isNaN(topicId)) return res.status(400).json({ error: "Invalid topic ID" });

    let liked = false;

    const likeCheck = await query(
      "SELECT * FROM discussion_likes WHERE user_id = $1 AND topic_id = $2",
      [userId, topicId]
    );

    if (likeCheck.rows.length > 0) {
      await query("DELETE FROM discussion_likes WHERE user_id = $1 AND topic_id = $2", [userId, topicId]);
      liked = false;
    } else {
      await query("INSERT INTO discussion_likes (user_id, topic_id) VALUES ($1, $2)", [userId, topicId]);
      liked = true;
    }

    const countResult = await query(
      "SELECT COUNT(*) FROM discussion_likes WHERE topic_id = $1",
      [topicId]
    );

    const totalLikes = parseInt(countResult.rows[0].count, 10);

    return res.json({ liked, totalLikes });
  })
);
//----Post disucssion topics follows----
app.post(
  "/discussion_topics/:topicId/follow",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const topicId = parseInt(req.params.topicId, 10);
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (isNaN(topicId)) return res.status(400).json({ error: "Invalid topic ID" });

    const followCheck = await query(
      "SELECT * FROM discussion_follows WHERE user_id = $1 AND topic_id = $2",
      [userId, topicId]
    );

    if (followCheck.rows.length > 0) {
      await query("DELETE FROM discussion_follows WHERE user_id = $1 AND topic_id = $2", [userId, topicId]);
      return res.json({ followed: false });
    } else {
      await query("INSERT INTO discussion_follows (user_id, topic_id) VALUES ($1, $2)", [userId, topicId]);
      return res.json({ followed: true });
    }
  })
);

 //-------Discussion topics comments  --------
    app.post(
  "/discussion_topics/:topicId/comments",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const topicId = parseInt(req.params.topicId, 10);
    const userId = req.user?.userId;
    const { content } = req.body;

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (isNaN(topicId)) return res.status(400).json({ error: "Invalid topic ID" });
    if (!content || content.trim() === "") {
      return res.status(400).json({ error: "Content is required" });
    }

    // Insert the comment
    const insertResult = await query(
      `INSERT INTO discussion_comments (topic_id, user_id, content, created_at)
       VALUES ($1, $2, $3, NOW())
       RETURNING id, topic_id, user_id, content, created_at`,
      [topicId, userId, content]
    );

    const newComment = insertResult.rows[0];

    // Get the user name to return with comment
    const userResult = await query(`SELECT name FROM users WHERE id = $1`, [userId]);
    const userName = userResult.rows[0]?.name || "Unknown";

    // Return the comment with userName
    res.status(201).json({
      id: newComment.id,
      userId: newComment.user_id,
      userName,
      content: newComment.content,
      createdAt: newComment.created_at,
    });
  })
);


//----Get comments for discussion topic---
app.get(
  "/discussion_topics",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    // Get all discussion topics with author names
    const topicsResult = await query(
      `SELECT dt.*, u.name AS author_name
       FROM discussion_topics dt
       JOIN users u ON dt.user_id = u.id
       ORDER BY dt.created_at DESC`
    );
    // Get all upvotes for the current user
const upvotesResult = await query(
  "SELECT topic_id FROM discussion_upvotes WHERE user_id = $1",
  [userId]
);

// Count total upvotes per topic
const upvoteCountsResult = await query(`
  SELECT topic_id, COUNT(*) AS count
  FROM discussion_upvotes
  GROUP BY topic_id
`);

const upvotedTopicIds = new Set(upvotesResult.rows.map((r) => r.topic_id));
const upvoteCountsMap: { [key: number]: number } = {};
for (const row of upvoteCountsResult.rows) {
  upvoteCountsMap[row.topic_id] = parseInt(row.count, 10);
}


    const topicIds = topicsResult.rows.map((t) => t.id);
    let commentsResult = { rows: [] as any[] };

    if (topicIds.length > 0) {
      commentsResult = await query(
        `SELECT c.*, u.name AS user_name
         FROM discussion_comments c
         JOIN users u ON c.user_id = u.id
         WHERE c.topic_id = ANY($1::int[])
         ORDER BY c.created_at ASC`,
        [topicIds]
      );
    }

    const commentsByTopicId: { [key: number]: any[] } = {};
    for (const comment of commentsResult.rows) {
      if (!commentsByTopicId[comment.topic_id]) {
        commentsByTopicId[comment.topic_id] = [];
      }
      commentsByTopicId[comment.topic_id].push(comment);
    }

    // Fetch likes and follows by the current user
    const likesResult = await query(
      "SELECT topic_id FROM discussion_likes WHERE user_id = $1",
      [userId]
    );
    const followsResult = await query(
      "SELECT topic_id FROM discussion_follows WHERE user_id = $1",
      [userId]
    );

    const likedTopicIds = new Set(likesResult.rows.map((r) => r.topic_id));
    const followedTopicIds = new Set(followsResult.rows.map((r) => r.topic_id));
const likesCountResult = await query(`
  SELECT topic_id, COUNT(*) AS count
  FROM discussion_likes
  GROUP BY topic_id
`);
const likesCountMap: { [key: number]: number } = {};
for (const row of likesCountResult.rows) {
  likesCountMap[row.topic_id] = parseInt(row.count, 10);
}
    const enrichedTopics = topicsResult.rows.map((topic) => ({
      id: topic.id,
       title: topic.title,      
      topic: topic.topic,
      authorId: topic.user_id,
      createdAt: topic.created_at,
      author: topic.author_name,
       likes: likesCountMap[topic.id] || 0, 
      shares: topic.shares || 0,
      liked: likedTopicIds.has(topic.id),
      upvotes: upvoteCountsMap[topic.id] || 0,
upvoted: upvotedTopicIds.has(topic.id),
      followed: followedTopicIds.has(topic.id),
      comments: commentsByTopicId[topic.id] || [],
    }));

    res.json(enrichedTopics);
  })
);

//--------allow user to delete comment
app.delete(
  "/discussion_topics/comments/:commentId",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const commentId = parseInt(req.params.commentId, 10);
    const userId = req.user?.userId;

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (isNaN(commentId)) return res.status(400).json({ error: "Invalid comment ID" });

    // Check ownership
    const commentCheck = await query(
      "SELECT user_id FROM discussion_comments WHERE id = $1",
      [commentId]
    );

    if (commentCheck.rows.length === 0) {
      return res.status(404).json({ error: "Comment not found" });
    }

    if (commentCheck.rows[0].user_id !== userId) {
      return res.status(403).json({ error: "Forbidden: You can only delete your own comments" });
    }

    // Delete comment
    await query("DELETE FROM discussion_comments WHERE id = $1", [commentId]);

    res.json({ message: "Comment deleted successfully" });
  })
);


// ---Post discussion topics upvote--
app.post(
  "/discussion_topics/:topicId/upvote",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const topicId = parseInt(req.params.topicId, 10);
    const userId = req.user?.userId;

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (isNaN(topicId)) return res.status(400).json({ error: "Invalid topic ID" });

    const upvoteCheck = await query(
      "SELECT * FROM discussion_upvotes WHERE user_id = $1 AND topic_id = $2",
      [userId, topicId]
    );

    if (upvoteCheck.rows.length > 0) {
      await query("DELETE FROM discussion_upvotes WHERE user_id = $1 AND topic_id = $2", [userId, topicId]);
      return res.json({ upvoted: false });
    } else {
      await query("INSERT INTO discussion_upvotes (user_id, topic_id) VALUES ($1, $2)", [userId, topicId]);
      return res.json({ upvoted: true });
    }
  })
);



//----delete discussion topic---
app.delete(
  "/discussion_topics/:topicId",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const topicId = parseInt(req.params.topicId, 10);
    const userId = req.user?.userId;

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (isNaN(topicId)) return res.status(400).json({ error: "Invalid topic ID" });

    const topicCheck = await query("SELECT user_id FROM discussion_topics WHERE id = $1", [topicId]);
    if (topicCheck.rows.length === 0) {
      return res.status(404).json({ error: "Topic not found" });
    }

    if (topicCheck.rows[0].user_id !== userId) {
      return res.status(403).json({ error: "Forbidden: You can only delete your own topic" });
    }

    await query("DELETE FROM discussion_topics WHERE id = $1", [topicId]);

    res.json({ message: "Topic deleted successfully" });
  })
);
//---Update discussion topic---
app.put(
  "/discussion_topics/:topicId",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const topicId = parseInt(req.params.topicId, 10);
    const userId = req.user?.userId;
    const { topic } = req.body;

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (isNaN(topicId)) return res.status(400).json({ error: "Invalid topic ID" });
    if (!topic || topic.trim() === "") return res.status(400).json({ error: "Topic content is required" });

    const topicCheck = await query("SELECT user_id FROM discussion_topics WHERE id = $1", [topicId]);
    if (topicCheck.rows.length === 0) {
      return res.status(404).json({ error: "Topic not found" });
    }

    if (topicCheck.rows[0].user_id !== userId) {
      return res.status(403).json({ error: "Forbidden: You can only edit your own topic" });
    }

    await query("UPDATE discussion_topics SET topic = $1, created_at = NOW() WHERE id = $2", [
      topic,
      topicId,
    ]);

    res.json({ message: "Topic updated successfully" });
  })
);


//---------------Create Study circle route-------
app.post(
  "/study-circles",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const { name, isPublic, members } = req.body;
    const userId = req.user?.userId;
    

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (!name || name.trim() === "") return res.status(400).json({ error: "Study circle name is required" });

    console.log("📥 Received request to create study circle:", { name, isPublic, members });

    // ✅ Insert study circle
    const result = await query(
      `INSERT INTO study_circles (user_id, name, is_public, created_at)
       VALUES ($1, $2, $3, NOW())
       RETURNING id, user_id, name, is_public, created_at`,
      [userId, name.trim(), isPublic]
    );

    const circleId = result.rows[0].id;
    console.log("✅ Circle created successfully with ID:", circleId);

    // ✅ Auto-add the creator
    await query("INSERT INTO study_circle_members (circle_id, user_id) VALUES ($1, $2)", [circleId, userId]);
    //console.log("👤 Creator added as member");

    // ✅ Add additional members if any
    if (Array.isArray(members) && members.length > 0) {
      for (const email of members) {
        const userResult = await query("SELECT id FROM users WHERE email = $1", [email]);

        if (userResult.rows.length > 0) {
          const memberId = userResult.rows[0].id;
          if (memberId !== userId) {
            await query("INSERT INTO study_circle_members (circle_id, user_id) VALUES ($1, $2)", [circleId, memberId]);
            console.log(`👥 Added member ${email} (ID: ${memberId})`);
          }
        } else {
          console.log(`⚠️ No user found with email ${email}`);
        }
      }
    }

    res.status(201).json({ message: "Study circle created", id: circleId });
  })
);


//-------------Get all study circles----------
app.get(
  "/study-circles",
  authenticateToken,
  asyncHandler(async (_req: Request, res: Response) => {
  
    const ownerEmail = (_req.query.ownerEmail as string) || null;
     const circleName = (_req.query.circleName as string) || null;

    const  results = await query(
       `SELECT sc.id, sc.name, sc.is_public, sc.created_at, sc.user_id AS created_by, u.name AS creator
       FROM study_circles sc
       JOIN users u ON sc.user_id = u.id
       WHERE ($1::text IS NULL OR LOWER(u.email) = LOWER(TRIM($1)))
         AND ($2::text IS NULL OR sc.name ILIKE '%' || $2 || '%')
       ORDER BY sc.created_at DESC`,
      [ownerEmail, circleName]
    );

      //  Get members for circles (same as before)
    const memberResults = await query(
      `SELECT scm.circle_id, scm.user_id, u.name, u.email
       FROM study_circle_members scm
       JOIN users u ON scm.user_id = u.id`
    );

    // ✅ FIXED: Include `created_by` in the type definition
    const circleMap = new Map<number, {
      id: number;
      name: string;
      is_public: boolean;
      creator: string;
      created_by: number; // ✅ Important for permission checks
      members: string[];
    }>();

   // Build map from filtered circles only
    results.rows.forEach(circle => {
      circleMap.set(circle.id, { ...circle, members: [] });
    });

    memberResults.rows.forEach(member => {
      if (circleMap.has(member.circle_id)) {
        // Other members show by name. Your own email stays, because the page
        // uses it to tell which circles you joined.
        circleMap
          .get(member.circle_id)!
          .members.push(
            Number(member.user_id) === Number(_req.user?.userId)
              ? member.email
              : member.name || "YPropel Member"
          );
      }
    });

    res.json(Array.from(circleMap.values()));
  })
);





//----------------------Circle messaging -------------
app.get(
  "/study-circles/:id/messages",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const circleId = parseInt(req.params.id, 10);

    const result = await query(
      `SELECT cm.id, cm.message, cm.created_at, cm.user_id AS senderId, u.name AS sender
       FROM circle_messages cm
       JOIN users u ON cm.user_id = u.id
       WHERE cm.circle_id = $1
       ORDER BY cm.created_at ASC`,
      [circleId]
    );

    res.json(result.rows);
  })
);


app.post(
  "/study-circles/:id/messages",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    const circleId = parseInt(req.params.id, 10);
    const { message } = req.body;

    if (!message || !userId || isNaN(circleId)) {
      return res.status(400).json({ error: "Missing data" });
    }

    // Insert the new message
    const insertResult = await query(
      `INSERT INTO circle_messages (circle_id, user_id, message)
       VALUES ($1, $2, $3)
       RETURNING id, message, created_at`,
      [circleId, userId, message]
    );

    const savedMessage = insertResult.rows[0];

    // Get sender name
    const userResult = await query(`SELECT name FROM users WHERE id = $1`, [userId]);
    const senderName = userResult.rows[0]?.name || "Unknown";

    res.status(201).json({
      ...savedMessage,
      senderId: userId,
      sender: senderName,
    });
  })
);


app.post(
  "/study-circles/:circleId/add-member",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const circleId = parseInt(req.params.circleId, 10);
    const { userId } = req.body;

    if (!circleId || !userId) {
      return res.status(400).json({ error: "Circle ID and user ID are required" });
    }

    // Check if user already exists in the circle
    const existing = await query(
      `SELECT * FROM study_circle_members WHERE circle_id = $1 AND user_id = $2`,
      [circleId, userId]
    );

    if (existing.rows.length > 0) {
      return res.status(400).json({ error: "User is already a member of this circle" });
    }

    await query(
      `INSERT INTO study_circle_members (circle_id, user_id) VALUES ($1, $2)`,
      [circleId, userId]
    );

    return res.json({ success: true });
  })
);



//---------add memebrs to study circles---------
// ----------------- SEARCH USERS -----------------


// ----------------- SEARCH USERS -----------------
// 🔍 Search users by name, or by their full email address (case-insensitive).
// Emails are never returned.

app.get("/users/search", authenticateToken, async (req: Request, res: Response): Promise<void> => {
  const queryParam = req.query.query;

  if (!queryParam || typeof queryParam !== "string") {
    res.status(400).json({ error: "Missing or invalid search query" });
    return;
  }

  try {
    const results = await query(
      `SELECT id, name, university FROM users
       WHERE LOWER(name) LIKE LOWER($1) OR LOWER(email) = LOWER($2)
       LIMIT 10`,
      [`%${queryParam}%`, queryParam.trim()]
    );

    res.json(results.rows);
  } catch (err) {
    console.error("Error searching users:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

//------------

// --- Public/ Employer pipeline pool read route for members opted into company pipelines
// Visitors and members get a preview with nothing that identifies a candidate.
// Employers see profiles they can save to a pool. Names and resume links are only
// for admins and premium employers (others see them after saving a candidate).
// Set PIPELINE_NAMES_PREMIUM_ONLY to false to show names to every employer.
const PIPELINE_NAMES_PREMIUM_ONLY = true;

async function getPipelineAccess(
  req: Request
): Promise<"preview" | "employer" | "full"> {
  if (await isPremiumEmployer(req)) return "full";
  const userId = req.user?.userId;
  if (!userId) return "preview";
  const r = await query(
    `SELECT (account_type = 'employer'
             OR EXISTS (SELECT 1 FROM companies c WHERE c.user_id = users.id)) AS is_employer
     FROM users WHERE id = $1`,
    [userId]
  );
  return r.rows[0]?.is_employer === true ? "employer" : "preview";
}

app.get(
  "/users/pipeline-candidates",
  asyncHandler(async (req: Request, res: Response) => {
    const access = await getPipelineAccess(req);
    const result = await query(
      `SELECT
         id,
         name,
         title,
         university,
         graduation_year,
         major,
         major_other,
         experience_level,
         skills,
         country,
         state,
         city,
         photo_url,
         resume_url,
         pipeline_opt_in,
         target_roles,
         target_role_other
       FROM users
       WHERE pipeline_opt_in IS TRUE
       ORDER BY updated_at DESC NULLS LAST, id DESC`
    );

    res.set("Cache-Control", "private, no-store");
    const candidates = result.rows.map((c: any, index: number) => {
      if (access === "preview") {
        return {
          id: -(index + 1), // not the real member id
          major: c.major,
          major_other: c.major_other,
          experience_level: c.experience_level,
          state: c.state,
          country: c.country,
          pipeline_opt_in: true,
          target_roles: c.target_roles,
          target_role_other: c.target_role_other,
        };
      }
      const { resume_url, name, photo_url, ...rest } = c;
      const showName = access === "full" || !PIPELINE_NAMES_PREMIUM_ONLY;
      return {
        ...rest,
        has_resume: Boolean(resume_url),
        ...(showName ? { name, photo_url } : {}),
        ...(access === "full" ? { resume_url } : {}),
      };
    });

    res.json({ access, candidates });
  })
);
app.get(
  "/users/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = parseInt(req.params.id, 10);

    if (isNaN(userId)) {
      return res.status(400).json({ error: "Invalid user ID" });
    }

    // Authorization check: allow only the user themselves or admins
    if (req.user!.userId !== userId && !req.user!.isAdmin) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const result = await query(
      `SELECT id, name, email, title, university, graduation_year, major, major_id, major_other,
       experience_level, skills, company, courses_completed, country, state, city,
       birthdate, volunteering_work, projects_completed, photo_url,
       is_premium, open_to_opportunities, pipeline_opt_in, target_roles, target_role_other
       FROM users WHERE id = $1`,
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json(result.rows[0]);
  })
);




//---------Join- leave Circles logic------------------
app.post(
  "/study-circles/:id/join",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    const circleId = parseInt(req.params.id, 10);

    if (!userId || isNaN(circleId)) {
      return res.status(400).json({ error: "Invalid user or circle ID" });
    }

    // Check if user is already a member
    const check = await query(
      "SELECT * FROM study_circle_members WHERE user_id = $1 AND circle_id = $2",
      [userId, circleId]
    );

    if (check.rows.length > 0) {
      // Already a member — so remove (leave)
      await query(
        "DELETE FROM study_circle_members WHERE user_id = $1 AND circle_id = $2",
        [userId, circleId]
      );
      return res.json({ joined: false });
    } else {
      // Not a member — so join
      await query(
        "INSERT INTO study_circle_members (user_id, circle_id) VALUES ($1, $2)",
        [userId, circleId]
      );
      return res.json({ joined: true });
    }
  })
);

// --------DELETE study circle by creator--------------
app.delete("/study-circles/:id", authenticateToken, async (req: Request, res: Response): Promise<void> => {
  const userId = req.user?.userId;
  if (!userId) {
    
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const circleId = parseInt(req.params.id, 10);
    const result = await query("SELECT user_id FROM study_circles WHERE id = $1", [circleId]);


    if (result.rows.length === 0) {
      
      res.status(404).json({ error: "Circle not found" });
      return;
    }

    const created_by = result.rows[0].user_id;

    console.log("🔍 Created by:", created_by, "| Requesting userId:", userId, "| Typeof:", typeof created_by, typeof userId);
if (Number(created_by) !== Number(userId)) {

      console.log("❌ Not authorized - user is not creator");
      res.status(403).json({ error: "Not authorized to delete this circle" });
      return;
    }

    await query("DELETE FROM study_circle_members WHERE circle_id = $1", [circleId]);
    await query("DELETE FROM circle_messages WHERE circle_id = $1", [circleId]);
    await query("DELETE FROM study_circles WHERE id = $1", [circleId]);

    console.log("✅ Circle deleted");
    res.status(200).json({ message: "Circle deleted successfully." });
  } catch (err) {
    console.error("🔥 Error deleting circle:", err);
    res.status(500).json({ error: "Failed to delete circle" });
  }
});
//---------------------------------------------------------------------------------
//-------------Majors list route
app.get("/api/majors", async (req, res) => {
  try {
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;

    const baseQuery = `FROM majors`;
    const queryParams: any[] = [];

    // Get total count
    const countResult = await query(`SELECT COUNT(*) ${baseQuery}`, queryParams);
    const totalCount = parseInt(countResult.rows[0].count, 10);

    // Get paged results
    queryParams.push(limit);
    queryParams.push(offset);
    const dataResult = await query(
      `SELECT id, name, description, popular_universities, cover_photo_url ${baseQuery} ORDER BY name LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`,
      queryParams
    );

    res.json({ totalCount, majors: dataResult.rows });
  } catch (error) {
    console.error("Error fetching majors:", error);
    res.status(500).json({ error: "Failed to fetch majors" });
  }
});

//---------PitchPoint Video---------

app.get(
  "/api/videos",
  asyncHandler(async (req, res) => {
    const videosRes = await query(`
      SELECT 
        v.id,
        v.user_id,
        v.title,
        v.description,
        v.video_url,
        v.category,
        COALESCE(l.likes_count, 0) AS likes,
        COALESCE(f.follows_count, 0) AS follows,
        COALESCE(v.share_count, 0) AS shares
      FROM pitchpoint_videos v
      LEFT JOIN (
        SELECT video_id, COUNT(*) AS likes_count
        FROM pitchpoint_video_likes
        GROUP BY video_id
      ) l ON v.id = l.video_id
      LEFT JOIN (
        SELECT video_id, COUNT(*) AS follows_count
        FROM pitchpoint_video_follows
        GROUP BY video_id
      ) f ON v.id = f.video_id
      ORDER BY v.created_at DESC;
    `);
    res.json(videosRes.rows);
  })
);


// POST /api/videos - add new video
app.post(
  "/api/videos",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const { title, description, video_url, category } = req.body;
    const userId = req.user?.userId;

    if (!title || !video_url) {
      res.status(400).json({ error: "Title and video_url are required" });
      return;
    }

    if (!userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const insertRes = await query(
      `INSERT INTO pitchpoint_videos (user_id, title, description, video_url, category, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW()) RETURNING *`,
      [userId, title, description || null, video_url, category || null]
    );

    res.status(201).json(insertRes.rows[0]);
  })
);



// POST /api/videos/:id/like - toggle like
// POST /api/videos/:id/like - toggle like
app.post(
  "/api/videos/:id/like",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const videoId = parseInt(req.params.id);
    const userId = req.user?.userId;
    const { liked } = req.body;

    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    if (typeof liked !== "boolean") {
      res.status(400).json({ error: "liked must be boolean" });
      return;
    }

    if (liked) {
      await query(
        `INSERT INTO pitchpoint_video_likes (video_id, user_id, liked_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (video_id, user_id) DO NOTHING`,
        [videoId, userId]
      );
    } else {
      await query(
        `DELETE FROM pitchpoint_video_likes WHERE video_id = $1 AND user_id = $2`,
        [videoId, userId]
      );
    }

    const likesRes = await query(
      `SELECT COUNT(*) FROM pitchpoint_video_likes WHERE video_id = $1`,
      [videoId]
    );

    res.json({
      likes: parseInt(likesRes.rows[0].count, 10),
      likedByUser: liked,
    });
  })
);

// POST /api/videos/:id/follow - toggle follow
app.post(
  "/api/videos/:id/follow",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const videoId = parseInt(req.params.id);
    const userId = req.user?.userId;
    const { followed } = req.body;

    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    if (typeof followed !== "boolean") {
      res.status(400).json({ error: "followed must be boolean" });
      return;
    }

    if (followed) {
      await query(
        `INSERT INTO pitchpoint_video_follows (video_id, user_id, followed_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (video_id, user_id) DO NOTHING`,
        [videoId, userId]
      );
    } else {
      await query(
        `DELETE FROM pitchpoint_video_follows WHERE video_id = $1 AND user_id = $2`,
        [videoId, userId]
      );
    }

    const followsRes = await query(
      `SELECT COUNT(*) FROM pitchpoint_video_follows WHERE video_id = $1`,
      [videoId]
    );

    res.json({
      follows: parseInt(followsRes.rows[0].count, 10),
      followedByUser: followed,
    });
  })
);

// POST /api/videos/:id/share - register share (increment count)
app.post(
  "/api/videos/:id/share",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const videoId = parseInt(req.params.id);
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    await query(
      `UPDATE pitchpoint_videos SET share_count = COALESCE(share_count, 0) + 1, updated_at = NOW() WHERE id = $1`,
      [videoId]
    );

    const sharesRes = await query(
      `SELECT COALESCE(share_count, 0) AS shares FROM pitchpoint_videos WHERE id = $1`,
      [videoId]
    );

    res.json({ shares: sharesRes.rows[0].shares });
  })
);


app.post(
  "/api/upload-video",
  authenticateToken,
  uploadMemory.single("file"),
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    const streamUpload = () => {
      return new Promise<{ secure_url: string }>((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            resource_type: "video",
            folder: "ypropel-videos",
          },
          (error, result) => {
            if (error || !result) {
              reject(error || new Error("Upload failed"));
            } else {
              resolve(result);
            }
          }
        );

        // Here add non-null assertion to assure TypeScript req.file is defined
        stream.end(req.file!.buffer);
      });
    };

    try {
      const uploadResult = await streamUpload();
      res.json({ videoUrl: uploadResult.secure_url });
    } catch (error) {
      console.error("Cloudinary upload error:", error);
      res.status(500).json({ error: "Failed to upload video" });
    }
  })
);
// DELETE /api/videos/:id - delete a video if owned by the authenticated user
app.delete(
  "/api/videos/:id",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const videoId = parseInt(req.params.id);
    //const userId = (req as any).user.id;
const userId = req.user?.userId;
    // Verify video exists and is owned by user
    const videoRes = await query("SELECT user_id FROM pitchpoint_videos WHERE id = $1", [videoId]);
    if (videoRes.rowCount === 0) {
      return res.status(404).json({ error: "Video not found" });
    }
    if (videoRes.rows[0].user_id !== userId) {
      return res.status(403).json({ error: "Not authorized to delete this video" });
    }

    // Delete video
    await query("DELETE FROM pitchpoint_videos WHERE id = $1", [videoId]);

    res.json({ success: true });
  })
);


//-------------------Universities ---------------------------------------
//------- get universities list to public 
app.get("/api/universities", async (req, res) => {
  try {
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;
    const state = req.query.state as string;

    let baseQuery = `FROM universities WHERE country='United States'`;
    const queryParams: any[] = [];

    if (state && state !== "") {
      queryParams.push(state);
      baseQuery += ` AND state = $${queryParams.length}`;
    }

    // Get total count
    const countResult = await query(`SELECT COUNT(*) ${baseQuery}`, queryParams);
    const totalCount = parseInt(countResult.rows[0].count, 10);

    // Get current page results
    queryParams.push(limit);
    queryParams.push(offset);
    const dataResult = await query(
      `SELECT id, title, website, description, country, state, city ${baseQuery} ORDER BY state LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`,
      queryParams
    );

    res.json({ totalCount, universities: dataResult.rows });
  } catch (error) {
    console.error("Error fetching universities:", error);
    res.status(500).json({ error: "Failed to fetch universities" });
  }
});
//-- Create routes to search universities by name & description
app.get("/api/universities/search", async (req, res) => {
  console.log("Search universities route hit");
  try {
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;
    const state = req.query.state as string | undefined;
    const name = (req.query.name as string | undefined)?.trim();
    const knownFor = (req.query.known_for as string | undefined)?.trim();

    let baseQuery = `
      SELECT id, title, website, description, country, state, city
      FROM universities
      WHERE 1=1
    `;

    const params: any[] = [];
    let paramIndex = 1;

    if (state && state !== "") {
      baseQuery += ` AND state = $${paramIndex++}`;
      params.push(state);
    }
    if (name && name !== "") {
      baseQuery += ` AND LOWER(title) LIKE LOWER($${paramIndex++})`;
      params.push(`%${name}%`);
    }
    if (knownFor && knownFor !== "") {
      baseQuery += ` AND LOWER(description) LIKE LOWER($${paramIndex++})`;
      params.push(`%${knownFor}%`);
    }

    // Count total matching rows for pagination
    const countQuery = `SELECT COUNT(*) FROM (${baseQuery}) AS sub`;
    const countResult = await pool.query(countQuery, params);
    const totalCount = parseInt(countResult.rows[0].count, 10);

    baseQuery += ` ORDER BY title ASC LIMIT $${paramIndex++} OFFSET $${paramIndex++}`;
    params.push(limit, offset);

    const dataResult = await pool.query(baseQuery, params);

    res.json({
      totalCount,
      universities: dataResult.rows,
    });
  } catch (error) {
    console.error("Error fetching universities (search):", error);
    res.status(500).json({ error: "Internal server error" });
  }
});



//----------------------------

//-------------------trade schools ---------------------------------------
// get schools list to public 

// GET /trade-schools/states - get distinct states
app.get(
  "/trade-schools/states",
  asyncHandler(async (req: Request, res: Response) => {
    const result = await query("SELECT DISTINCT state FROM trade_schools ORDER BY state ASC");
    const states = result.rows.map((row) => row.state);
    res.json(states);
  })
);

// GET /trade-schools - paginated list with optional state filter
app.get(
  "/trade-schools",
  asyncHandler(async (req: Request, res: Response) => {
    const { state, page = "1", limit = "20" } = req.query;

    const pageNum = parseInt(page as string);
    const limitNum = parseInt(limit as string);
    const offset = (pageNum - 1) * limitNum;

    let baseQuery = "SELECT * FROM trade_schools";
    const params: any[] = [];
    let whereClause = "";

    if (state) {
      params.push(state);
      whereClause = ` WHERE state = $${params.length}`;
    }

    const paginatedQuery = `${baseQuery}${whereClause} ORDER BY title ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limitNum, offset);

    const result = await query(paginatedQuery, params);

    const countQuery = `SELECT COUNT(*) FROM trade_schools${whereClause}`;
    const countResult = await query(countQuery, state ? [state] : []);

    res.json({
      tradeSchools: result.rows,
      total: parseInt(countResult.rows[0].count, 10),
      page: pageNum,
      limit: limitNum,
    });
  })
);

//-------music schools----------

// GET /music-majors — fetch all music majors
app.get('/music-majors', asyncHandler(async (req, res) => {
  const result = await query(`
    SELECT id, title, description, top_universities, cover_photo_url 
    FROM music_majors
    ORDER BY title ASC
  `);
  res.json(result.rows);
}));

//----------------Pre-college summer programs---------------
//---------return all summer programs to the frontend:-----
app.get("/summer-programs", async (req: Request, res: Response) => {
  try {
    const result = await query("SELECT * FROM pre_college_summer_programs ORDER BY created_at DESC");
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching summer programs:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});
//-------------Create Freelance page Routes----------
//---Allow members to post freelance service
app.post(
  "/freelance-services",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    const {
      name,
      description,
      about,
      service_type,
      other_service,  // New field added here
      state,
      city,
      location,
      rate,
      email,
      website,
      gallery,
    } = req.body;

    if (!name) return res.status(400).json({ error: "Service name is required" });

    // ⭐ Posting a freelance service is a Student Premium feature (browsing stays free)
    const premRes = await query("SELECT is_premium, is_admin FROM users WHERE id = $1", [userId]);
    const canPost = premRes.rows[0]?.is_premium === true || premRes.rows[0]?.is_admin === true;
    if (!canPost) {
      return res.status(402).json({
        code: "PREMIUM_REQUIRED",
        error: "Posting your freelance service is part of Student Premium.",
      });
    }

    const galleryJson = gallery ? JSON.stringify(gallery) : null;

    const result = await query(
      `INSERT INTO freelance_services
      (member_id, name, description, about, service_type, other_service, state, city, rate, email, website, gallery)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      RETURNING *`,
      [userId, name, description, about, service_type, other_service, state, city, rate, email, website, galleryJson]
    );

    res.status(201).json(result.rows[0]);
  })
);

//-------------Get All Freelance Services (public)-----------------
app.get(
  "/freelance-services",
  asyncHandler(async (_req: Request, res: Response) => {
    const result = await query(
      `SELECT fs.id, fs.member_id, fs.name, fs.description, fs.about, fs.service_type, fs.other_service, fs.state, fs.city, fs.rate, fs.email, fs.website, fs.gallery, fs.created_at, fs.updated_at,
              u.photo_url AS profile_photo
       FROM freelance_services fs
       LEFT JOIN users u ON fs.member_id = u.id
       ORDER BY fs.created_at DESC`
    );

    const services = result.rows.map((r) => ({
      ...r,
      gallery: r.gallery ? JSON.parse(r.gallery) : [],
    }));

    res.json(services);
  })
);

//--------get services dropdown list
app.get(
  "/service-types",
  asyncHandler(async (_req: Request, res: Response) => {
    const result = await query("SELECT id, name FROM service_types ORDER BY name");
    res.json(result.rows);
  })
);

//--------Get Current User's Freelance Services so users can handle thier own listing----------------
app.get(
  "/freelance-services/mine",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;

    const result = await query(
      `SELECT fs.*, u.photo_url AS profile_photo
       FROM freelance_services fs
       JOIN users u ON fs.member_id = u.id
       WHERE fs.member_id = $1
       ORDER BY fs.created_at DESC`,
      [userId]
    );

    const services = result.rows.map((r) => ({
      ...r,
      gallery: r.gallery ? JSON.parse(r.gallery) : [],
    }));

    res.json(services);
  })
);


//-------------Update Freelance Service (owner only)-----------------
//------------- Update Freelance Service (owner only) -------------
app.put(
  "/freelance-services/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    const isAdmin = req.user?.isAdmin;

    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid service ID" });

    // Verify ownership or admin
    const serviceResult = await query("SELECT * FROM freelance_services WHERE id = $1", [id]);
    if (serviceResult.rows.length === 0) return res.status(404).json({ error: "Service not found" });

    if (serviceResult.rows[0].member_id !== userId && !isAdmin) {
      return res.status(403).json({ error: "Forbidden: Not your service" });
    }

    const {
      name,
      description,
      about,
      service_type,
      other_service, // New field added here
      state,
      city,
      location,
      rate,
      email,
      website,
      gallery,
    } = req.body;

    if (!name) return res.status(400).json({ error: "Service name is required" });

    const galleryJson = gallery ? JSON.stringify(gallery) : null;

    await query(
      `UPDATE freelance_services SET
        name=$1,
        description=$2,
        about=$3,
        service_type=$4,
        other_service=$5,
        state=$6,
        city=$7,
        location=$8,
        rate=$9,
        email=$10,
        website=$11,
        gallery=$12,
        updated_at=NOW()
      WHERE id=$13`,
      [
        name,
        description,
        about,
        service_type,
        other_service,
        state,
        city,
        location,
        rate,
        email,
        website,
        galleryJson,
        id,
      ]
    );

    res.json({ message: "Service updated successfully" });
  })
);

//------------- Delete Freelance Service (owner only) -------------
app.delete(
  "/freelance-services/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    const isAdmin = req.user?.isAdmin;

    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid service ID" });

    // Verify ownership or admin
    const serviceResult = await query("SELECT * FROM freelance_services WHERE id = $1", [id]);
    if (serviceResult.rows.length === 0) return res.status(404).json({ error: "Service not found" });

    if (serviceResult.rows[0].member_id !== userId && !isAdmin) {
      return res.status(403).json({ error: "Forbidden: Not your service" });
    }

    await query("DELETE FROM freelance_services WHERE id = $1", [id]);

    res.json({ message: "Service deleted successfully" });
  })
);

//-----------Upload resume Page routes---------------
app.post(
  "/members/resumes",
  authenticateToken,
  uploadMemory.single("resume"),
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    if (!req.file) {
      return res.status(400).json({ error: "Resume file is required" });
    }

    try {
      // Convert buffer to base64 string with data URI prefix
      const base64Str = `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`;

      // Upload to Cloudinary as raw resource using base64 string
      const uploadResult = await cloudinary.uploader.upload(base64Str, {
        resource_type: "raw",
        folder: "ypropel/resumes",
      });

      //--- save reusme also in users table in resume field
      // Update user's resume URL in users table
          await query(
            `UPDATE users SET resume_url = $1 WHERE id = $2`,
             [uploadResult.secure_url, userId]
            );
      // Optional "Let employers see my resume" choice sent with the upload
      const visRaw = (req.body?.visible_to_employers ?? "").toString().toLowerCase();
      if (visRaw === "true" || visRaw === "false") {
        await query(`UPDATE users SET resume_visible_to_employers = $1 WHERE id = $2`, [
          visRaw === "true",
          userId,
        ]);
      }
//-----------

      // Fetch user profile
      const userProfileRes = await query(
        `SELECT name, email, title, university, major, experience_level, skills, company, courses_completed, country, birthdate, volunteering_work, projects_completed FROM users WHERE id = $1`,
        [userId]
      );

      if (userProfileRes.rows.length === 0) {
        return res.status(404).json({ error: "User profile not found" });
      }

      const profile = userProfileRes.rows[0];

      // Insert resume record in DB
      const insertResult = await query(
        `INSERT INTO members_resumes (
          member_id, resume_url, file_name, file_size, member_name, member_email,
          member_title, member_university, member_major, member_experience_level,
          member_skills, member_company, member_courses_completed, member_country,
          member_birthdate, member_volunteering_work, member_projects_completed
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10,
          $11, $12, $13, $14,
          $15, $16, $17
        ) RETURNING *`,
        [
          userId,
          uploadResult.secure_url,
          req.file.originalname,
          req.file.size,
          profile.name,
          profile.email,
          profile.title,
          profile.university,
          profile.major,
          profile.experience_level,
          profile.skills,
          profile.company,
          profile.courses_completed,
          profile.country,
          profile.birthdate,
          profile.volunteering_work,
          profile.projects_completed,
        ]
      );

      res.status(201).json(insertResult.rows[0]);
    } catch (error) {
      console.error("Upload resume error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  })
);
//-------display user's resumes 
// GET /members/resumes - get all resumes for logged-in user
app.get(
  "/members/resumes",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const result = await query(
      `SELECT id, resume_url, file_name, file_size, created_at
       FROM members_resumes
       WHERE member_id = $1
       ORDER BY created_at DESC`,
      [userId]
    );

    res.json(result.rows);
  })
);
//-------Delete user's resumes
// DELETE /members/resumes/:id - delete a resume by ID
app.delete(
  "/members/resumes/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    const resumeId = parseInt(req.params.id, 10);

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (isNaN(resumeId)) return res.status(400).json({ error: "Invalid resume ID" });

    // Verify resume ownership
    const resumeRes = await query(
      `SELECT member_id FROM members_resumes WHERE id = $1`,
      [resumeId]
    );
    if (resumeRes.rows.length === 0) {
      return res.status(404).json({ error: "Resume not found" });
    }
    if (resumeRes.rows[0].member_id !== userId) {
      return res.status(403).json({ error: "Forbidden" });
    }

    // Delete resume record
    await query(`DELETE FROM members_resumes WHERE id = $1`, [resumeId]);

    // Keep the profile resume pointing at the newest remaining resume (or none)
    const latestRes = await query(
      `SELECT resume_url FROM members_resumes WHERE member_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );
    await query(`UPDATE users SET resume_url = $1 WHERE id = $2`, [
      latestRes.rows[0]?.resume_url || null,
      userId,
    ]);
    res.json({ message: "Resume deleted successfully" });
  })
);


//------- Employer Resume Database + premium "View Resume" ----------
// Members choose whether employers can see their resume
// (users.resume_visible_to_employers). Only premium company accounts
// (is_company_premium) and admins can open resumes.
query(
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS resume_visible_to_employers BOOLEAN DEFAULT FALSE`
).catch((err: any) => console.error("resume_visible_to_employers column check failed:", err));

async function isPremiumEmployer(req: Request): Promise<boolean> {
  if (req.user?.isAdmin) return true;
  const userId = req.user?.userId;
  if (!userId) return false;
  const r = await query(`SELECT is_company_premium, is_admin FROM users WHERE id = $1`, [userId]);
  return r.rows[0]?.is_company_premium === true || r.rows[0]?.is_admin === true;
}

// Member: read my resume + visibility setting (used on the profile page)
app.get(
  "/members/my-resume",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    const u = await query(
      `SELECT resume_url, COALESCE(resume_visible_to_employers, FALSE) AS resume_visible_to_employers
       FROM users WHERE id = $1`,
      [userId]
    );
    const latest = await query(
      `SELECT id, file_name, created_at FROM members_resumes
       WHERE member_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );
    res.json({
      resume_url: u.rows[0]?.resume_url || null,
      resume_visible_to_employers: u.rows[0]?.resume_visible_to_employers === true,
      latest: latest.rows[0] || null,
    });
  })
);

// Member: turn "Let employers see my resume" on/off
app.put(
  "/members/resume-visibility",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    const visible = req.body?.visible === true;
    await query(`UPDATE users SET resume_visible_to_employers = $1 WHERE id = $2`, [visible, userId]);
    res.json({ resume_visible_to_employers: visible });
  })
);

// Premium employers: open one member's resume (members page "View Resume")
app.get(
  "/members/:id/resume",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const memberId = parseInt(req.params.id, 10);
    if (isNaN(memberId)) return res.status(400).json({ error: "Invalid member ID" });

    const isSelf = req.user?.userId === memberId;
    if (!isSelf && !(await isPremiumEmployer(req))) {
      return res.status(403).json({
        code: "COMPANY_PREMIUM_REQUIRED",
        error: "Viewing member resumes is a premium feature for companies.",
      });
    }

    const r = await query(
      `SELECT resume_url, COALESCE(resume_visible_to_employers, FALSE) AS visible
       FROM users WHERE id = $1`,
      [memberId]
    );
    const row = r.rows[0];
    if (!row || !row.resume_url || (!isSelf && !row.visible && !req.user?.isAdmin)) {
      return res.status(404).json({ error: "This member has not shared a resume." });
    }
    res.json({ resume_url: row.resume_url });
  })
);

// Premium employers: the resume database (list of members who shared a resume)
app.get(
  "/employer/resume-database",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const countRes = await query(
      `SELECT COUNT(*)::int AS total FROM users
       WHERE resume_url IS NOT NULL AND resume_url <> ''
         AND resume_visible_to_employers IS TRUE`
    );
    const total = countRes.rows[0]?.total ?? 0;

    if (!(await isPremiumEmployer(req))) {
      return res.status(403).json({
        code: "COMPANY_PREMIUM_REQUIRED",
        error: "The resume database is available on the premium company plan.",
        total,
      });
    }

    const result = await query(
      `SELECT u.id, u.name, u.email, u.title, u.university, u.graduation_year, u.major, u.major_other,
              u.experience_level, u.skills, u.country, u.state, u.city, u.photo_url,
              u.target_roles, u.target_role_other, u.open_to_opportunities, u.resume_url,
              (SELECT MAX(mr.created_at) FROM members_resumes mr WHERE mr.member_id = u.id) AS resume_uploaded_at
       FROM users u
       WHERE u.resume_url IS NOT NULL AND u.resume_url <> ''
         AND u.resume_visible_to_employers IS TRUE
       ORDER BY resume_uploaded_at DESC NULLS LAST, u.id DESC`
    );
    res.json({ total, candidates: result.rows });
  })
);
//------- End Employer Resume Database ----------

//---------------HERE Starts Admin backend functions----------
//----------------------------------------------------------------------------------
//-------AdminNews Delete Route--- Delete news and updates news

app.delete("/admin/news/:id", authenticateToken, asyncHandler(async (req, res) => {
  // Check admin rights via req.user.isAdmin, no need to decode JWT again
  console.log("req.user in DELETE:", req.user);
  if (!req.user?.isAdmin) {
    return res.status(403).json({ error: "Access denied. Admins only." });
  }

  const newsId = parseInt(req.params.id);
  if (isNaN(newsId)) {
    return res.status(400).json({ error: "Invalid news ID" });
  }

  await query("DELETE FROM news WHERE id = $1", [newsId]);
  res.json({ message: "News item deleted successfully" });
}));



//------------Pre college summer programs Admin routes------------
//----Add pre-college-summer program by Admin---
// Admin-only: Add a new summer program

app.post("/admin/summer-programs", async (req: Request, res: Response) => {
  const {
    title,
    description,
    cover_photo_url,
    program_type,
    is_paid,
    price,
    location,
    program_url, // ✅ Add this line
  } = req.body;

  try {
    console.log("Backend received:", {
  title,
  cover_photo_url,
});

   await query(
  `
  INSERT INTO pre_college_summer_programs
  (title, description, program_type, cover_photo_url, is_paid, price, location, program_url)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `,
  [title, description, program_type, cover_photo_url, is_paid, price, location, program_url]
);

    res.status(201).json({ message: "Program added successfully" });
  } catch (err) {
    console.error("Error adding program:", err);
    res.status(500).json({ error: "Server error" });
  }
});

//-------------Delete pre-college summer program by Admin------
app.delete(
  "/admin/summer-programs/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Access denied. Admins only." });
    }

    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid ID" });

    await query("DELETE FROM pre_college_summer_programs WHERE id = $1", [id]);

    res.json({ message: "Summer program deleted successfully" });
  })
);


//-----------------
//----- get precollege summer program category for the Admin drop down list
app.get("/program-types", async (req: Request, res: Response) => {
  try {
    const result = await query("SELECT * FROM program_types ORDER BY name ASC");
    res.json(result.rows);
  } catch (err) {
    console.error("Failed to fetch program types", err);
    res.status(500).json({ error: "Server error" });
  }
});

//------------------------------
app.post ( 
  "/admin/program-types", 
  authenticateToken, asyncHandler (async (req: Request, res: Response)=>  { 
 
 
  const { name } = req.body;

  if (!name || !name.trim()) {
    return res.status(400).json({ error: "Type name is required" });
  }

  try {
    const result = await query(
      "INSERT INTO program_types (name) VALUES ($1) RETURNING *",
      [name.trim()]
    );
    res.status(201).json(result.rows[0]);
  } catch (err: any) {
    if (err.code === "23505") {
      return res.status(400).json({ error: "This type already exists" });
    }
    console.error("Failed to add program type", err);
    res.status(500).json({ error: "Server error" });
  }
}));

//-------------Add job fair by Admin------------------
// ✅ POST /admin/job-fairs - Add a new job fair
app.post(
  "/admin/job-fairs",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const {
      title,
      description,
      is_virtual,
      location_state,
      location_city,
      location,
      start_datetime,
      website,
      cover_photo_url,
    } = req.body;

    const isVirtualFair =
      Boolean(is_virtual) ||
      (typeof location === "string" && location.trim().toLowerCase() === "virtual");

    const finalLocation = isVirtualFair
      ? "Virtual"
      : `${location_state} - ${location_city}`;

    if (
      !title ||
      !start_datetime ||
      !cover_photo_url ||
      (!isVirtualFair && (!location_state || !location_city))
    ) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    try {
      const result = await query(
        `
        INSERT INTO job_fairs
        (title, description, location, start_datetime, website, cover_image_url)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
        `,
        [title, description, finalLocation, start_datetime, website, cover_photo_url]
      );

      res.status(201).json(result.rows[0]);
    } catch (err) {
      console.error("❌ Failed to add job fair:", err);
      res.status(500).json({ error: "Server error" });
    }
  })
);
//----------------------------------------------
// ✅ GET /job-fairs - Public route
app.get("/job-fairs", async (req: Request, res: Response) => {
  try {
    const result = await query(
      "SELECT * FROM job_fairs ORDER BY start_datetime DESC"
    );
    res.json(result.rows);
  } catch (err) {
    console.error("Failed to fetch job fairs:", err);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/us-states", async (req: Request, res: Response) => {
  try {
    const result = await query("SELECT name, abbreviation FROM us_states ORDER BY name ASC");
    // Return an array of objects: { name, abbreviation }
    res.json(result.rows);
  } catch (err) {
    console.error("Failed to fetch states:", err);
    res.status(500).json({ error: "Server error" });
  }
});


//----------Get job-fair cities for the selected states to display on the dropdown-----
app.get(
  "/us-cities",
  asyncHandler(async (req: Request, res: Response) => {
    const stateAbbreviation = (req.query.state as string)?.trim().toUpperCase();

    if (!stateAbbreviation) {
      return res.status(400).json({ error: "Missing or invalid state abbreviation" });
    }

    // Get the ID of the state by abbreviation
    const stateResult = await query(
      "SELECT id FROM us_states WHERE abbreviation = $1",
      [stateAbbreviation]
    );

    if (stateResult.rows.length === 0) {
      return res.status(404).json({ error: "State not found" });
    }

    const stateId = stateResult.rows[0].id;

    // Get cities with that state_id
    const cityResult = await query(
      "SELECT name FROM us_cities WHERE state_id = $1 ORDER BY name ASC",
      [stateId]
    );

    const cities = cityResult.rows.map((row) => row.name);
    res.json(cities);
  })
);


//---------Get countries for drop downlist 
app.get("/countries", async (req: Request, res: Response) => {
  try {
    // Select distinct countries from the us_states table (or us_cities)
    const result = await query("SELECT DISTINCT country FROM us_states ORDER BY country ASC");
    const countries = result.rows.map((r) => r.country);
    res.json(countries);
  } catch (err) {
    console.error("Failed to fetch countries:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// GET all mini courses (public, with optional category filter)
app.get(
  "/mini-courses",
  asyncHandler(async (req: Request, res: Response) => {
    const { category } = req.query;
    let sql = "SELECT * FROM mini_courses";
    const params: any[] = [];

    if (category) {
      sql += " WHERE category = $1";
      params.push(category);
    }

    const result = await query(sql, params);
    // Course content links are for Premium members / buyers only (admins see everything)
    const rows = req.user?.isAdmin
      ? result.rows
      : result.rows.map(({ content_url, ...rest }: any) => rest);
    res.json(rows);
  })
);

// GET mini course by ID (public)
app.get(
  "/mini-courses/:id",
  asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid course ID" });

    const result = await query("SELECT * FROM mini_courses WHERE id = $1", [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Course not found" });
    }

    // Only Premium members, admins, or members who bought this course get the content
    if (!req.user?.userId) {
      return res.status(401).json({ error: "Please log in to access this course." });
    }
    const allowed = await canAccessMiniCourse(req.user.userId, !!req.user.isAdmin, id);
    if (!allowed) {
      return res.status(402).json({ code: "PREMIUM_REQUIRED", error: "This course is part of Student Premium." });
    }

    res.json(result.rows[0]);
  })
);

// POST create a new mini course (admin only)
app.post(
  "/mini-courses",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admins only" });

    const {
      title,
      description,
      brief,               // <-- added here
      author_id,
      price,
      category,
      duration,
      content_url,
      cover_photo_url,
    } = req.body;

    if (!title) return res.status(400).json({ error: "Title is required" });

    const sql = `
      INSERT INTO mini_courses
      (title, description, brief, author_id, price, category, duration, content_url, cover_photo_url)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *;
    `;

    const values = [
      title,
      description || null,
      brief || null,        // <-- added here
      author_id || null,
      price || null,
      category || null,
      duration || null,
      content_url || null,
      cover_photo_url || null,
    ];

    const result = await query(sql, values);
    res.status(201).json(result.rows[0]);
  })
);

// PUT update a mini course (admin only)
app.put(
  "/mini-courses/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admins only" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid course ID" });

    const existing = await query("SELECT * FROM mini_courses WHERE id = $1", [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: "Course not found" });
    }

    const {
      title,
      description,
      brief,               // <-- added here
      author_id,
      price,
      category,
      duration,
      content_url,
      cover_photo_url,
    } = req.body;

    const sql = `
      UPDATE mini_courses SET
        title = $1,
        description = $2,
        brief = $3,          -- <-- added here
        author_id = $4,
        price = $5,
        category = $6,
        duration = $7,
        content_url = $8,
        cover_photo_url = $9
      WHERE id = $10
      RETURNING *;
    `;

    const values = [
      title || existing.rows[0].title,
      description || existing.rows[0].description,
      brief || existing.rows[0].brief,         // <-- added here
      author_id || existing.rows[0].author_id,
      price || existing.rows[0].price,
      category || existing.rows[0].category,
      duration || existing.rows[0].duration,
      content_url || existing.rows[0].content_url,
      cover_photo_url || existing.rows[0].cover_photo_url,
      id,
    ];

    const result = await query(sql, values);
    res.json(result.rows[0]);
  })
);

// DELETE a mini course (admin only)
app.delete(
  "/mini-courses/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admins only" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid course ID" });

    const existing = await query("SELECT * FROM mini_courses WHERE id = $1", [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: "Course not found" });
    }

    await query("DELETE FROM mini_courses WHERE id = $1", [id]);
    res.json({ message: "Course deleted successfully" });
  })
);



//-----------------Jobs-------------------
//---get jobs inside pillars
async function resolvePillarSlugForCategory(
  categoryName?: string | null
): Promise<string | null> {
  if (!categoryName || !categoryName.trim()) return null;
  const catRes = await query(
    `SELECT pillar_slug
     FROM job_categories
     WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
     LIMIT 1`,
    [categoryName]
  );
  return catRes.rows[0]?.pillar_slug ?? null;
}
//-----------Job positng for Admin----------
//------------------
//------- Get all job categories (optionally filtered by pillar_slug)
app.get(
  "/job-categories",
  asyncHandler(async (req: Request, res: Response) => {
    const pillarSlug =
      typeof req.query.pillar_slug === "string" && req.query.pillar_slug.trim()
        ? req.query.pillar_slug.trim()
        : null;

    const result = pillarSlug
      ? await query(
          `SELECT jc.id,
                  jc.name,
                  jc.pillar_slug,
                  pp.label AS pillar_label,
                  pp.short_label AS pillar_short_label
           FROM job_categories jc
           LEFT JOIN pipeline_pillars pp ON pp.slug = jc.pillar_slug
           WHERE jc.pillar_slug = $1
           ORDER BY jc.name ASC`,
          [pillarSlug]
        )
      : await query(
          `SELECT jc.id,
                  jc.name,
                  jc.pillar_slug,
                  pp.label AS pillar_label,
                  pp.short_label AS pillar_short_label
           FROM job_categories jc
           LEFT JOIN pipeline_pillars pp ON pp.slug = jc.pillar_slug
           ORDER BY jc.name ASC`
        );

    res.json(result.rows);
  })
);
// Add new job category to the job category dropdown list from Admin frontend
app.post(
  "/admin/job-categories",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admins only" });
    
    const { name, pillar_slug } = req.body;
    if (!name || name.trim() === "") {
      return res.status(400).json({ error: "Category name is required" });
    }
    if (typeof pillar_slug !== "string" || !pillar_slug.trim()) {
      return res.status(400).json({ error: "Pillar selection is required" });
    }

    try {
      const result = await query(
        "INSERT INTO job_categories (name, pillar_slug) VALUES ($1, $2) RETURNING id, name, pillar_slug",
        [name.trim(), pillar_slug.trim()]
      );
      res.status(201).json(result.rows[0]);
    } catch (error: any) {
      if (error.code === "23505") {
        return res.status(409).json({ error: "Category already exists" });
      }
      if (error.code === "23503") {
        return res.status(400).json({ error: "Invalid pillar selected" });
      }
      throw error;
    }
  })
);

//--- delete job category from the admin job category drop down list
app.delete(
  "/admin/job-categories/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const { id } = req.params;

    // Optionally check if category is in use before deletion

    const result = await query("DELETE FROM job_categories WHERE id = $1 RETURNING *", [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Category not found" });
    }

    res.json({ message: "Category deleted successfully" });
  })
);

//------------------

// Create job posting (admin only)
const ALLOWED_LOCATIONS = ["Remote", "Onsite", "Hybrid"];
//-- Category drop down to allow multiple select
function normalizeCategoriesInput(
  categoriesInput: unknown,
  legacyCategoryInput: unknown
): string[] {
  const list: string[] = [];

  const pushItem = (val: unknown) => {
    if (typeof val !== "string") return;
    for (const part of val.split(",")) {
      const clean = part.trim();
      if (
        clean &&
        !list.some((existing) => existing.toLowerCase() === clean.toLowerCase())
      ) {
        list.push(clean);
      }
    }
  };

  if (Array.isArray(categoriesInput)) {
    categoriesInput.forEach(pushItem);
  } else if (typeof categoriesInput === "string") {
    try {
      const parsed = JSON.parse(categoriesInput);
      if (Array.isArray(parsed)) parsed.forEach(pushItem);
      else pushItem(categoriesInput);
    } catch {
      pushItem(categoriesInput);
    }
  }

  if (list.length === 0) {
    pushItem(legacyCategoryInput);
  }

  return list;
}
//----------
app.post(
  "/admin/jobs",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const {
      title,
      description,
      category,
      categories,
      company,
      location,
      requirements,
      apply_url,
      salary,
      is_active,
      expires_at,
      job_type,
      country,
      state,
      city,
    } = req.body;

    const posted_by = req.user.userId;

    if (location && !ALLOWED_LOCATIONS.includes(location)) {
      return res
        .status(400)
        .json({ error: "Invalid location value. Allowed: Remote, Onsite, Hybrid" });
    }

    const categoriesArr = normalizeCategoriesInput(categories, category);
    const primaryCategory = categoriesArr[0] || null;

    // Convert empty or whitespace-only expires_at to null
    const expiresAtValue = expires_at && expires_at.trim() !== "" ? expires_at : null;

    const result = await query(
      `INSERT INTO jobs
        (title, description, category, categories, company, location, requirements, apply_url, salary, posted_by, posted_at, is_active, expires_at, job_type, country, state, city)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CURRENT_TIMESTAMP,$11,$12,$13,$14,$15,$16)
       RETURNING *`,
      [
        title,
        description,
        primaryCategory,
        categoriesArr,
        company,
        location,
        requirements,
        apply_url,
        salary,
        posted_by,
        is_active ?? true,
        expiresAtValue,
        job_type || "entry_level",
        country,
        state,
        city,
      ]
    );

    res.status(201).json(result.rows[0]);
  })
);

// Admin: Get all jobs (admin only)
app.get(
  "/admin/jobs",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const result = await query(
      "SELECT * FROM jobs ORDER BY posted_at DESC"
    );

    res.json(result.rows);
  })
);
//---- edit job post by Admin only
app.put(
  "/admin/jobs/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const { id } = req.params;
    const {
      title,
      description,
      category,
      categories,
      company,
      location,
      requirements,
      apply_url,
      salary,
      is_active,
      expires_at,
      job_type,
      country,
      state,
      city,
    } = req.body;

    if (location && !ALLOWED_LOCATIONS.includes(location)) {
      return res
        .status(400)
        .json({ error: "Invalid location value. Allowed: Remote, Onsite, Hybrid" });
    }

    const categoriesArr = normalizeCategoriesInput(categories, category);
    const primaryCategory = categoriesArr[0] || null;

    // Convert empty or whitespace-only expires_at to null
    const expiresAtValue = expires_at && expires_at.trim() !== "" ? expires_at : null;

    const result = await query(
      `UPDATE jobs SET
        title=$1,
        description=$2,
        category=$3,
        categories=$4,
        company=$5,
        location=$6,
        requirements=$7,
        apply_url=$8,
        salary=$9,
        is_active=$10,
        expires_at=$11,
        job_type=$12,
        country=$13,
        state=$14,
        city=$15
      WHERE id=$16
      RETURNING *`,
      [
        title,
        description,
        primaryCategory,
        categoriesArr,
        company,
        location,
        requirements,
        apply_url,
        salary,
        is_active,
        expiresAtValue,
        job_type,
        country,
        state,
        city,
        id,
      ]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Job not found" });
    }

    res.json(result.rows[0]);
  })
);


// Delete job posting (admin only)
app.delete(
  "/admin/jobs/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const { id } = req.params;

    const result = await query("DELETE FROM jobs WHERE id=$1 RETURNING *", [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Job not found" });
    }

    res.json({ message: "Job deleted successfully" });
  })
);

//==================== Admin upload CSV file to add jobs ==================
//------------------------- Admin only --------------------------------
// ================== Admin CSV Import: Indeed/Apify ===================
const uploadCsv = multer({ storage: multer.memoryStorage() });
function sha1(s: string) {
  return crypto.createHash("sha1").update(s).digest("hex");
}

// Very simple category guesser from title.
function categorizeTitle(title: string): string {
  const t = (title || "").toLowerCase();
  if (t.includes("software") || t.includes("developer") || t.includes("engineer")) return "Software Engineering";
  if (t.includes("data") && (t.includes("analyst") || t.includes("science"))) return "Data / Analytics";
  if (t.includes("marketing") || t.includes("growth") || t.includes("brand")) return "Marketing";
  if (t.includes("social media") || t.includes("content")) return "Social Media";
  if (t.includes("finance") || t.includes("accounting")) return "Finance";
  if (t.includes("sales") || t.includes("business development")) return "Sales";
  if (t.includes("product manager") || t.includes("product management")) return "Product Management";
  if (t.includes("design") || t.includes("ux") || t.includes("ui")) return "Design";
  if (t.includes("hr") || t.includes("recruit")) return "HR / Recruiting";
  if (t.includes("biology") || t.includes("lab") || t.includes("research")) return "Research";
  if (t.includes("intern")) return "Internship";
  return "General";
}

// Split "City, ST, Country" or similar
function splitLocation(raw: string) {
  const val = (raw || "").trim();
  if (!val) return { city: null, state: null, country: null, label: "" };
  if (/^remote$/i.test(val)) return { city: null, state: null, country: "Remote", label: "Remote" };

  const parts = val.split(",").map((p) => p.trim()).filter(Boolean);
  let city: string | null = null;
  let state: string | null = null;
  let country: string | null = null;

  if (parts.length === 3) {
    [city, state, country] = parts;
  } else if (parts.length === 2) {
    [city, state] = parts;
    if (!/^[A-Za-z]{2}$/.test(state)) {
      country = state;
      state = null;
    } else {
      country = "United States";
    }
  } else if (parts.length === 1) {
    country = parts[0];
  }

  return { city, state, country, label: val };
}

// Ensure company exists
async function getOrCreateCompanyByName(name: string, ownerUserId: number | null) {
  const nm = (name || "").trim();
  if (!nm) return { id: null as any, name: null as any };

  const existing = await query(
    `SELECT id, name FROM companies WHERE LOWER(name) = LOWER($1) LIMIT 1`,
    [nm]
  );
  if (existing?.rows?.length) return existing.rows[0];

  const ins = await query(
    `INSERT INTO companies (name, user_id, created_at) VALUES ($1, $2, NOW()) RETURNING id, name`,
    [nm, ownerUserId]
  );
  return ins.rows[0];
}

app.post(
  "/admin/import/indeed",
  authenticateToken,
  uploadCsv.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admins only" });
    if (!req.file) return res.status(400).json({ error: "CSV file is required (field name 'file')." });

    let rows: any[] = [];
    try {
      rows = parseCsv(req.file.buffer.toString("utf8"), {
        columns: true,
        skip_empty_lines: true,
        trim: true,
      });
    } catch (err) {
      console.error("CSV parse error:", err);
      return res.status(400).json({ error: "Invalid CSV format." });
    }

    console.log(`📄 Parsed ${rows.length} rows from CSV.`);
    if (rows[0]) {
      console.log("🔎 First row keys:", Object.keys(rows[0]));
      console.log("🔎 First row sample:", rows[0]);
    }

    let inserted = 0;
    let skippedExisting = 0;
    let failed = 0;
    const failReasons: Array<{ row: any; reason: string }> = [];

    let rowIndex = 0;
    for (const originalRow of rows) {
      rowIndex++;

      // 🔥 FIX: Remove BOM (﻿) from header keys
      const r: any = {};
      for (const [key, value] of Object.entries(originalRow)) {
        const cleanKey = key.replace(/^\uFEFF/, ""); // strip BOM
        r[cleanKey] = value;
      }

      try {
        const title = (r["positionName"] || r["title"] || "").toString().trim();
        const companyName = (r["company"] || "").toString().trim();
        const applyUrl = (r["externalApplyLink"] || r["apply_url"] || r["url"] || "").toString().trim();
        const internshipFlagRaw = (r["jobType/1"] ?? "").toString().toLowerCase();
        const locationRaw = (r["location"] || "").toString().trim();
        const salary = (r["salary"] || "").toString().trim();
        const postedAtRaw = (r["postedAt"] || "").toString().trim();
        const isExpiredRaw = (r["isExpired"] || "").toString().toLowerCase();

        console.log(`\n----- Row ${rowIndex} -----`);
        console.log("cleaned row:", r);
        console.log("derived fields:", {
          title,
          companyName,
          applyUrl,
          internshipFlagRaw,
          locationRaw,
          salary,
          postedAtRaw,
          isExpiredRaw,
        });

        // Required fields
        if (!title || !applyUrl) {
          console.log(`⏭️  Row ${rowIndex} FAILED: missing title or applyUrl`);
          failed++;
          failReasons.push({ row: r, reason: "Missing required title/applyUrl" });
          continue;
        }

        // dedupe logic
        const sourceJobId = sha1(`${title}::${companyName}::${applyUrl}`);
        const check = await query(
          `SELECT 1 FROM jobs WHERE source_job_id = $1 OR apply_url = $2 LIMIT 1`,
          [sourceJobId, applyUrl]
        );

        if (check?.rows?.length) {
          console.log(`⏭️  Row ${rowIndex} SKIPPED: duplicate job`);
          skippedExisting++;
          continue;
        }

        // detect job type
        let job_type: "internship" | "entry_level" | "hourly" = "entry_level";
        if (["true", "1", "yes", "internship"].includes(internshipFlagRaw)) job_type = "internship";
        const tLower = title.toLowerCase();
        if (job_type !== "internship") {
          if (tLower.includes("intern")) job_type = "internship";
          else if (tLower.includes("hourly")) job_type = "hourly";
        }

        // active/expired
        const is_active = !["true", "1", "yes"].includes(isExpiredRaw);

        // posted_at parsing
        let posted_at: Date = new Date();
        const tryDate = Date.parse(postedAtRaw);
        if (!Number.isNaN(tryDate)) posted_at = new Date(tryDate);

        // location split
        const { city, state, country, label } = splitLocation(locationRaw);
        const locationLabel = label || (job_type === "hourly" ? "Onsite" : "Remote");

        // category
        const category = categorizeTitle(title);
        const categoriesArr = category ? [category] : [];

        // ensure company
        const company = await getOrCreateCompanyByName(companyName, req.user.userId);
        const company_id = company?.id ?? null;

        console.log("🟢 Inserting job:", {
          title,
          companyName,
          applyUrl,
          job_type,
          posted_at,
          is_active,
        });

        await query(
          `INSERT INTO jobs
            (title, description, category, categories, company, location, requirements, apply_url,
             posted_by, posted_at, is_active, expires_at, salary, job_type,
             country, state, city, source_job_id, status, company_id, plan_type, is_featured)
           VALUES
            ($1, $2, $3, $4, $5, $6, $7, $8,
             $9, $10, $11, NOW() + INTERVAL '30 days', $12, $13,
             $14, $15, $16, $17, 'published', $18, 'free', FALSE)`,
          [
            title,
            r["description"] || r["full_description"] || null,
            category,
            categoriesArr,
            companyName || null,
            locationLabel,
            null, // requirements
            applyUrl,
            req.user!.userId,
            posted_at,
            is_active,
            salary || null,
            job_type,
            country || (locationLabel === "Remote" ? "United States" : null),
            state || null,
            city || null,
            sourceJobId,
            company_id,
          ]
        );
        
        inserted++;
        console.log(`✅ Row ${rowIndex}: INSERTED`);
      } catch (err: any) {
        console.error(`❌ Row ${rowIndex} import failed:`, err?.message || err);
        failed++;
        failReasons.push({ row: r, reason: err?.message || "unknown" });
      }
    }

    console.log(`\n=== IMPORT SUMMARY ===`);
    console.log("Inserted:", inserted);
    console.log("SkippedExisting:", skippedExisting);
    console.log("Failed:", failed);
    console.log("======================\n");

    return res.json({ success: true, inserted, skippedExisting, failed, total: rows.length, failReasons });
  })
);
// ================== end CSV Import ===================================

//======================================================================

//-------------- Public route get all job liting to users -------------------
app.get(
  "/jobs",
  asyncHandler(async (req: Request, res: Response) => {
    const { job_type, country, state, city, category } = req.query;

    let queryStr = `
      SELECT jobs.* 
      FROM jobs
      LEFT JOIN us_states ON jobs.state = us_states.abbreviation
      WHERE jobs.is_active = TRUE
    `;
    const params: any[] = [];

    if (job_type) {
      params.push(job_type);
      queryStr += ` AND jobs.job_type = $${params.length}`;
    }
    if (country) {
      params.push(country);
      queryStr += ` AND jobs.country = $${params.length}`;
    }
    if (state) {
      params.push(state); // for jobs.state
      params.push(state); // for us_states.name
      const stateParam1 = params.length - 1;
      const stateParam2 = params.length;
      queryStr += ` AND (jobs.state = $${stateParam1} OR LOWER(us_states.name) = LOWER($${stateParam2}))`;
    }
    if (city) {
      let cityStr = "";
      if (typeof city === "string") {
        cityStr = city.toLowerCase();
      }
      params.push(cityStr);
      queryStr += ` AND LOWER(jobs.city) = $${params.length}`;
    }
    if (category) {
      params.push(String(category).trim());
      const catParam = params.length;
      queryStr += ` AND (
        EXISTS (
          SELECT 1 FROM unnest(jobs.categories) AS c
          WHERE LOWER(TRIM(c)) = LOWER($${catParam})
        )
        OR LOWER(TRIM(COALESCE(jobs.category, ''))) = LOWER($${catParam})
      )`;
    }

    queryStr += " ORDER BY jobs.posted_at DESC";

    const result = await query(queryStr, params);
    res.json(result.rows);
  })
);
//--------get single job detials page
// ---- Public route: get ONE job by id
app.get(
  "/jobs/:id",
  asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: "Invalid job id" });
    }

    const sql = `
      SELECT jobs.*, us_states.name AS state_name
      FROM jobs
      LEFT JOIN us_states ON jobs.state = us_states.abbreviation
      WHERE jobs.is_active = TRUE AND jobs.id = $1
      LIMIT 1
    `;
    const result = await query(sql, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Job not found" });
    }
    return res.json(result.rows[0]);
  })
);
//------- Get all job categories for dropdown lists
app.get(
  "/job-categories",
  asyncHandler(async (req: Request, res: Response) => {
    const pillarSlug =
      typeof req.query.pillar_slug === "string" && req.query.pillar_slug.trim()
        ? req.query.pillar_slug.trim()
        : null;

    const result = pillarSlug
      ? await query(
          `SELECT id, name, pillar_slug
           FROM job_categories
           WHERE pillar_slug::text = $1
           ORDER BY name ASC`,
          [pillarSlug]
        )
      : await query(
          `SELECT id, name, pillar_slug
           FROM job_categories
           ORDER BY name ASC`
        );

    res.json(result.rows);
  })
);


//---------------------
//----------Delete Job Fairs by Admin
app.delete(
  "/admin/job-fairs/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid ID" });

    try {
      await query("DELETE FROM job_fairs WHERE id = $1", [id]);
      res.json({ message: "Job fair deleted successfully" });
    } catch (err) {
      console.error("Failed to delete job fair:", err);
      res.status(500).json({ error: "Server error" });
    }
  })
);

//--------------------------------------
//-------Add articles by Admin backend


app.get(
  "/admin/articles",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const result = await query(
      "SELECT id, title, content, cover_image, author_id, published_at FROM articles ORDER BY published_at DESC"
    );

    res.json(result.rows);
  })
);

//------  Admin post articles
//-- before new edit profile non - but orignal missed
app.post(
  "/admin/articles",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const { title, content, cover_image } = req.body;

    if (!title || !content) {
      return res.status(400).json({ error: "Title and content are required" });
    }

    const result = await query(
      `INSERT INTO articles (title, content, cover_image, author_id, published_at)
       VALUES ($1, $2, $3, $4, NOW()) RETURNING *`,
      [title, content, cover_image || null, req.user.userId]
    );

    res.status(201).json(result.rows[0]);
  })
);


//----- importentry level jobs route-(main route code is in AdminRoutes.tsx-
//app.use("/admin", adminBackendRouter);


//--------Add added articles lists to admin page so they can edit and delete


app.put(
  "/admin/articles/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const articleId = parseInt(req.params.id);
    if (isNaN(articleId)) {
      return res.status(400).json({ error: "Invalid article ID" });
    }

    const { title, content, cover_image } = req.body;

    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    if (!title || !content) {
      return res.status(400).json({ error: "Title and content are required" });
    }

    await query(
      `UPDATE articles
       SET title = $1, content = $2, cover_image = $3, updated_at = NOW()
       WHERE id = $4`,
      [title, content, cover_image || null, articleId]
    );

    res.json({ message: "✅ Article updated successfully" });
  })
);


app.delete(
  "/admin/articles/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const articleId = parseInt(req.params.id);
    if (isNaN(articleId)) {
      return res.status(400).json({ error: "Invalid article ID" });
    }

    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    await query("DELETE FROM articles WHERE id = $1", [articleId]);

    res.json({ message: "✅ Article deleted successfully" });
  })
);



//-------Get articles grid  for articles page for frontend
app.get(
  "/articles",
  asyncHandler(async (req: Request, res: Response) => {
    const result = await query(`
      SELECT 
        a.id, 
        a.title, 
        a.cover_image, 
        a.content,
        COALESCE(l.likes_count, 0) AS total_likes
      FROM articles a
      LEFT JOIN (
        SELECT article_id, COUNT(*) AS likes_count
        FROM article_likes
        GROUP BY article_id
      ) l ON a.id = l.article_id
      ORDER BY a.published_at DESC
    `);
    res.json(result.rows);
  })
);



//----------Get and display individual  article page
// GET /articles — Get all published articles

app.get("/articles/:id", asyncHandler(async (req: Request, res: Response) => {
  const id = parseInt(req.params.id);
  if (isNaN(id)) {
    return res.status(400).json({ error: "Invalid ID" });
  }

  const result = await query("SELECT * FROM articles WHERE id = $1", [id]);
  if (result.rows.length === 0) {
    return res.status(404).json({ error: "Article not found" });
  }

  res.json(result.rows[0]);
}));
//-------routes to add like button to articles---
// POST /articles/:id/like - Like an article
app.post('/articles/:id/like', authenticateToken, asyncHandler(async (req: Request, res: Response) => {
  const articleId = parseInt(req.params.id);
  const userId = req.user!.userId;

  // Insert like if not already liked
  await query(
    `INSERT INTO article_likes (article_id, user_id)
     VALUES ($1, $2)
     ON CONFLICT (article_id, user_id) DO NOTHING`,
    [articleId, userId]
  );

  res.json({ success: true });
}));

// DELETE /articles/:id/like - Unlike an article
app.delete('/articles/:id/like', authenticateToken, asyncHandler(async (req: Request, res: Response) => {
  const articleId = parseInt(req.params.id);
  const userId = req.user!.userId;

  await query(
    `DELETE FROM article_likes WHERE article_id = $1 AND user_id = $2`,
    [articleId, userId]
  );

  res.json({ success: true });
}));

// GET /articles/:id/likes - Get total likes count and whether current user liked
app.get('/articles/:id/likes', authenticateToken, asyncHandler(async (req: Request, res: Response) => {
  const articleId = parseInt(req.params.id);
  const userId = req.user!.userId;

  const totalLikesResult = await query(
    `SELECT COUNT(*) AS total FROM article_likes WHERE article_id = $1`,
    [articleId]
  );

  const userLikedResult = await query(
    `SELECT 1 FROM article_likes WHERE article_id = $1 AND user_id = $2`,
    [articleId, userId]
  );

  res.json({
    totalLikes: parseInt(totalLikesResult.rows[0].total, 10),
    userLiked: userLikedResult.rows.length > 0,
  });
}));


//------------------------------------------------------------------
//======================= Admin Reports routes =====================
// -------------------------
// ADMIN REPORTS (Members & Visitors)
// -------------------------
const ADMIN_EXCLUDED_EMAILS = ["rania.a.omar@gmail.com"];
const NON_BOT_MEMBER_SQL = `
  COALESCE(is_bot, FALSE) = FALSE
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@mailinator.com'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@yopmail.com'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@tempmail.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@temp-mail.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@guerrillamail.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@10minutemail.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@trashmail.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@dispostable.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@sharklasers.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@getnada.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@maildrop.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@fakeinbox.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@1secmail.%'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@yandex.ru'
  AND LOWER(COALESCE(email, '')) NOT LIKE '%@mail.ru'
  AND LOWER(COALESCE(name, '')) NOT SIMILAR TO '%(bot|crawler|spider|scraper|testbot)%'
`;
const REPORT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidReportDate(val: unknown): val is string {
  return (
    typeof val === "string" &&
    REPORT_DATE_RE.test(val) &&
    !Number.isNaN(Date.parse(`${val}T00:00:00Z`))
  );
}

function getLocalTodayStr(tzOffsetMinutes = 0): string {
  const offset = Number.isFinite(Number(tzOffsetMinutes)) ? Number(tzOffsetMinutes) : 0;
  const localMs = Date.now() - offset * 60_000;
  return new Date(localMs).toISOString().slice(0, 10);
}

function resolveReportRange(q: Record<string, unknown>) {
  const today = getLocalTodayStr(Number(q.tzOffset ?? 0));

  if (isValidReportDate(q.date)) {
    return { from: q.date, to: q.date, mode: "single" as const };
  }

  const from = isValidReportDate(q.from) ? q.from : today;
  const to = isValidReportDate(q.to) ? q.to : from;

  return from <= to
    ? { from, to, mode: "range" as const }
    : { from: to, to: from, mode: "range" as const };
}
// Keep backwards compatibility if anything still hits /reports/members/new
app.get(
  "/reports/members",
  authenticateToken,
  asyncHandler(async (req, res) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Access denied. Admins only." });
    }

    const { from, to, mode } = resolveReportRange(req.query as Record<string, unknown>);
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const scope = req.query.scope === "range" ? "range" : "all";
    const excludedEmails = ADMIN_EXCLUDED_EMAILS.map((e) => e.toLowerCase());

    const [
      totalsRes,
      newMembersRes,
      dailySignupsRes,
      membersRes,
      activity,
    ] = await Promise.all([
      // 1) All-time + rolling 7d / 30d member totals (excluding admin & bot accounts)
      query(
        `SELECT
           COUNT(*)::int AS total_members,
           COUNT(*) FILTER (WHERE created_at >= (CURRENT_DATE - INTERVAL '7 days'))::int AS last_7d_members,
           COUNT(*) FILTER (WHERE created_at >= (CURRENT_DATE - INTERVAL '30 days'))::int AS last_30d_members
         FROM users
         WHERE LOWER(COALESCE(email, '')) <> ALL($1::text[])
           AND ${NON_BOT_MEMBER_SQL}`,
        [excludedEmails]
      ),

      // 2) New members in selected range (excluding admin & bot accounts)
      query(
        `SELECT COUNT(*)::int AS cnt
         FROM users
         WHERE created_at::date BETWEEN $1::date AND $2::date
           AND LOWER(COALESCE(email, '')) <> ALL($3::text[])
           AND ${NON_BOT_MEMBER_SQL}`,
        [from, to, excludedEmails]
      ),

      // 3) Daily sign-ups across selected range (excluding admin & bot accounts)
      query(
        `SELECT
           TO_CHAR(created_at::date, 'YYYY-MM-DD') AS day,
           COUNT(*)::int AS signups
         FROM users
         WHERE created_at::date BETWEEN $1::date AND $2::date
           AND LOWER(COALESCE(email, '')) <> ALL($3::text[])
           AND ${NON_BOT_MEMBER_SQL}
         GROUP BY 1
         ORDER BY 1 ASC`,
        [from, to, excludedEmails]
      ),

      // 4) Members list (excluding admin & bot accounts)
      query(
        `SELECT id, name, email, created_at
         FROM users
         WHERE LOWER(COALESCE(email, '')) <> ALL($5::text[])
           AND ${NON_BOT_MEMBER_SQL}
           AND (
             $1::text = 'all'
             OR created_at::date BETWEEN $2::date AND $3::date
           )
           AND (
             $4::text = ''
             OR COALESCE(name, '') ILIKE '%' || $4 || '%'
             OR COALESCE(email, '') ILIKE '%' || $4 || '%'
           )
         ORDER BY created_at DESC NULLS LAST, id DESC`,
        [scope, from, to, search, excludedEmails]
      ),

      // 5) Resume button clicks, free tries and subscriptions.
      //    If this part fails, the rest of the report still loads.
      getMemberActivityReport({
        from,
        to,
        tzOffset: Number(req.query.tzOffset ?? 0),
        memberFilterSql: `LOWER(COALESCE(email, '')) <> ALL($1::text[]) AND ${NON_BOT_MEMBER_SQL}`,
        excludedEmails,
      }).catch((err) => {
        console.error("Member activity report failed:", err);
        return null;
      }),
    ]);

    const t = totalsRes.rows[0] || {};
    const newMembersCount = newMembersRes.rows[0]?.cnt ?? 0;

    res.json({
      range: { from, to, mode },
      totalMembers: t.total_members ?? 0,
      newMembersCount,
      members: membersRes.rows,
      summary: {
        totalMembers: t.total_members ?? 0,
        newMembersInRange: newMembersCount,
        last7DaysMembers: t.last_7d_members ?? 0,
        last30DaysMembers: t.last_30d_members ?? 0,
      },
      dailySignups: dailySignupsRes.rows,
      activity,
    });
  })
);
// Common bot / scraper user-agent patterns (case-insensitive)
const BOT_UA_PATTERNS = [
  "%bot%",
  "%crawl%",
  "%spider%",
  "%slurp%",
  "%headless%",
  "%lighthouse%",
  "%pagespeed%",
  "%ahrefs%",
  "%semrush%",
  "%mj12%",
  "%dotbot%",
  "%bytespider%",
  "%gptbot%",
  "%claudebot%",
  "%perplexitybot%",
  "%ccbot%",
  "%petalbot%",
  "%python-requests%",
  "%aiohttp%",
  "%curl/%",
  "%wget/%",
  "%go-http-client%",
  "%axios%",
  "%node-fetch%",
  "%undici%",
  "%scrapy%",
  "%phantomjs%",
  "%selenium%",
  "%playwright%",
  "%puppeteer%",
];
const INTERNAL_API_PATHS = [
  "/service-types",
  "/pipeline-pillars",
  "/jobs/pipeline-pillars",
  "/us-states",
  "/jobs/contact",
  "/job-categories",
];

const TOR_AND_SCRAPER_IP_PREFIXES = [
  "185.220.",
  "45.66.35.",
  "109.70.100.",
  "171.25.193.",
  "5.2.69.",
  "204.8.96.",
  "185.150.28.",
  "185.129.62.",
  "185.225.69.",
  "109.71.252.",
];

const GUEST_ONLY_BOT_PATHS = new Set([
  "/createcompany",
  "/upload-resume",
  "/members",
  "/company-pools",
  "/my-company-pools",
  "/profile",
]);

app.post(
  "/track-visit",
  asyncHandler(async (req: express.Request, res: express.Response) => {
    const ua = String(req.headers["user-agent"] || "").toLowerCase();
    if (
      !ua ||
      BLOCKED_SCRAPER_UAS.some((sig) => ua.includes(sig)) ||
      ua.includes("bot") ||
      ua.includes("crawl") ||
      ua.includes("spider") ||
      ua.includes("headless")
    ) {
      res.status(204).end();
      return;
    }

    const rawPath =
      typeof req.body?.pageUrl === "string" ? req.body.pageUrl.trim() : "/";
    const pageUrl = rawPath.startsWith("/")
      ? rawPath.split("?")[0].slice(0, 255)
      : "/";

    if (
      pageUrl.startsWith("/api") ||
      pageUrl.startsWith("/_next") ||
      pageUrl.startsWith("/admin") ||
      pageUrl.includes("[") ||
      pageUrl.includes("]")
    ) {
      res.status(204).end();
      return;
    }

    let userId: number | null = null;
    const authHeader = String(req.headers.authorization || "");
    if (authHeader.startsWith("Bearer ")) {
      try {
        const decoded = jwt.verify(
          authHeader.slice(7),
          JWT_SECRET
        ) as { id?: number; userId?: number; email?: string };
        if (
          decoded?.email &&
          ADMIN_EXCLUDED_EMAILS.includes(decoded.email.toLowerCase())
        ) {
          res.status(204).end();
          return;
        }
        userId = Number(decoded?.id ?? decoded?.userId) || null;
      } catch {
        userId = null;
      }
    }

    // Unauthenticated hits on member/employer-only routes are always crawlers
    if (!userId && GUEST_ONLY_BOT_PATHS.has(pageUrl.toLowerCase())) {
      res.status(204).end();
      return;
    }

    const forwarded = req.headers["x-forwarded-for"];
    const ipAddress = (
      Array.isArray(forwarded)
        ? forwarded[0]
        : String(forwarded || req.socket.remoteAddress || "")
            .split(",")[0]
            .trim()
    ).trim();

    if (
      !userId &&
      ipAddress &&
      TOR_AND_SCRAPER_IP_PREFIXES.some((prefix) => ipAddress.startsWith(prefix))
    ) {
      res.status(204).end();
      return;
    }

    const visitDate = getLocalTodayStr(360);

    await query(
      `INSERT INTO visitors (user_id, visit_date, page_url, ip_address)
       SELECT $1::int, $2::date, $3::text, $4::text
       WHERE NOT EXISTS (
         SELECT 1 FROM visitors
         WHERE visit_date = $2::date
           AND COALESCE(page_url, '/') = $3::text
           AND (
             ($1::int IS NOT NULL AND user_id = $1::int)
             OR ($1::int IS NULL AND user_id IS NULL AND ip_address = $4::text)
           )
       )
       AND (
         $1::int IS NOT NULL
         OR $4::text IS NULL
         OR (
           SELECT COUNT(*) FROM visitors
           WHERE visit_date = $2::date
             AND user_id IS NULL
             AND ip_address = $4::text
         ) < 8
       )`,
      [userId, visitDate, pageUrl, ipAddress || null]
    );

    res.status(204).end();
  })
);
//----
app.get(
  "/reports/visitors",
  authenticateToken,
  asyncHandler(async (req, res) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Access denied. Admins only." });
    }

    const { from, to, mode } = resolveReportRange(
      req.query as Record<string, unknown>
    );
    const includeBots = req.query.includeBots === "true";
    const topLimit = Math.min(
      Math.max(parseInt(String(req.query.topLimit || "100"), 10) || 100, 1),
      250
    );

    const excludedEmails = ADMIN_EXCLUDED_EMAILS.map((e) => e.toLowerCase());
    const torLikePatterns = TOR_AND_SCRAPER_IP_PREFIXES.map((p) => `${p}%`);
    const guestBotPaths = Array.from(GUEST_ONLY_BOT_PATHS);

    // Flag any guest IP that:
    // - made > 8 guest hits in a single day, OR
    // - requested an uninterpolated Next.js route like /[id], OR
    // - belongs to known Tor exit-node / scraper subnets
    const botIpsCte = `
      WITH scraper_ips AS (
        SELECT DISTINCT ip_address
        FROM visitors
        WHERE visit_date BETWEEN $1::date AND $2::date
          AND user_id IS NULL
          AND ip_address IS NOT NULL
          AND (
            page_url LIKE '%[%'
            OR ip_address LIKE ANY($5::text[])
            OR ip_address IN (
              SELECT ip_address
              FROM visitors
              WHERE visit_date BETWEEN $1::date AND $2::date
                AND user_id IS NULL
                AND ip_address IS NOT NULL
              GROUP BY visit_date, ip_address
              HAVING COUNT(*) > 8
            )
          )
      )
    `;

    const cleanFilter = includeBots
      ? `(v.user_id IS NULL OR LOWER(COALESCE(u.email, '')) <> ALL($3::text[]))`
      : `(v.user_id IS NULL OR LOWER(COALESCE(u.email, '')) <> ALL($3::text[]))
         AND COALESCE(TRIM(v.page_url), '/') NOT LIKE '/api%'
         AND COALESCE(TRIM(v.page_url), '/') NOT LIKE '%[%'
         AND COALESCE(TRIM(v.page_url), '/') <> ALL($4::text[])
         AND (
           v.user_id IS NOT NULL
           OR (
             LOWER(COALESCE(TRIM(v.page_url), '/')) <> ALL($6::text[])
             AND (v.ip_address IS NULL OR v.ip_address NOT IN (SELECT ip_address FROM scraper_ips))
           )
         )`;

    const baseParams = [
      from,
      to,
      excludedEmails,
      INTERNAL_API_PATHS,
      torLikePatterns,
      guestBotPaths,
    ];

    const [
      summaryRes,
      topGuestUrlsRes,
      topAllPagesRes,
      dailyVisitsRes,
      recentVisitsRes,
    ] = await Promise.all([
      query(
        `${botIpsCte}
         SELECT
           COUNT(*)::int AS total_visits,
           COUNT(*) FILTER (WHERE v.user_id IS NOT NULL)::int AS visitors_from_members,
           COUNT(*) FILTER (WHERE v.user_id IS NULL)::int AS visitors_from_guests,
           COUNT(DISTINCT v.user_id) FILTER (WHERE v.user_id IS NOT NULL)::int AS unique_member_visits,
           COUNT(DISTINCT v.ip_address) FILTER (WHERE v.user_id IS NULL)::int AS unique_guest_visits
         FROM visitors v
         LEFT JOIN users u ON u.id = v.user_id
         WHERE v.visit_date BETWEEN $1::date AND $2::date
           AND ${cleanFilter}`,
        baseParams
      ),

      query(
        `${botIpsCte}
         SELECT
           COALESCE(NULLIF(TRIM(v.page_url), ''), '/') AS page_url,
           COUNT(*)::int AS total_visits,
           COUNT(DISTINCT v.ip_address)::int AS unique_guest_visits
         FROM visitors v
         LEFT JOIN users u ON u.id = v.user_id
         WHERE v.visit_date BETWEEN $1::date AND $2::date
           AND v.user_id IS NULL
           AND ${cleanFilter}
         GROUP BY 1
         ORDER BY unique_guest_visits DESC, total_visits DESC
         LIMIT $${baseParams.length + 1}`,
        [...baseParams, topLimit]
      ),

      query(
        `${botIpsCte}
         SELECT
           COALESCE(NULLIF(TRIM(v.page_url), ''), '/') AS page_url,
           COUNT(*)::int AS total_hits,
           COUNT(*) FILTER (WHERE v.user_id IS NULL)::int AS guest_hits,
           COUNT(*) FILTER (WHERE v.user_id IS NOT NULL)::int AS member_hits,
           COUNT(DISTINCT v.ip_address) FILTER (WHERE v.user_id IS NULL)::int AS unique_guests,
           COUNT(DISTINCT v.user_id) FILTER (WHERE v.user_id IS NOT NULL)::int AS unique_members
         FROM visitors v
         LEFT JOIN users u ON u.id = v.user_id
         WHERE v.visit_date BETWEEN $1::date AND $2::date
           AND ${cleanFilter}
         GROUP BY 1
         ORDER BY total_hits DESC, page_url ASC
         LIMIT $${baseParams.length + 1}`,
        [...baseParams, topLimit]
      ),

      query(
        `${botIpsCte}
         SELECT
           TO_CHAR(v.visit_date, 'YYYY-MM-DD') AS day,
           COUNT(*)::int AS total_visits,
           COUNT(*) FILTER (WHERE v.user_id IS NOT NULL)::int AS member_visits,
           COUNT(*) FILTER (WHERE v.user_id IS NULL)::int AS guest_visits,
           COUNT(DISTINCT v.user_id) FILTER (WHERE v.user_id IS NOT NULL)::int AS unique_members,
           COUNT(DISTINCT v.ip_address) FILTER (WHERE v.user_id IS NULL)::int AS unique_guests
         FROM visitors v
         LEFT JOIN users u ON u.id = v.user_id
         WHERE v.visit_date BETWEEN $1::date AND $2::date
           AND ${cleanFilter}
         GROUP BY 1
         ORDER BY 1 ASC`,
        baseParams
      ),

      query(
        `${botIpsCte}
         SELECT
           v.id,
           TO_CHAR(v.visit_date, 'YYYY-MM-DD') AS visit_date,
           COALESCE(NULLIF(TRIM(v.page_url), ''), '/') AS page_url,
           v.user_id,
           u.name AS member_name,
           u.email AS member_email,
           CASE WHEN v.user_id IS NOT NULL THEN 'member' ELSE 'guest' END AS visitor_type
         FROM visitors v
         LEFT JOIN users u ON u.id = v.user_id
         WHERE v.visit_date BETWEEN $1::date AND $2::date
           AND ${cleanFilter}
         ORDER BY v.visit_date DESC, v.id DESC
         LIMIT 30`,
        baseParams
      ),
    ]);

    const s = summaryRes.rows[0] || {};
    const uniqueMemberVisits = s.unique_member_visits ?? 0;
    const uniqueGuestVisits = s.unique_guest_visits ?? 0;

    res.json({
      range: { from, to, mode },
      botsExcluded: !includeBots,
      visitorsFromMembers: s.visitors_from_members ?? 0,
      visitorsFromGuests: s.visitors_from_guests ?? 0,
      uniqueMemberVisits,
      uniqueGuestVisits,
      topGuestUrls: topGuestUrlsRes.rows,
      summary: {
        totalVisits: s.total_visits ?? 0,
        uniqueVisitors: uniqueMemberVisits + uniqueGuestVisits,
        visitorsFromMembers: s.visitors_from_members ?? 0,
        visitorsFromGuests: s.visitors_from_guests ?? 0,
        uniqueMemberVisits,
        uniqueGuestVisits,
      },
      topPages: topAllPagesRes.rows,
      dailyVisits: dailyVisitsRes.rows,
      recentVisits: recentVisitsRes.rows,
    });
  })
);
//---------------Companies and Jobs posts reports------------------
// ====================== COMPANIES: DAILY CREATED ======================
app.get(
  "/reports/companies/daily",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Access denied. Admins only." });
    }

    const { from, to } = req.query;

    const sql = `
      SELECT
        date_trunc('day', created_at)::date AS day,
        COUNT(*)::int                       AS companies
      FROM companies
      WHERE created_at::date >= COALESCE($1::date, (now() - interval '30 days')::date)
        AND created_at::date <= COALESCE($2::date, now()::date)
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const result = await query(sql, [from || null, to || null]);
    res.json(result.rows);
  })
);


// ====================== HELPERS (paid vs free CASE) ======================
const paidCase = `
  CASE
    WHEN (COALESCE(NULLIF(TRIM(LOWER(j.plan_type)), ''), 'free') <> 'free')
      OR (j.is_featured IS TRUE)
    THEN 1 ELSE 0
  END
`;

// NOTE: jobs considered only if active and within [from,to] by posted_at
const jobsDateFilter = `
  j.is_active IS TRUE
  AND j.posted_at::date >= COALESCE($1::date, (now() - interval '30 days')::date)
  AND j.posted_at::date <= COALESCE($2::date, now()::date)
`;


// ====================== JOBS Report: PER COMPANY (FREE vs PAID) ======================
app.get(
  "/reports/companies/jobs-by-company",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Access denied. Admins only." });
    }

    // UPDATE your existing /reports/companies/jobs-by-company handler body:
const { from, to, q } = req.query;

const nameFilter = q ? `AND c.name ILIKE '%' || $3 || '%'` : ``;

const sql = `
  SELECT
    c.id                                   AS company_id,
    c.name                                 AS company_name,
    COUNT(*)::int                          AS total_jobs,
    SUM(${paidCase})::int                  AS paid_jobs,
    SUM(1 - ${paidCase})::int              AS free_jobs,
    MIN(j.posted_at)                       AS first_job_posted_at,
    MAX(j.posted_at)                       AS last_job_posted_at,
    COALESCE(cjl.free_jobs_used, 0)::int   AS free_jobs_used_total
  FROM jobs j
  JOIN companies c ON c.id = j.company_id
  LEFT JOIN company_job_limit cjl ON cjl.company_id = c.id
  WHERE ${jobsDateFilter}
  ${nameFilter}
  GROUP BY c.id, c.name, cjl.free_jobs_used
  ORDER BY total_jobs DESC, paid_jobs DESC
`;

const params: any[] = [from || null, to || null];
if (q) params.push(q);
const result = await query(sql, params);
res.json(result.rows);

  })
);


// ======================Companies JOBS: DAILY SPLIT report (TOTAL / FREE / PAID) ======================
app.get(
  "/reports/companies/jobs-daily",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Access denied. Admins only." });
    }

    const { from, to } = req.query;

    const sql = `
      SELECT
        date_trunc('day', j.posted_at)::date AS day,
        COUNT(*)::int                        AS total_jobs,
        SUM(${paidCase})::int                AS paid_jobs,
        SUM(1 - ${paidCase})::int            AS free_jobs
      FROM jobs j
      WHERE ${jobsDateFilter}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const result = await query(sql, [from || null, to || null]);
    res.json(result.rows);
  })
);


// ===== SUMMARY: companies & jobs (admin vs non-admin) within [from,to] + ALL-TIME COMPANY TOTALS =====
app.get(
  "/reports/companies/summary",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Access denied. Admins only." });
    }

    const { from, to } = req.query;

    // Treat NULL dates as "today" so rows aren't dropped by the range filter.
    const companiesDateExpr = `COALESCE(c.created_at::date, now()::date)`;
    const jobsDateExpr      = `COALESCE(j.posted_at::date, now()::date)`;

    // "Paid" definition (your original logic).
    const paidCase = `
      CASE
        WHEN (COALESCE(NULLIF(TRIM(LOWER(j.plan_type)), ''), 'free') <> 'free')
             OR (j.is_featured IS TRUE)
        THEN 1 ELSE 0
      END
    `;

    // --- Companies summary (RANGE) ---
    const companiesRangeSql = `
      SELECT
        SUM(CASE WHEN COALESCE(u_owner.is_admin, FALSE) THEN 1 ELSE 0 END)::int AS companies_admin,
        SUM(CASE WHEN COALESCE(u_owner.is_admin, FALSE) THEN 0 ELSE 1 END)::int AS companies_non_admin
      FROM companies c
      LEFT JOIN users u_owner ON u_owner.id = c.user_id
      WHERE ${companiesDateExpr} >= COALESCE($1::date, (now() - interval '30 days')::date)
        AND ${companiesDateExpr} <= COALESCE($2::date, now()::date)
    `;

    // --- Companies summary (ALL-TIME, no date filter) ---
    const companiesAllTimeSql = `
      SELECT
        SUM(CASE WHEN COALESCE(u_owner.is_admin, FALSE) THEN 1 ELSE 0 END)::int AS companies_admin_all_time,
        SUM(CASE WHEN COALESCE(u_owner.is_admin, FALSE) THEN 0 ELSE 1 END)::int AS companies_non_admin_all_time
      FROM companies c
      LEFT JOIN users u_owner ON u_owner.id = c.user_id
    `;

    // --- Jobs summary (RANGE) ---
    // Admin job = (poster is admin) OR (company owner is admin)
    const jobsSql = `
      SELECT
        SUM(CASE WHEN (COALESCE(u_poster.is_admin, FALSE) OR COALESCE(u_owner.is_admin, FALSE)) AND ${paidCase}=1 THEN 1 ELSE 0 END)::int AS paid_jobs_admin,
        SUM(CASE WHEN (COALESCE(u_poster.is_admin, FALSE) OR COALESCE(u_owner.is_admin, FALSE)) AND ${paidCase}=0 THEN 1 ELSE 0 END)::int AS free_jobs_admin,
        SUM(CASE WHEN NOT (COALESCE(u_poster.is_admin, FALSE) OR COALESCE(u_owner.is_admin, FALSE)) AND ${paidCase}=1 THEN 1 ELSE 0 END)::int AS paid_jobs_non_admin,
        SUM(CASE WHEN NOT (COALESCE(u_poster.is_admin, FALSE) OR COALESCE(u_owner.is_admin, FALSE)) AND ${paidCase}=0 THEN 1 ELSE 0 END)::int AS free_jobs_non_admin
      FROM jobs j
      LEFT JOIN users     u_poster ON u_poster.id = j.posted_by
      LEFT JOIN companies c        ON c.id = j.company_id
      LEFT JOIN users     u_owner  ON u_owner.id = c.user_id
      WHERE ${jobsDateExpr} >= COALESCE($1::date, (now() - interval '30 days')::date)
        AND ${jobsDateExpr} <= COALESCE($2::date, now()::date)
        AND j.is_active IS TRUE
    `;

    const [companiesRangeRes, companiesAllTimeRes, jobsRes] = await Promise.all([
      query(companiesRangeSql, [from || null, to || null]),
      query(companiesAllTimeSql),
      query(jobsSql, [from || null, to || null]),
    ]);

    const cRange = companiesRangeRes.rows[0] || { companies_admin: 0, companies_non_admin: 0 };
    const cAll   = companiesAllTimeRes.rows[0] || { companies_admin_all_time: 0, companies_non_admin_all_time: 0 };
    const j      = jobsRes.rows[0] || {
      paid_jobs_admin: 0,
      free_jobs_admin: 0,
      paid_jobs_non_admin: 0,
      free_jobs_non_admin: 0,
    };

    res.json({
      // RANGE totals (respect the selected date period)
      non_admin: {
        companies_created: cRange.companies_non_admin,
        paid_jobs: j.paid_jobs_non_admin,
        free_jobs: j.free_jobs_non_admin,
      },
      admin: {
        companies_created: cRange.companies_admin,
        paid_jobs: j.paid_jobs_admin,
        free_jobs: j.free_jobs_admin,
      },
      // ALL-TIME company totals (ignore date filter) — useful to display alongside the range
      all_time_companies: {
        non_admin: cAll.companies_non_admin_all_time,
        admin:     cAll.companies_admin_all_time,
        total:     (cAll.companies_admin_all_time || 0) + (cAll.companies_non_admin_all_time || 0),
      },
    });
  })
);


//----------end of companies reports
//-------------------------------------------------------------------------
//------------------------END of Admin BackEnd routes----------------------------

//================= Amazon Affiliate YPropel shop ===================

// PUBLIC: list categories
app.get("/shop/categories", asyncHandler(async (req, res) => {
  try {
    const r = await query(`
      SELECT id, slug, name, description
      FROM shop_categories
      ORDER BY name ASC
    `);
    res.json(r.rows);
  } catch (e:any) {
    console.error("[SHOP] categories failed:", e?.message || e);
    res.status(500).json({ error: "Failed to load categories" });
  }
}));

// PUBLIC: list products by category slug
app.get("/shop/products", asyncHandler(async (req, res) => {
  const { category } = req.query; // slug
  if (!category) return res.status(400).json({ error: "category (slug) is required" });

  try {
    const r = await query(
      `
      SELECT p.id, p.title, p.note, p.price_text, p.image_url, p.affiliate_url, p.store
      FROM shop_products p
      JOIN shop_categories c ON c.id = p.category_id
      WHERE c.slug = $1
        AND p.is_active = TRUE
      ORDER BY p.created_at DESC NULLS LAST
      `,
      [String(category)]
    );
    res.json(r.rows);
  } catch (e:any) {
    console.error("[SHOP] products list failed:", e?.message || e);
    res.status(500).json({ error: "Failed to load products" });
  }
}));

// ADMIN: create product
app.post(
  "/admin/shop/products",
  authenticateToken,
  asyncHandler(async (req, res) => {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: "Admins only" });
    }

    const { category_slug, title, note, price_text, image_url, affiliate_url } = req.body || {};
    if (!category_slug || !title || !image_url || !affiliate_url) {
      return res.status(400).json({ error: "category_slug, title, image_url, affiliate_url are required" });
    }

    try {
      const cat = await query(`SELECT id FROM shop_categories WHERE slug = $1`, [category_slug]);
      if (cat.rowCount === 0) return res.status(400).json({ error: "Invalid category_slug" });

      console.log("[SHOP] insert attempt", {
        by: req.user.userId,
        category_slug,
        title,
        has_note: !!note,
        has_price_text: !!price_text,
        image_url,
        affiliate_url,
      });

      const ins = await query(
        `
        INSERT INTO shop_products
          (category_id, title, note, price_text, image_url, affiliate_url, is_active, created_at)
        VALUES
          ($1, $2, $3, $4, $5, $6, TRUE, NOW())
        RETURNING id
        `,
        [cat.rows[0].id, title, note || null, price_text || null, image_url, affiliate_url]
      );

      console.log("[SHOP] insert OK id=", ins.rows[0].id);
      res.status(201).json({ success: true, id: ins.rows[0].id });
    } catch (e:any) {
      console.error("[SHOP] insert failed:", e?.message || e);
      res.status(500).json({ error: "Failed to create product" });
    }
  })
);

//================== End of YPropel shop Amazon ======================


//-------------------Companies Profiles and adding jobs---------------------------
//---------------------------------------------------------------------------------

//-------------------Companies Profiles and adding jobs---------------------------
//---------------------------------------------------------------------------------

type CompanyUploadedFiles = {
  logo?: Express.Multer.File[];
  banner?: Express.Multer.File[];
};

function parseOpenPipelineRoles(input: unknown): string[] {
  if (!input) return [];
  try {
    const raw = typeof input === "string" ? JSON.parse(input) : input;
    if (Array.isArray(raw)) {
      return raw
        .map((r) => String(r).trim())
        .filter(Boolean)
        .slice(0, 5);
    }
  } catch {
    // ignore malformed JSON
  }
  return [];
}
// --- Create Company Profile (requires login & verified email; promotes member to employer; supports multiple companies)
app.post(
  "/companies",
  authenticateToken,
  uploadCompanyLogo.fields([
    { name: "logo", maxCount: 1 },
    { name: "banner", maxCount: 1 },
  ]),
  asyncHandler(async (req: Request, res: Response) => {
    const { name, description, location, industry, email, open_pipeline_roles } =
      req.body;

    const userId = req.user?.userId;
    const isAdmin = req.user?.isAdmin;

    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    if (!name || !description || !location || !industry) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const userRes = await query(
      "SELECT id, email, is_admin, account_type, is_email_verified FROM users WHERE id = $1",
      [userId]
    );

    if (userRes.rows.length === 0) {
      return res.status(401).json({ error: "User not found" });
    }

    const currentUser = userRes.rows[0];

    if (!currentUser.is_admin && !isAdmin && currentUser.is_email_verified === false) {
      return res.status(403).json({
        error: "Please verify your email address before creating a company profile.",
        requiresEmailVerification: true,
      });
    }

    const uploadedFiles = req.files as CompanyUploadedFiles | undefined;
    const logoUrl = uploadedFiles?.logo?.[0]?.path || null;
    const bannerUrl = uploadedFiles?.banner?.[0]?.path || null;
    const emailValue =
      typeof email === "string" && email.trim() !== ""
        ? email.trim().toLowerCase()
        : null;
    const pipelineRoles = parseOpenPipelineRoles(open_pipeline_roles);

    try {
      const result = await query(
        `INSERT INTO companies (
          user_id,
          name,
          description,
          location,
          industry,
          email,
          logo_url,
          banner_url,
          open_pipeline_roles,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW())
        RETURNING
          id,
          user_id,
          name,
          description,
          location,
          industry,
          email,
          logo_url,
          banner_url,
          open_pipeline_roles,
          created_at,
          updated_at`,
        [
          userId,
          name.trim(),
          description.trim(),
          location.trim(),
          industry.trim(),
          emailValue,
          logoUrl,
          bannerUrl,
          pipelineRoles,
        ]
      );

      await query(
        `UPDATE users
         SET account_type = 'employer', updated_at = NOW()
         WHERE id = $1 AND COALESCE(account_type, 'member') <> 'employer'`,
        [userId]
      );

      const effectiveIsAdmin = Boolean(currentUser.is_admin || isAdmin);
      const updatedToken = jwt.sign(
        {
          userId: currentUser.id,
          email: currentUser.email,
          is_admin: effectiveIsAdmin,
          account_type: "employer",
        },
        JWT_SECRET,
        { expiresIn: "7d" }
      );

      return res.status(201).json({
        ...result.rows[0],
        account_type: "employer",
        token: updatedToken,
      });
    } catch (error) {
      console.error("Error creating company profile:", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  })
);

// --- Get all companies profiles (public)
app.get(
  "/companies",
  asyncHandler(async (_req: Request, res: Response) => {
    try {
      const result = await query(
        `SELECT id, user_id, name, industry, location, description, logo_url, banner_url, open_pipeline_roles, created_at
         FROM companies
         ORDER BY created_at DESC`
      );
      res.status(200).json(result.rows);
    } catch (error) {
      console.error("Error fetching companies:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  })
);

// --- Get company details by companyId
app.get(
  "/companies/:companyId",
  asyncHandler(async (req: Request, res: Response) => {
    const parsedCompanyId = Number(req.params.companyId);

    if (!Number.isInteger(parsedCompanyId) || parsedCompanyId <= 0) {
      return res.status(400).json({ error: "Invalid Company ID" });
    }

    try {
      const result = await query(
        `SELECT
          id,
          user_id,
          name,
          description,
          location,
          industry,
          email,
          logo_url,
          banner_url,
          open_pipeline_roles,
          created_at,
          updated_at
        FROM companies
        WHERE id = $1`,
        [parsedCompanyId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Company not found" });
      }

      return res.status(200).json(result.rows[0]);
    } catch (error) {
      console.error("Error fetching company details:", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  })
);

// --- Delete Company Route
app.delete(
  "/companies/delete",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const { companyId } = req.body;
    const userId = req.user?.userId;
    const isAdmin = req.user?.isAdmin;

    if (!companyId) {
      return res.status(400).json({ error: "Company ID is required" });
    }

    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const parsedCompanyId = parseInt(companyId, 10);
    if (isNaN(parsedCompanyId)) {
      return res.status(400).json({ error: "Invalid Company ID format" });
    }

    try {
      const companyResult = await query(
        "SELECT id, user_id FROM companies WHERE id = $1",
        [parsedCompanyId]
      );

      if (companyResult.rows.length === 0) {
        return res.status(404).json({ error: "Company not found." });
      }

      const company = companyResult.rows[0];
      if (!isAdmin && company.user_id !== userId) {
        return res
          .status(403)
          .json({ error: "You do not have permission to delete this company." });
      }

      await query("DELETE FROM companies WHERE id = $1", [parsedCompanyId]);
      res.status(200).json({ success: true, message: "Company successfully deleted." });
    } catch (error) {
      console.error("Error deleting company:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  })
);

// Get all jobs posted by the company for the owner/admin
app.get(
  "/companies/:companyId/jobs",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) {
      return res.status(401).json({ error: "User not authenticated" });
    }

    const parsedCompanyId = parseInt(req.params.companyId, 10);
    if (isNaN(parsedCompanyId)) {
      return res.status(400).json({ error: "Invalid Company ID format" });
    }

    const userId = req.user.userId;
    const isAdmin = req.user.isAdmin;

    const companyOwnerRes = await query(
      "SELECT user_id FROM companies WHERE id = $1",
      [parsedCompanyId]
    );

    if (companyOwnerRes.rows.length === 0) {
      return res.status(404).json({ error: "Company not found" });
    }

    const ownerId = companyOwnerRes.rows[0].user_id;
    if (!isAdmin && ownerId !== userId) {
      return res
        .status(403)
        .json({ error: "You are not allowed to view these jobs." });
    }

    await query(`
      UPDATE jobs
      SET is_active = false
      WHERE expires_at IS NOT NULL AND expires_at < NOW() AND is_active = true
    `);

    const result = await query(
      "SELECT * FROM jobs WHERE company_id = $1 ORDER BY posted_at DESC",
      [parsedCompanyId]
    );

    res.json(result.rows);
  })
);

// Helper: verify one-time $75 Stripe Checkout session before publishing pay_per_post
async function verifyPayPerPostSession(sessionId: string, userId: number) {
  if (!sessionId) {
    return {
      valid: false as const,
      status: 400,
      error: "Missing Stripe checkout session ID for pay-per-post.",
    };
  }

  // Prevent replay/reuse of an already-redeemed checkout session
  const existingSessionPost = await query(
    "SELECT id FROM jobs WHERE stripe_session_id = $1 LIMIT 1",
    [sessionId]
  );
  if (existingSessionPost.rows.length > 0) {
    return {
      valid: false as const,
      status: 400,
      error: "This payment session has already been used for a job post.",
    };
  }

  const session = await stripe.checkout.sessions.retrieve(sessionId);

  if (session.payment_status !== "paid") {
    return {
      valid: false as const,
      status: 402,
      error: "Payment has not been completed for this session.",
    };
  }

  if (session.amount_total !== null && session.amount_total < 7500) {
    return {
      valid: false as const,
      status: 402,
      error: "Invalid payment amount for Single Post ($75).",
    };
  }

  if (session.metadata?.userId && String(session.metadata.userId) !== String(userId)) {
    return {
      valid: false as const,
      status: 403,
      error: "This payment session belongs to a different account.",
    };
  }

  return { valid: true as const };
}

// Post a job for a selected company owned by the logged-in employer
app.post(
  "/companies/post-job",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) {
      return res.status(401).json({ error: "User not authenticated" });
    }

    const { accountType, isAdmin, userId } = req.user;

    if (!isAdmin && accountType !== "employer") {
      return res
        .status(403)
        .json({ error: "Only employer accounts can post jobs." });
    }

    const {
      companyId,
      company_id,
      title,
      description,
      category,
      categories,
      location,
      requirements,
      applyUrl,
      salary,
      jobType,
      country,
      state,
      city,
      planType,
      sessionId,
    } = req.body;

    const categoriesArr = normalizeCategoriesInput(categories, category);
    const primaryCategory = categoriesArr[0] || null;

    if (
      !title ||
      !description ||
      categoriesArr.length === 0 ||
      !jobType ||
      !location ||
      !country ||
      !state ||
      !city ||
      !planType
    ) {
      return res.status(400).json({ error: "All required fields must be filled." });
    }

    const ALLOWED_PLANS = ["free", "pay_per_post", "subscription"];
    if (!ALLOWED_PLANS.includes(planType)) {
      return res.status(400).json({ error: "Invalid plan type." });
    }

    const ALLOWED_LOCATIONS = ["Remote", "Onsite", "Hybrid"];
    if (!ALLOWED_LOCATIONS.includes(location)) {
      return res.status(400).json({
        error: "Invalid location value. Allowed: Remote, Onsite, Hybrid",
      });
    }

    const requestedCompanyId = Number(companyId ?? company_id);
    let targetCompany: { id: number; name: string } | null = null;

    if (Number.isInteger(requestedCompanyId) && requestedCompanyId > 0) {
      const targetRes = await query(
        "SELECT id, name, user_id FROM companies WHERE id = $1",
        [requestedCompanyId]
      );
      if (targetRes.rows.length === 0) {
        return res.status(404).json({ error: "Selected company not found." });
      }
      if (!isAdmin && Number(targetRes.rows[0].user_id) !== Number(userId)) {
        return res
          .status(403)
          .json({ error: "You are not authorized to post jobs for this company." });
      }
      targetCompany = { id: targetRes.rows[0].id, name: targetRes.rows[0].name };
    } else {
      const companyResult = await query(
        "SELECT id, name FROM companies WHERE user_id = $1 ORDER BY id ASC LIMIT 1",
        [userId]
      );
      if (companyResult.rows.length === 0) {
        return res
          .status(400)
          .json({ error: "User is not associated with a company." });
      }
      targetCompany = companyResult.rows[0];
    }

    const { id: company_id_resolved, name: companyName } = targetCompany!;
    const userResult = await query(
      "SELECT is_company_premium FROM users WHERE id = $1",
      [userId]
    );
    const isCompanyPremium = userResult.rows[0]?.is_company_premium ?? false;

    let verifiedSessionId: string | null = null;

    if (planType === "free" && !isCompanyPremium && !isAdmin) {
      const existingJob = await query(
        `SELECT id FROM jobs
         WHERE company_id = $1
           AND is_active = true
           AND LOWER(COALESCE(plan_type, 'free')) = 'free'`,
        [company_id_resolved]
      );
      if (existingJob.rows.length > 0) {
        return res.status(400).json({
          code: "FREE_JOB_LIMIT_REACHED",
          error:
            "This company already has an active free job post under the free plan. Delete current post or switch to paid plan.",
        });
      }
    } else if (planType === "pay_per_post" && !isAdmin) {
      const check = await verifyPayPerPostSession(
        String(sessionId || "").trim(),
        Number(userId)
      );
      if (!check.valid) {
        return res.status(check.status).json({ error: check.error });
      }
      verifiedSessionId = String(sessionId).trim();
    } else if (planType === "subscription" && !isCompanyPremium && !isAdmin) {
      return res.status(403).json({
        code: "COMPANY_SUBSCRIPTION_REQUIRED",
        error:
          "An active Pipeline & Recruiting Plan ($249/mo) is required to publish subscription job posts.",
      });
    }

    let expiresAt: Date | null = null;
    const now = new Date();

    if (planType === "free") {
      expiresAt = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
    } else if (planType === "pay_per_post") {
      expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    } else if (planType === "subscription") {
      expiresAt = null;
    }

    try {
      const result = await query(
        `INSERT INTO jobs
          (title, description, category, categories, company_id, company, location, requirements, apply_url, salary, job_type, country, state, city, expires_at, is_active, plan_type, stripe_session_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, true, $16, $17)
         RETURNING *`,
        [
          title,
          description,
          primaryCategory,
          categoriesArr,
          company_id_resolved,
          companyName,
          location,
          requirements,
          applyUrl && String(applyUrl).trim() !== "" ? String(applyUrl).trim() : null,
          salary,
          jobType,
          country,
          state,
          city,
          expiresAt,
          planType,
          verifiedSessionId,
        ]
      );

      res.status(201).json({
        success: true,
        job: result.rows[0],
        companyId: company_id_resolved,
      });
    } catch (error) {
      console.error("Error creating job:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  })
);
// Member 1-click Easy Apply when job has no external apply_url
// Member 1-click Easy Apply when job has no external apply_url
// Member 1-click Easy Apply when job has no external apply_url
app.post(
  "/jobs/:id/apply",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const userId = req.user?.userId;
      const jobId = parseInt(req.params.id, 10);
      const { resumeUrl, note, optInPipeline = true, pipelineRole } = req.body || {};

      if (!userId) return res.status(401).json({ error: "Unauthorized" });
      if (isNaN(jobId)) return res.status(400).json({ error: "Invalid job id" });

      const jobRes = await query(
        `SELECT j.id,
                j.company_id,
                j.title,
                j.category,
                j.categories,
                COALESCE(c.name, j.company, 'this employer') AS company_name,
                j.is_active
         FROM jobs j
         LEFT JOIN companies c ON c.id = j.company_id
         WHERE j.id = $1`,
        [jobId]
      );
      if (jobRes.rows.length === 0 || !jobRes.rows[0].is_active) {
        return res.status(404).json({ error: "Job not found or no longer active" });
      }
      const job = jobRes.rows[0];

      const userRes = await query(
        "SELECT resume_url, target_roles FROM users WHERE id = $1",
        [userId]
      );
      const finalResumeUrl =
        (typeof resumeUrl === "string" && resumeUrl.trim()) ||
        userRes.rows[0]?.resume_url ||
        null;

      if (!finalResumeUrl) {
        return res.status(400).json({
          code: "RESUME_REQUIRED",
          error: "Please upload a resume before submitting your application.",
        });
      }

      const appRes = await query(
        `INSERT INTO job_applications (job_id, user_id, company_id, resume_url, note, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'Applied', NOW())
         ON CONFLICT (job_id, user_id)
         DO UPDATE SET
           resume_url = EXCLUDED.resume_url,
           note = CASE WHEN EXCLUDED.note <> '' THEN EXCLUDED.note ELSE job_applications.note END
         RETURNING *`,
        [jobId, userId, job.company_id || null, finalResumeUrl, String(note || "").trim()]
      );

      // Automatically enroll candidate in the talent pipeline if optInPipeline is true
      let pipelineEnrolled = false;
     const roleToAdd =
        (typeof pipelineRole === "string" && pipelineRole.trim()) ||
        (Array.isArray(job.categories) && job.categories[0]?.trim()) ||
        (typeof job.category === "string" && job.category.trim()) ||
        null;

      if (optInPipeline !== false) {
        const rawRoles = userRes.rows[0]?.target_roles;
        let existingRoles: string[] = [];
        if (Array.isArray(rawRoles)) {
          existingRoles = rawRoles.map((r) => String(r).trim()).filter(Boolean);
        } else if (typeof rawRoles === "string" && rawRoles.trim()) {
          try {
            const parsed = JSON.parse(rawRoles);
            if (Array.isArray(parsed)) {
              existingRoles = parsed.map((r) => String(r).trim()).filter(Boolean);
            }
          } catch {
            existingRoles = rawRoles.split(",").map((r) => r.trim()).filter(Boolean);
          }
        }

        const alreadyHasRole =
          roleToAdd !== null &&
          existingRoles.some((r) => r.toLowerCase() === roleToAdd.toLowerCase());

        const updatedRoles =
          roleToAdd && !alreadyHasRole && existingRoles.length < 3
            ? [...existingRoles, roleToAdd]
            : existingRoles;

        await query(
          `UPDATE users
           SET pipeline_opt_in = TRUE,
               open_to_opportunities = TRUE,
               target_roles = $1,
               updated_at = NOW()
           WHERE id = $2`,
          [updatedRoles, userId]
        );
        pipelineEnrolled = true;
      }

      return res.status(201).json({
        success: true,
        application: appRes.rows[0],
        jobTitle: job.title,
        companyName: job.company_name,
        pipelineRole: roleToAdd,
        pipelineEnrolled,
      });
    } catch (err: any) {
      console.error("Error in POST /jobs/:id/apply:", err);
      return res.status(500).json({
        error: err?.message || "Failed to submit application",
      });
    }
  })
);

// Employer/Admin: View applicants for a company's jobs
app.get(
  "/companies/:companyId/applications",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    const isAdmin = req.user?.isAdmin;
    const companyId = parseInt(req.params.companyId, 10);

    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    if (isNaN(companyId)) return res.status(400).json({ error: "Invalid company ID" });

    const ownerRes = await query("SELECT user_id FROM companies WHERE id = $1", [companyId]);
    if (ownerRes.rows.length === 0) {
      return res.status(404).json({ error: "Company not found" });
    }
    if (!isAdmin && Number(ownerRes.rows[0].user_id) !== Number(userId)) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const appsRes = await query(
      `SELECT
         ja.id,
         ja.job_id,
         j.title AS job_title,
         ja.user_id,
         u.name AS candidate_name,
         u.email AS candidate_email,
         u.university,
         u.major,
         u.graduation_year,
         u.photo_url,
         ja.resume_url,
         ja.note,
         ja.status,
         ja.created_at
       FROM job_applications ja
       JOIN jobs j ON j.id = ja.job_id
       JOIN users u ON u.id = ja.user_id
       WHERE ja.company_id = $1
       ORDER BY ja.created_at DESC`,
      [companyId]
    );

    return res.json(appsRes.rows);
  })
);

// ----- edit company added job posts
app.put(
  "/companies/jobs/:jobId",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) {
      return res.status(401).json({ error: "User not authenticated" });
    }

    const jobId = parseInt(req.params.jobId, 10);
    if (isNaN(jobId)) {
      return res.status(400).json({ error: "Invalid job ID" });
    }

    const jobRes = await query("SELECT * FROM jobs WHERE id = $1", [jobId]);
    if (jobRes.rows.length === 0) {
      return res.status(404).json({ error: "Job not found" });
    }

    const existingJob = jobRes.rows[0];
    const companyId = existingJob.company_id;
    const ownerRes = await query(
      "SELECT user_id FROM companies WHERE id = $1",
      [companyId]
    );

    const isOwner =
      ownerRes.rows.length > 0 && ownerRes.rows[0].user_id === req.user.userId;

    if (!req.user.isAdmin && !isOwner) {
      return res
        .status(403)
        .json({ error: "User is not authorized to edit this job" });
    }

    const {
      title,
      description,
      category,
      categories,
      location,
      requirements,
      applyUrl,
      apply_url,
      salary,
      jobType,
      job_type,
      country,
      state,
      city,
      is_active,
    } = req.body;

    const nextLocation = location ?? existingJob.location;
    if (nextLocation && !ALLOWED_LOCATIONS.includes(nextLocation)) {
      return res.status(400).json({
        error: "Invalid location value. Allowed: Remote, Onsite, Hybrid",
      });
    }

    const hasCategoryUpdate = categories !== undefined || category !== undefined;
    const nextCategories = hasCategoryUpdate
      ? normalizeCategoriesInput(categories, category)
      : normalizeCategoriesInput(existingJob.categories, existingJob.category);
    const nextPrimaryCategory = nextCategories[0] || null;
    const nextPillarSlug = await resolvePillarSlugForCategory(nextPrimaryCategory);

    const updated = await query(
      `UPDATE jobs
       SET title = COALESCE($1, title),
           description = COALESCE($2, description),
           category = $3,
           categories = $4,
           pillar_slug = COALESCE($5, pillar_slug),
           location = COALESCE($6, location),
           requirements = COALESCE($7, requirements),
           apply_url = COALESCE($8, apply_url),
           salary = COALESCE($9, salary),
           job_type = COALESCE($10, job_type),
           country = COALESCE($11, country),
           state = COALESCE($12, state),
           city = COALESCE($13, city),
           is_active = COALESCE($14, is_active)
       WHERE id = $15
       RETURNING *`,
      [
        title ?? null,
        description ?? null,
        nextPrimaryCategory,
        nextCategories,
        nextPillarSlug,
        location ?? null,
        requirements ?? null,
        applyUrl ?? apply_url ?? null,
        salary ?? null,
        jobType ?? job_type ?? null,
        country ?? null,
        state ?? null,
        city ?? null,
        typeof is_active === "boolean" ? is_active : null,
        jobId,
      ]
    );

    res.json({ success: true, job: updated.rows[0] });
  })
);

// Delete a company job (owner of that company or admin)
app.delete(
  "/companies/jobs/:jobId",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) {
      return res.status(401).json({ error: "User not authenticated" });
    }

    const { jobId } = req.params;
    const jobResult = await query("SELECT company_id FROM jobs WHERE id = $1", [
      jobId,
    ]);

    if (jobResult.rows.length === 0) {
      return res.status(404).json({ error: "Job not found" });
    }

    const jobCompanyId = Number(jobResult.rows[0].company_id);
    const userCompaniesRes = await query(
      "SELECT id FROM companies WHERE user_id = $1",
      [req.user.userId]
    );

    const ownsCompany = userCompaniesRes.rows.some(
      (c: { id: number }) => Number(c.id) === jobCompanyId
    );

    if (!req.user.isAdmin && !ownsCompany) {
      return res
        .status(403)
        .json({ error: "User is not authorized to delete this job" });
    }

    await query("DELETE FROM jobs WHERE id = $1", [jobId]);
    res.status(200).json({ message: "Job deleted successfully" });
  })
);

// ============================================================================
// Pipeline Pillars
app.get(
  "/pipeline-pillars",
  asyncHandler(async (_req: Request, res: Response) => {
    const result = await query(
      `SELECT slug, label, short_label, description, keywords, sort_order
       FROM pipeline_pillars
       WHERE is_active = TRUE
       ORDER BY sort_order ASC, label ASC`
    );
    return res.json(result.rows);
  })
);

// ============================================================================
// COMPANY TALENT POOLS (PILLAR-BASED CANDIDATE MANAGEMENT FOR EMPLOYERS)
// ============================================================================

async function ensureCompanyPoolTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS company_pool_candidates (
      id SERIAL PRIMARY KEY,
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      candidate_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      pillar VARCHAR(100) NOT NULL DEFAULT 'software-engineering',
      stage VARCHAR(50) NOT NULL DEFAULT 'New',
      notes TEXT DEFAULT '',
      added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (company_id, candidate_user_id, pillar)
    );
  `);
}

ensureCompanyPoolTable().catch((err) =>
  console.error("Failed to ensure company_pool_candidates table:", err)
);

async function getEmployerCompanies(userId: number) {
  const res = await query(
    `SELECT id, name, logo_url, industry, location
     FROM companies
     WHERE user_id = $1
     ORDER BY id ASC`,
    [userId]
  );
  if (res.rows.length > 0) return res.rows;

  try {
    const userCompanyRes = await query(
      `SELECT c.id, c.name, c.logo_url, c.industry, c.location
       FROM users u
       JOIN companies c ON c.id = u.company_id
       WHERE u.id = $1`,
      [userId]
    );
    if (userCompanyRes.rows.length > 0) return userCompanyRes.rows;
  } catch {
    // ignore if company_id column does not exist on users
  }

  return [];
}

async function resolveEmployerCompany(
  userId: number,
  requestedCompanyId?: unknown,
  isAdmin = false
) {
  const companies = await getEmployerCompanies(userId);
  const parsedRequestedId = Number(requestedCompanyId);

  if (Number.isInteger(parsedRequestedId) && parsedRequestedId > 0) {
    const matched = companies.find(
      (c: { id: number }) => Number(c.id) === parsedRequestedId
    );
    if (matched) {
      return { companies, company: matched, unauthorized: false };
    }
    if (isAdmin) {
      const adminCompanyRes = await query(
        `SELECT id, name, logo_url, industry, location
         FROM companies
         WHERE id = $1`,
        [parsedRequestedId]
      );
      if (adminCompanyRes.rows.length > 0) {
        return { companies, company: adminCompanyRes.rows[0], unauthorized: false };
      }
    }
    return { companies, company: null, unauthorized: true };
  }

  return {
    companies,
    company: companies[0] || null,
    unauthorized: false,
  };
}

// 1) Check if logged-in employer has companies (supports optional ?companyId=)
app.get(
  "/company-pools/my-company",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = Number(req.user?.userId);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const { companies, company, unauthorized } = await resolveEmployerCompany(
      userId,
      req.query?.companyId,
      Boolean(req.user?.isAdmin)
    );

    if (unauthorized) {
      return res.status(403).json({ error: "Not authorized for this company" });
    }

    if (!company) {
      return res.json({ hasCompany: false, company: null, companies: [] });
    }
    return res.json({ hasCompany: true, company, companies });
  })
);

const FREE_POOL_CANDIDATE_LIMIT = 4;

// 2) Add a pipeline candidate to the selected company's pillar pool
app.post(
  "/company-pools/add",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    await ensureCompanyPoolTable();
    const userId = Number(req.user?.userId);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    if (!req.user?.isAdmin && req.user?.accountType !== "employer") {
      return res.status(403).json({ error: "Only employer accounts can manage talent pools." });
    }

    const candidateUserId = Number(req.body?.candidateId);
    const pillar = String(req.body?.pillar || "software-engineering").trim();
    const initialNotes = String(req.body?.notes || "").trim();

    if (!candidateUserId) {
      return res.status(400).json({ error: "candidateId is required" });
    }

    const { companies, company, unauthorized } = await resolveEmployerCompany(
      userId,
      req.body?.companyId ?? req.body?.company_id,
      Boolean(req.user?.isAdmin)
    );

    if (unauthorized) {
      return res.status(403).json({ error: "You do not have access to this company." });
    }

    if (!company) {
      return res.status(404).json({
        code: "NO_COMPANY",
        error: "No company profile found for this account.",
      });
    }

    // Verify candidate exists and opted into the talent pipeline
    const candidateRes = await query(
      "SELECT id, pipeline_opt_in FROM users WHERE id = $1",
      [candidateUserId]
    );
    if (candidateRes.rows.length === 0) {
      return res.status(404).json({ error: "Candidate not found." });
    }
    if (!candidateRes.rows[0].pipeline_opt_in) {
      return res.status(400).json({ error: "Candidate has not opted into talent pipelines." });
    }

    // Check employer's subscription status
    const userRes = await query(
      "SELECT is_company_premium FROM users WHERE id = $1",
      [userId]
    );
    const isCompanyPremium = userRes.rows[0]?.is_company_premium ?? false;

    // Check if candidate is already in this pillar pool (updates don't consume a new slot)
    const existingRes = await query(
      `SELECT id FROM company_pool_candidates
       WHERE company_id = $1 AND candidate_user_id = $2 AND pillar = $3`,
      [company.id, candidateUserId, pillar]
    );

    const countRes = await query(
      `SELECT COUNT(*)::int AS count FROM company_pool_candidates
       WHERE company_id = $1 AND pillar = $2`,
      [company.id, pillar]
    );
    const currentCount: number = countRes.rows[0]?.count ?? 0;

    if (existingRes.rows.length === 0 && !isCompanyPremium && !req.user?.isAdmin) {
      if (currentCount >= FREE_POOL_CANDIDATE_LIMIT) {
        return res.status(403).json({
          code: "POOL_LIMIT_REACHED",
          error: `Free and Single Post plans include up to ${FREE_POOL_CANDIDATE_LIMIT} candidates per pool. Upgrade to the Pipeline & Recruiting Plan ($249/mo) for unlimited candidates.`,
          limit: FREE_POOL_CANDIDATE_LIMIT,
          currentCount,
        });
      }
    }

    const upsertRes = await query(
      `INSERT INTO company_pool_candidates
        (company_id, candidate_user_id, pillar, stage, notes, added_by, created_at, updated_at)
       VALUES ($1, $2, $3, 'New', $4, $5, NOW(), NOW())
       ON CONFLICT (company_id, candidate_user_id, pillar)
       DO UPDATE SET
         notes = CASE WHEN EXCLUDED.notes <> '' THEN EXCLUDED.notes ELSE company_pool_candidates.notes END,
         updated_at = NOW()
       RETURNING *`,
      [company.id, candidateUserId, pillar, initialNotes, userId]
    );

    const newCount = existingRes.rows.length === 0 ? currentCount + 1 : currentCount;

    return res.status(201).json({
      company,
      companies,
      entry: upsertRes.rows[0],
      isCompanyPremium,
      limit: isCompanyPremium ? null : FREE_POOL_CANDIDATE_LIMIT,
      currentCount: newCount,
    });
  })
);

// 3) List all pooled candidates for the employer's selected company
app.get(
  "/company-pools",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    await ensureCompanyPoolTable();
    const userId = Number(req.user?.userId);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const { companies, company, unauthorized } = await resolveEmployerCompany(
      userId,
      req.query?.companyId,
      Boolean(req.user?.isAdmin)
    );

    if (unauthorized) {
      return res.status(403).json({ error: "You do not have access to this company." });
    }

    if (!company) {
      return res.status(404).json({
        code: "NO_COMPANY",
        error: "No company profile found for this account.",
      });
    }

    const entriesRes = await query(
      `SELECT
         p.id,
         p.company_id,
         p.candidate_user_id,
         p.pillar,
         p.stage,
         p.notes,
         p.created_at,
         p.updated_at,
         u.name,
         u.email,
         u.title,
         u.major,
         u.university,
         u.graduation_year,
         u.experience_level,
         u.skills,
         u.city,
         u.state,
         u.country,
         u.photo_url,
         u.resume_url
       FROM company_pool_candidates p
       JOIN users u ON u.id = p.candidate_user_id
       WHERE p.company_id = $1
       ORDER BY p.updated_at DESC, p.created_at DESC`,
      [company.id]
    );

    return res.json({
      company,
      companies,
      candidates: entriesRes.rows,
    });
  })
);

// 4) Update candidate stage or recruiter notes in a pool
app.patch(
  "/company-pools/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = Number(req.user?.userId);
    const entryId = Number(req.params.id);
    if (!userId || !entryId) return res.status(400).json({ error: "Invalid request" });

    const companies = await getEmployerCompanies(userId);
    if (companies.length === 0 && !req.user?.isAdmin) {
      return res.status(404).json({ error: "Company not found" });
    }

    const allowedStages = [
      "New",
      "Shortlisted",
      "Contacted",
      "Interviewing",
      "Offer",
      "Hired",
      "Archived",
    ];

    const stage = req.body?.stage ? String(req.body.stage).trim() : undefined;
    const notes = req.body?.notes !== undefined ? String(req.body.notes) : undefined;
    const pillar = req.body?.pillar ? String(req.body.pillar).trim() : undefined;

    if (stage && !allowedStages.includes(stage)) {
      return res.status(400).json({ error: "Invalid stage value" });
    }

    const ownedCompanyIds = companies.map((c: { id: number }) => Number(c.id));

    const updateRes = req.user?.isAdmin
      ? await query(
          `UPDATE company_pool_candidates
           SET
             stage = COALESCE($1, stage),
             notes = COALESCE($2, notes),
             pillar = COALESCE($3, pillar),
             updated_at = NOW()
           WHERE id = $4
           RETURNING *`,
          [stage ?? null, notes ?? null, pillar ?? null, entryId]
        )
      : await query(
          `UPDATE company_pool_candidates
           SET
             stage = COALESCE($1, stage),
             notes = COALESCE($2, notes),
             pillar = COALESCE($3, pillar),
             updated_at = NOW()
           WHERE id = $4 AND company_id = ANY($5::int[])
           RETURNING *`,
          [stage ?? null, notes ?? null, pillar ?? null, entryId, ownedCompanyIds]
        );

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ error: "Pool entry not found" });
    }

    return res.json({ entry: updateRes.rows[0] });
  })
);

// 5) Remove a candidate from a pool
app.delete(
  "/company-pools/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = Number(req.user?.userId);
    const entryId = Number(req.params.id);
    if (!userId || !entryId) return res.status(400).json({ error: "Invalid request" });

    const companies = await getEmployerCompanies(userId);
    if (companies.length === 0 && !req.user?.isAdmin) {
      return res.status(404).json({ error: "Company not found" });
    }

    const ownedCompanyIds = companies.map((c: { id: number }) => Number(c.id));

    if (req.user?.isAdmin) {
      await query(
        `DELETE FROM company_pool_candidates WHERE id = $1`,
        [entryId]
      );
    } else {
      await query(
        `DELETE FROM company_pool_candidates WHERE id = $1 AND company_id = ANY($2::int[])`,
        [entryId, ownedCompanyIds]
      );
    }

    return res.json({ success: true });
  })
);

//--------------end of companies profiles routes----------------//-------------------------------------------------
//------Routes for students (Members) subscriptions (Premium)-------------------------

app.post(
  "/payment/create-student-subscription-checkout-session",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = (req.user as { userId: number }).userId;

    // Fetch user email from DB
    const userResult = await query("SELECT email FROM users WHERE id = $1", [userId]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    const customerEmail = userResult.rows[0].email;

    // Create Stripe Checkout session
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      payment_method_types: ["card"],
      customer_email: customerEmail,
      line_items: [
        {
          price: process.env.STRIPE_STUDENT_SUBSCRIPTION_PRICE_ID, // your Stripe Price ID for student subscription
          quantity: 1,
        },
      ],
      success_url: `https://www.ypropel.com/postjob-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `https://www.ypropel.com/postjob?payment=cancelled`,
    });

    res.json({ url: session.url });
  })
);


//------route to confirm  students subscription payment done on stripe so make user premium
// Route to confirm payment and update user status
// Test route to create checkout session
// 1. One-time $75 Pay-Per-Post Checkout Session
/* --app.post( 
  "/payment/create-checkout-session", 
  authenticateToken,
  asyncHandler(async (req: any, res: Response) => {
    try {
      const userId = req.user?.id || req.user?.userId;
      const { jobData } = req.body || {};

      if (!userId) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const userResult = await pool.query(
        "SELECT id, email, stripe_customer_id FROM users WHERE id = $1",
        [userId]
      );
      if (userResult.rows.length === 0) {
        return res.status(404).json({ error: "User not found" });
      }

      const user = userResult.rows[0];
      let customerId = user.stripe_customer_id;

      if (!customerId) {
        const customer = await stripe.customers.create({
          email: user.email || undefined,
          metadata: { userId: String(user.id) },
        });
        customerId = customer.id;
        await pool.query(
          "UPDATE users SET stripe_customer_id = $1 WHERE id = $2",
          [customerId, user.id]
        );
      }

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        customer: customerId,
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: "YPropel Single Featured Job Post (30 Days)",
                description: "One featured job posting live for 30 days",
              },
              unit_amount: 7500, // $75.00
            },
            quantity: 1,
          },
        ],
        metadata: {
          paymentType: "pay_per_post",
          userId: String(user.id),
          jobTitle: jobData?.title ? String(jobData.title).slice(0, 120) : "",
        },
       success_url: `https://www.ypropel.com/postjob-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `https://www.ypropel.com/postjob?payment=cancelled`,
      });

      return res.json({ url: session.url, sessionId: session.id });
    } catch (err: any) {
      console.error("Error creating pay-per-post checkout session:", err);
      return res.status(500).json({ error: "Failed to create checkout session" });
    }
  })
); */
//------verify subscription for students---
app.get(
  "/subscriptions/verify-session",
  authenticateToken,
  asyncHandler(async (req, res) => {
    const sessionId = req.query.session_id as string;
    if (!sessionId) return res.status(400).json({ error: "Missing session_id" });

    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (session.payment_status === "paid" && session.status === "complete") {
      // Optionally: Update user is_premium flag in DB here or via webhook
      return res.json({ status: "complete" });
    } else {
      return res.json({ status: "incomplete" });
    }
  })
);

// Assuming you use Express, your auth middleware sets req.user with userId

app.post(
  "/users/set-premium",
  authenticateToken, // checks JWT, populates req.user
  asyncHandler(async (req, res) => {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    // SECURITY: only grant premium for a paid Stripe checkout that belongs to this user.
    // (Previously any logged-in user could call this and become premium for free.)
    const sessionId = String(req.body?.sessionId || req.body?.session_id || "");
    if (!sessionId.startsWith("cs_")) {
      return res.status(400).json({ error: "Missing checkout session" });
    }
    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["subscription"],
    });
    const owner = await query("SELECT stripe_customer_id FROM users WHERE id = $1", [userId]);
    const ownsSession =
      String(session.metadata?.userId || "") === String(userId) ||
      (!!session.customer && session.customer === owner.rows[0]?.stripe_customer_id);
    const sub = session.subscription;
    const isPaid =
      session.mode === "subscription" &&
      session.status === "complete" &&
      (sub?.status === "active" || sub?.status === "trialing");
    if (!ownsSession || !isPaid) {
      return res.status(403).json({ error: "No paid subscription found for this account" });
    }

    const result = await query(
      `UPDATE users SET is_premium = TRUE, subscription_id = $2, subscription_status = $3
       WHERE id = $1 RETURNING id, is_premium`,
      [userId, sub?.id || null, sub?.status || "active"]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json({ success: true, user: result.rows[0] });
  })
);

// Cancel Stripe subscription for students 
// Cancel Stripe subscription (supports both student and company subscriptions)
async function cancelUserSubscription(userId: number, requestedType?: string) {
  const userRes = await query(
    `SELECT subscription_id, company_subscription_id, is_company_premium
     FROM users WHERE id = $1`,
    [userId]
  );

  if (userRes.rows.length === 0) {
    return { status: 404, body: { error: "User not found" } };
  }

  const u = userRes.rows[0];
  let subscriptionId = u.company_subscription_id || u.subscription_id;
  let subscriptionType = requestedType;

  if (!subscriptionType) {
    subscriptionType = u.company_subscription_id ? "company" : "student";
  }

  if (!subscriptionId) {
    return {
      status: 400,
      body: { error: "No active subscription ID found for this account." },
    };
  }

  let canceledSubscription;
  try {
    canceledSubscription = await stripe.subscriptions.update(
      String(subscriptionId),
      { cancel_at_period_end: true }
    );
  } catch (err) {
    // Subscription from the previous Stripe account: end it on YPropel
    if (isMissingInStripe(err) && (await endOldAccountSubscription(userId, String(subscriptionId)))) {
      return { status: 200, body: { success: true, message: OLD_SUBSCRIPTION_MESSAGE } };
    }
    throw err;
  }

  if (subscriptionType === "company") {
    await query(
      `UPDATE users
       SET company_subscription_status = 'canceling',
           is_company_premium = FALSE
       WHERE id = $1`,
      [userId]
    );
  } else {
    await query(
      `UPDATE users
       SET subscription_status = 'canceling',
           is_premium = FALSE
       WHERE id = $1`,
      [userId]
    );
  }

  return {
    status: 200,
    body: {
      success: true,
      message: "Subscription canceled successfully.",
      subscription: canceledSubscription,
    },
  };
}

app.post(
  "/payment/cancel-subscription",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    try {
      const result = await cancelUserSubscription(userId, "company");
      return res.status(result.status).json(result.body);
    } catch (error: any) {
      console.error("Stripe cancellation error:", error);
      return res.status(500).json({ error: error?.message || "Failed to cancel subscription" });
    }
  })
);
//-------------------
app.post(
  "/stripe/cancel-subscription",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    let { subscriptionId, subscriptionType } = req.body || {};

    if (!subscriptionId) {
      const userRes = await query(
        `SELECT subscription_id, company_subscription_id, is_company_premium
         FROM users WHERE id = $1`,
        [userId]
      );
      if (userRes.rows.length === 0) {
        return res.status(404).json({ error: "User not found" });
      }
      const u = userRes.rows[0];
      if (subscriptionType === "company" || (!subscriptionType && u.company_subscription_id)) {
        subscriptionId = u.company_subscription_id;
        subscriptionType = "company";
      } else {
        subscriptionId = u.subscription_id;
      }
    }

    if (!subscriptionId) {
      return res.status(400).json({ error: "No active subscription ID found for this account." });
    }

    try {
      const canceledSubscription = await stripe.subscriptions.update(
        String(subscriptionId),
        { cancel_at_period_end: true }
      );

      if (subscriptionType === "company") {
        await query(
          `UPDATE users
           SET company_subscription_status = 'canceling'
           WHERE id = $1`,
          [userId]
        );
      } else {
        await query(
          `UPDATE users
           SET subscription_status = 'canceling'
           WHERE id = $1`,
          [userId]
        );
      }

      return res.json({
        success: true,
        message: "Subscription cancellation scheduled for the end of the current billing period.",
        subscription: canceledSubscription,
      });
    } catch (error: any) {
      // Subscription from the previous Stripe account: end it on YPropel
      if (isMissingInStripe(error) && (await endOldAccountSubscription(userId, String(subscriptionId)))) {
        return res.json({ success: true, message: OLD_SUBSCRIPTION_MESSAGE });
      }
      console.error("Stripe cancellation error:", error);
      return res.status(500).json({ error: error?.message || "Failed to cancel subscription" });
    }
  })
);
//----------End of students subscription to premium routes-----
//------------------------Stripe for employers paymment plans-------
const CLIENT_URL =
  process.env.FRONTEND_URL ||
  process.env.REACT_APP_FRONTEND_URL ||
  "https://www.ypropel.com";

// 1. One-time $75 Pay-Per-Post Checkout Session
// 1. One-time $75 Pay-Per-Post Checkout Session
// 1. One-time $75 Pay-Per-Post Checkout Session
app.post(
  "/payment/create-checkout-session",
  authenticateToken,
  asyncHandler(async (req: any, res: Response) => {
    try {
      const userId = req.user?.id || req.user?.userId;
      const { jobData, companyId, company_id } = req.body || {};
      const resolvedCompanyId = companyId ?? company_id ?? jobData?.companyId ?? jobData?.company_id ?? "";

      if (!userId) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const userResult = await pool.query(
        "SELECT id, email, stripe_customer_id FROM users WHERE id = $1",
        [userId]
      );
      if (userResult.rows.length === 0) {
        return res.status(404).json({ error: "User not found" });
      }

      const user = userResult.rows[0];
      const customerId = await getOrCreateStripeCustomer(stripe, user);

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        customer: customerId,
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: "YPropel Single Featured Job Post (30 Days)",
                description: "One featured job posting live for 30 days",
              },
              unit_amount: 7500, // $75.00
            },
            quantity: 1,
          },
        ],
        metadata: {
          paymentType: "pay_per_post",
          userId: String(user.id),
          companyId: resolvedCompanyId ? String(resolvedCompanyId) : "",
          jobTitle: jobData?.title ? String(jobData.title).slice(0, 120) : "",
        },
        success_url: `https://www.ypropel.com/postjob-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `https://www.ypropel.com/PostJob?payment=cancelled`,
      });

      return res.json({ url: session.url, sessionId: session.id });
    } catch (err: any) {
      console.error("Error creating pay-per-post checkout session:", err);
      return res.status(500).json({ error: "Failed to create checkout session" });
    }
  })
);

// 2. $249/month Company Pipeline & Recruiting Subscription Checkout Session
app.post(
  "/payment/create-subscription-checkout-session",
  authenticateToken,
  asyncHandler(async (req: any, res: Response) => {
    try {
      const userId = req.user?.id || req.user?.userId;
      const { companyId, company_id } = req.body || {};
      const resolvedCompanyId = companyId ?? company_id ?? "";

      if (!userId) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const userResult = await pool.query(
        "SELECT id, email, stripe_customer_id FROM users WHERE id = $1",
        [userId]
      );
      if (userResult.rows.length === 0) {
        return res.status(404).json({ error: "User not found" });
      }

      const user = userResult.rows[0];
      const customerId = await getOrCreateStripeCustomer(stripe, user);

      const metadata = {
        subscriptionType: "company",
        userId: String(user.id),
        ...(resolvedCompanyId ? { companyId: String(resolvedCompanyId) } : {}),
      };

      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer: customerId,
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: "YPropel Pipeline & Recruiting Plan ($249/mo)",
                description:
                  "Unlimited active job posts + unlimited candidate pool capacity & pipeline outreach",
              },
              unit_amount: 24900, // $249.00/month
              recurring: { interval: "month" },
            },
            quantity: 1,
          },
        ],
        metadata,
        subscription_data: {
          metadata,
        },
        success_url: `https://www.ypropel.com/subscription-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `https://www.ypropel.com/subscription`,
      });

      return res.json({ url: session.url, sessionId: session.id });
    } catch (err: any) {
      console.error("Error creating company subscription checkout session:", err);
      return res.status(500).json({ error: "Failed to create subscription session" });
    }
  })
);
// 3. Verify & Activate Company Premium from Checkout Session (for SubscriptionSuccess.tsx)
app.post(
  "/users/set-company-premium",
  authenticateToken,
  asyncHandler(async (req: any, res: Response) => {
    try {
      const userId = req.user?.id || req.user?.userId;
      const { sessionId } = req.body || {};

      if (!userId) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      if (sessionId) {
        const session = await stripe.checkout.sessions.retrieve(String(sessionId), {
          expand: ["subscription"],
        });

        const sub =
          typeof session.subscription === "string"
            ? await stripe.subscriptions.retrieve(session.subscription)
            : session.subscription;

        // SECURITY: only the $249 employer plan, bought by this account, unlocks it.
        // Any other paid checkout (credits, course, single post, student plan) does not.
        const isOwnEmployerPlan =
          session.mode === "subscription" &&
          session.metadata?.subscriptionType === "company" &&
          String(session.metadata?.userId || "") === String(userId);
        if (!isOwnEmployerPlan) {
          return res
            .status(403)
            .json({ error: "This payment is not for the Pipeline & Recruiting Plan on this account." });
        }

        const isActive = sub?.status === "active" || sub?.status === "trialing";

        if (!isActive) {
          return res.status(400).json({ error: "Subscription is not active yet" });
        }

        await pool.query(
          `UPDATE users
           SET is_company_premium = true,
               company_subscription_id = COALESCE($1, company_subscription_id),
               company_subscription_status = COALESCE($2, 'active')
           WHERE id = $3`,
          [sub?.id || null, sub?.status || "active", userId]
        );
      } else {
        const existing = await pool.query(
          "SELECT company_subscription_status FROM users WHERE id = $1",
          [userId]
        );
        const status = existing.rows[0]?.company_subscription_status;
        if (status !== "active" && status !== "trialing") {
          return res.status(403).json({ error: "No active company subscription found" });
        }
        await pool.query(
          "UPDATE users SET is_company_premium = true WHERE id = $1",
          [userId]
        );
      }

      return res.json({ is_company_premium: true });
    } catch (err: any) {
      console.error("Error setting company premium:", err);
      return res.status(500).json({ error: "Failed to verify company subscription" });
    }
  })
);
//--------------------------------------------------------
//_____Webhook for stripe to capture subscriptions and cancelations
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

app.post(
  "/webhooks/stripe",
  express.raw({ type: "application/json" }),
  async (req: Request, res: Response) => {
    const sig = req.headers["stripe-signature"];

    if (!sig) {
      console.error("Missing Stripe signature");
      res.status(400).send("Missing Stripe signature");
      return;
    }

    let event: Stripe.Event;

    try {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } catch (err: any) {
      console.error("Webhook signature verification failed:", err.message);
      res.status(400).send(`Webhook Error: ${err.message}`);
      return;
    }

    try {
      switch (event.type) {
        case "checkout.session.completed": {
          // AI resume tailoring credit packs (one-time payments)
          const checkoutSession = event.data.object as any;
          if (checkoutSession?.metadata?.paymentType === "ai_resume_credits") {
            await grantCreditsFromSession(checkoutSession);
            console.log(`Granted AI resume credits for session ${checkoutSession.id}`);
          }
          if (checkoutSession?.metadata?.paymentType === "mini_course") {
            await grantMiniCourseFromSession(checkoutSession);
            console.log(`Granted mini course for session ${checkoutSession.id}`);
          }
          break;
        }
        case "customer.subscription.created":
        case "customer.subscription.updated":
        case "customer.subscription.deleted":
          const subscription = event.data.object as Stripe.Subscription;
          const userId = await findUserIdForSubscription(subscription);

          if (userId === null) {
            console.warn(`User not found for customer ID: ${subscription.customer}`);
            break;
          }

          const isActive = subscription.status === "active" || subscription.status === "trialing";

          // For the admin report only: a problem here must not block the member's access
          await recordSubscription(userId, subscription).catch((err) =>
            console.error("Failed to record subscription for the report:", err)
          );

          // Determine subscription type from metadata
          const subscriptionType = subscription.metadata?.subscriptionType || "student";

         if (subscriptionType === "company") {
              const metaCompanyId = subscription.metadata?.companyId || null;

              // Update company subscription fields on user
              await query(
                `UPDATE users
                  SET company_subscription_id = $1,
                      company_subscription_status = $2,
                      is_company_premium = $3
                  WHERE id = $4`,
                [subscription.id, subscription.status, isActive, userId]
              );

              console.log(
                `Updated company subscription for user ${userId} (companyId=${metaCompanyId}): subscription_id=${subscription.id}, status=${subscription.status}, is_company_premium=${isActive}`
              );
            } else {
                  // Default: update student subscription fields
                  await query(
                    `UPDATE users
                      SET subscription_id = $1,
                          subscription_status = $2,
                          is_premium = $3
                      WHERE id = $4`,
                    [subscription.id, subscription.status, isActive, userId]
                  );

                  console.log(
                    `Updated student subscription for user ${userId}: subscription_id=${subscription.id}, status=${subscription.status}, is_premium=${isActive}`
                  );
                }
                break;

                default:
                  console.log(`Unhandled event type: ${event.type}`);
              }
            } catch (err) {
              console.error("Error processing webhook event:", err);
              res.status(500).send("Internal Server Error");
              return;
            }

            res.status(200).send("Received");
          }
        );


//----- Pathfinder

// =========================
// YPropel AI tool Pathfinder Routes
// =========================

// POST /api/pathfinder - create a new assessment + AI recommendation
// =========================
// YPropelAI Pathfinder Route (POST)
// =========================

// =========================
// YPropelAI Pathfinder Route (POST)
// =========================

app.post(
  "/api/pathfinder",
  asyncHandler(async (req: Request, res: Response) => {
    // 🔹 Optional auth: try to decode token if provided, but don't block if missing
    const authHeader = req.headers["authorization"];
    let userId: number | null = null;

    if (authHeader && typeof authHeader === "string") {
      const token = authHeader.split(" ")[1];
      if (token) {
        try {
          const decoded = jwt.verify(token, JWT_SECRET) as {
            userId: number;
            email?: string;
            is_admin?: boolean;
          };
          userId = decoded.userId;
        } catch (err) {
          console.warn("Pathfinder: invalid token, continuing without userId");
        }
      }
    }

    const input = req.body;

    if (!input || typeof input !== "object") {
      return res.status(400).json({ error: "Invalid input" });
    }

    let assessmentId: number | null = null;
    let createdAt: string | null = null;

    // 1) If we have a valid userId, save raw input first
    if (userId) {
      const insertResult = await query(
        `
        INSERT INTO pathfinder_assessments (user_id, input, model_version)
        VALUES ($1, $2, $3)
        RETURNING id, created_at
        `,
        [userId, input, "pending"]
      );

      assessmentId = insertResult.rows[0].id;
      createdAt = insertResult.rows[0].created_at;
    }

    // 2) Call OpenAI for recommendation (Chat Completions API)
    const systemPrompt = `
You are YPropelAI. You help students discover majors and career directions based on:
- their location preferences
- what they love doing
- their school strengths and weaknesses
- their personal skills and energy style
- their life goals and constraints (budget, staying near family, etc.)

You must:
- Suggest 3–5 possible majors or fields.
- Explain why each fits this specific student.
- Provide a simple 6–12 month action plan.
- Encourage them to discuss with parents, counselors, mentors.
- Avoid any medical/mental health diagnoses.
- Avoid stereotypes and bias.

Respond ONLY in JSON, no markdown or extra text outside JSON.
`;

    const userPrompt = `
Student input JSON:
${JSON.stringify(input, null, 2)}

Return JSON with this shape:

{
  "topMajors": [
    {
      "field": "string",
      "confidence": "low" | "medium" | "high",
      "whyFit": "string",
      "exampleCareers": [
        { "title": "string", "description": "string" }
      ],
      "studyPlan": {
        "highSchool"?: ["..."],
        "university"?: ["..."]
      },
      "onlineCourseTopics": ["topic1", "topic2"],
      "actionChecklist6to12Months": ["step1", "step2"]
    }
  ],
  "globalNotes": "string",
  "safetyDisclaimer": "string"
}
`;

    const completion = await openai.chat.completions.create({
      model: "gpt-4.1-mini",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      response_format: { type: "json_object" },
    });

    const rawJSON = completion.choices[0].message.content;

    if (!rawJSON) {
      throw new Error("OpenAI returned empty content");
    }

    let recommendation: any;
    try {
      recommendation = JSON.parse(rawJSON);
    } catch (err) {
      console.error("AI JSON parse error in /api/pathfinder:", rawJSON);
      throw err;
    }

    // 3) If we have a userId and DB record, update it with the recommendation
    if (userId && assessmentId) {
      await query(
        `
        UPDATE pathfinder_assessments
        SET recommendation = $1, model_version = $2, updated_at = NOW()
        WHERE id = $3
        `,
        [recommendation, "gpt-4.1-mini", assessmentId]
      );
    }

    // 4) Return combined result (even if not stored in DB)
    return res.json({
      id: assessmentId,
      input,
      recommendation,
      createdAt,
      stored: Boolean(userId && assessmentId),
    });
  })
);


// -- GET /api/pathfinder/latest - latest result for this logged-in user
app.get(
  "/api/pathfinder/latest",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const result = await query(
      `
      SELECT *
      FROM pathfinder_assessments
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "No pathfinder results found" });
    }

    return res.json(result.rows[0]);
  })
);

// (Optional) GET /api/pathfinder/:id - fetch specific record for this user
app.get(
  "/api/pathfinder/:id",
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const id = Number(req.params.id);
    if (Number.isNaN(id)) {
      return res.status(400).json({ error: "Invalid id" });
    }

    const result = await query(
      `
      SELECT *
      FROM pathfinder_assessments
      WHERE id = $1 AND user_id = $2
      `,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Not found" });
    }

    return res.json(result.rows[0]);
  })
);

//---------------------------------------------------------------
//---DB check block
(async () => {
  try {
    const result = await query("SELECT current_database();");
    console.log("Connected to DB:", result.rows[0].current_database);
  } catch (err) {
    console.error("Error checking DB:", err);
  }
})();

//------------------ Admin: import jobs from company career pages ---------------
let companyImportRunning = false;

app.post(
  "/admin/jobs/company-import",
  authenticateToken,
  asyncHandler(async (req: any, res: any) => {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admins only" });
    if (companyImportRunning) return res.status(409).json({ error: "An import is already running." });

    companyImportRunning = true;
    try {
      const deps = {
        query, categorizeTitle, splitLocation,
        // companies.user_id is required: the admin running the import owns new companies
        getOrCreateCompanyByName: (name: string) => getOrCreateCompanyByName(name, req.user.userId),
      };
      const mode = ["hourly", "internship", "entry_level"].includes(req.body?.mode) ? req.body.mode : "early";
      const maxDays = Number(req.body?.maxDays) || undefined;
      // A few companies per request, so long lists do not time out
      const companies = companiesFor(mode === "hourly" ? "hourly" : "early", String(req.body?.group || ""));
      const offset = Math.max(0, Number(req.body?.offset) || 0);
      const summary = await importCompanyJobs(deps, req.body?.dryRun === true, companies.slice(offset, offset + 2), mode, maxDays);
      const next = offset + summary.processed;
      return res.json({ ...summary, total: companies.length, next: next < companies.length ? next : null });
    } finally {
      companyImportRunning = false;
    }
  })
);

//=====================================================================
//------------------ AI Resume Tailoring (premium) ---------------------
app.use("/ai-resume", createAiResumeRouter({ openai, stripe, authenticateToken }));
ensureAiResumeTables().catch((err) =>
  console.error("Failed to create AI resume tables:", err)
);
ensureMemberActivityTables()
  .then(() => backfillSubscriptions(stripe))
  .catch((err) => console.error("Failed to set up member activity tracking:", err));
//=====================================================================
//------------------ Shop: bulk add affiliate products ------------------
app.use("/admin/shop", createShopBulkRouter({ authenticateToken }));
ensureShopTables().catch((err) =>
  console.error("Failed to update shop tables:", err)
);
//=====================================================================
  registerSlowWorkdayRoutes(app, authenticateToken);
  registerCareerjetRoutes(app);
app.listen(port, () => {
  console.log(`Server running on http://localhost:${port}`);
  console.log("✅ All routes registered. Ready to receive requests.");
});
