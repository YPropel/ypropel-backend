import express, { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import axios from "axios";
import { query } from "../db";

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || "your_jwt_secret_key";

interface AuthRequest extends Request {
  user?: { userId: number; email?: string; isAdmin?: boolean };
}

function inferCategoriesFromTitle(title: string): string[] {
  if (!title) return [];
  const lowerTitle = title.toLowerCase();
  const matched: string[] = [];

  const addMatch = (cat: string) => {
    if (!matched.includes(cat)) matched.push(cat);
  };

  if (
    lowerTitle.includes("engineer") ||
    lowerTitle.includes("developer") ||
    lowerTitle.includes("software") ||
    lowerTitle.includes("qa") ||
    lowerTitle.includes("devops") ||
    lowerTitle.includes("data scientist") ||
    lowerTitle.includes("machine learning") ||
    lowerTitle.includes("ai") ||
    lowerTitle.includes("network") ||
    lowerTitle.includes("system administrator") ||
    lowerTitle.includes("database administrator") ||
    lowerTitle.includes("cloud")
  )
    addMatch("Engineering");

  if (
    lowerTitle.includes("marketing") ||
    lowerTitle.includes("social media") ||
    lowerTitle.includes("content") ||
    lowerTitle.includes("brand") ||
    lowerTitle.includes("public relations")
  )
    addMatch("Marketing");

  if (
    lowerTitle.includes("sales") ||
    lowerTitle.includes("business development") ||
    lowerTitle.includes("account manager")
  )
    addMatch("Sales");

  if (
    lowerTitle.includes("designer") ||
    lowerTitle.includes("graphic") ||
    lowerTitle.includes("ux") ||
    lowerTitle.includes("ui")
  )
    addMatch("Design");

  if (
    lowerTitle.includes("operations") ||
    lowerTitle.includes("project manager") ||
    lowerTitle.includes("logistics") ||
    lowerTitle.includes("procurement") ||
    lowerTitle.includes("supply chain")
  )
    addMatch("Operations");

  if (
    lowerTitle.includes("customer support") ||
    lowerTitle.includes("customer service") ||
    lowerTitle.includes("customer success")
  )
    addMatch("Customer Support");

  if (
    lowerTitle.includes("finance") ||
    lowerTitle.includes("accountant") ||
    lowerTitle.includes("controller") ||
    lowerTitle.includes("tax") ||
    lowerTitle.includes("payroll") ||
    lowerTitle.includes("analyst") ||
    lowerTitle.includes("investment")
  )
    addMatch("Finance");

  if (
    lowerTitle.includes("human resources") ||
    lowerTitle.includes("hr") ||
    lowerTitle.includes("recruiter")
  )
    addMatch("Human Resources");

  if (
    lowerTitle.includes("product manager") ||
    lowerTitle.includes("product owner") ||
    lowerTitle.includes("scrum master")
  )
    addMatch("Product Management");

  if (
    lowerTitle.includes("data analyst") ||
    lowerTitle.includes("data science") ||
    lowerTitle.includes("business intelligence")
  )
    addMatch("Data Science");

  return matched;
}

function mapCategoriesToValid(
  inferredCategories: string[],
  validCategories: string[]
): string[] {
  const result: string[] = [];
  for (const raw of inferredCategories) {
    if (!raw) continue;
    const match = validCategories.find(
      (cat) => cat.toLowerCase() === raw.trim().toLowerCase()
    );
    if (match && !result.includes(match)) {
      result.push(match);
    }
  }
  return result;
}

async function fetchJobCategories(): Promise<string[]> {
  const result = await query("SELECT name FROM job_categories");
  return result.rows.map((row) => row.name);
}

// Async wrapper to catch errors
function asyncHandler(
  fn: (req: AuthRequest, res: Response, next: NextFunction) => Promise<any>
) {
  return function (req: AuthRequest, res: Response, next: NextFunction) {
    fn(req, res, next).catch(next);
  };
}

// Authentication middleware
function authenticateToken(
  req: AuthRequest,
  res: Response,
  next: NextFunction
): void {
  const authHeader = req.headers["authorization"];
  const token = authHeader?.split(" ")[1];

  if (!token) {
    res.status(401).json({ error: "Unauthorized: No token provided" });
    return;
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      res.status(403).json({ error: "Forbidden: Invalid token" });
      return;
    }

    const payload = user as { userId: number; email?: string; is_admin?: boolean };

    req.user = {
      userId: payload.userId,
      email: payload.email,
      isAdmin: payload.is_admin || false,
    };

    next();
  });
}

// Admin-only middleware (returns void)
function adminOnly(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user?.isAdmin) {
    res.status(403).json({ error: "Access denied. Admins only." });
    return;
  }
  next();
}

// Protect all routes below this middleware with authentication
router.use(authenticateToken);

// Admin-only import entry-level jobs route
router.post(
  "/import-entry-jobs",
  adminOnly,
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const ADZUNA_APP_ID = process.env.ADZUNA_APP_ID!;
    const ADZUNA_APP_KEY = process.env.ADZUNA_APP_KEY!;
    const ADZUNA_COUNTRY = "us";

    const { keyword = "", location = "", page = 1 } = req.body;

    const includeKeywords = [
      "product manager",
      "software engineer",
      "data scientist",
      "data analyst",
      "developer",
      "business analyst",
      "product owner",
      "machine learning engineer",
      "ux designer",
    ];
    const excludeKeywords = [
      "cook",
      "customer support",
      "technician",
      "cashier",
      "driver",
      "security",
    ];

    function isValidJobTitle(title: string): boolean {
      const lowerTitle = title.toLowerCase();
      if (excludeKeywords.some((kw) => lowerTitle.includes(kw))) return false;
      return includeKeywords.some((kw) => lowerTitle.includes(kw));
    }

    console.log(`Starting import with keyword='${keyword}', location='${location}', page=${page}`);

    const adzunaUrl = `https://api.adzuna.com/v1/api/jobs/${ADZUNA_COUNTRY}/search/${page}?app_id=${ADZUNA_APP_ID}&app_key=${ADZUNA_APP_KEY}&results_per_page=50&max_days_old=30&content-type=application/json${keyword ? `&what=${encodeURIComponent(keyword)}` : ""}${location ? `&where=${encodeURIComponent(location)}` : ""}`;

    const response = await axios.get(adzunaUrl);
    const jobs = response.data.results;
    console.log(`Fetched ${jobs.length} jobs from Adzuna.`);

    const validCategories = await fetchJobCategories();

    let insertedCount = 0;

    for (const job of jobs) {
      console.log(`Processing job: ${job.title}`);

      if (!job.title || !isValidJobTitle(job.title)) {
        console.log(`Skipped job due to invalid title: ${job.title}`);
        continue;
      }

      const existing = await query(
        "SELECT id FROM jobs WHERE title = $1 AND company = $2 AND location = $3",
        [job.title, job.company?.display_name || null, job.location?.display_name || null]
      );

      if (existing.rows.length > 0) {
        console.log(`Job already exists: ${job.title} at ${job.company?.display_name}`);
        continue;
      }

      const loc = job.location || {};
      const city = loc.area ? loc.area[1] || null : null;
      const state = loc.area ? loc.area[2] || null : null;
      const country = loc.area ? loc.area[0] || null : null;

      const inferredCategoriesRaw = [
        ...(job.category?.label ? [job.category.label] : []),
        ...inferCategoriesFromTitle(job.title),
      ];
      const matchedCategories = mapCategoriesToValid(inferredCategoriesRaw, validCategories);
      const primaryCategory = matchedCategories[0] || null;

      try {
        await query(
          `INSERT INTO jobs (
            title, description, category, company, location, requirements,
            apply_url, posted_at, is_active, job_type, country, state, city
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            job.title,
            job.description,
            primaryCategory,
            job.company?.display_name || null,
            job.location?.display_name || null,
            null,
            job.redirect_url,
            job.created,
            true,
            "entry_level",
            country,
            state,
            city,
          ]
        );
        insertedCount++;
        console.log(`Inserted job: ${job.title}`);
      } catch (error) {
        console.error(`Error inserting job ${job.title}:`, error);
      }
    }

    console.log(`Import completed. Total inserted jobs: ${insertedCount}`);

    res.json({ success: true, inserted: insertedCount });
  })
);

export default router;