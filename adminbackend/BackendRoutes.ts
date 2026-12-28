import express, { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import axios from "axios";
import { query } from "../db";
import { registerCareerPageImport } from "../src/services/careerPageImport";

import Parser from "rss-parser";

const parser = new Parser({
  headers: {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)...",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.5",
    Connection: "keep-alive",
  },
});

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || "your_jwt_secret_key";

interface AuthRequest extends Request {
  user?: { userId: number; email?: string; isAdmin?: boolean };
}

function toSingleString(value: unknown): string {
  if (!value) return "";
  if (Array.isArray(value)) return value[0] || "";
  if (typeof value === "string") return value;
  return String(value);
}

function decodeHtmlEntities(text: string): string {
  if (!text) return "";
  return text
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/gi, "&");
}

function stripHtml(raw: string): string {
  if (!raw) return "";
  let text = decodeHtmlEntities(raw);
  if (text.includes("&lt;") || text.includes("&gt;") || text.includes("&amp;")) {
    text = decodeHtmlEntities(text);
  }

  return text
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function normalizeCountry(raw?: string): string {
  if (!raw) return "";
  const val = raw.trim().toLowerCase();
  if (["us", "usa", "united states", "united states of america"].includes(val)) {
    return "USA";
  }
  return raw.trim();
}

function normalizeJobType(raw: any, title: string): string {
  const combined = `${Array.isArray(raw) ? raw.join(" ") : raw || ""} ${title}`.toLowerCase();
  if (combined.includes("intern")) return "internship";
  if (combined.includes("part_time") || combined.includes("part-time") || combined.includes("hourly")) {
    return "hourly";
  }
  return "entry_level";
}

// Helper: Infer all matching categories based on job title keywords (mapped to your job_categories)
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

// Map inferred categories to valid categories fetched from DB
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

// Fetch job categories from the database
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

// Admin-only middleware
function adminOnly(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user?.isAdmin) {
    res.status(403).json({ error: "Access denied. Admins only." });
    return;
  }
  next();
}

// Protect all routes below this middleware with authentication
router.use(authenticateToken);

// ----------------- ADZUNA IMPORT -------------------
router.post(
  "/import-entry-jobs",
  adminOnly,
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const ADZUNA_APP_ID = process.env.ADZUNA_APP_ID!;
    const ADZUNA_APP_KEY = process.env.ADZUNA_APP_KEY!;
    const ADZUNA_COUNTRY = "us";

    const {
      keyword = "",
      location = "United States",
      pages = 6,
      job_type = "entry_level",
    } = req.body;

    const excludeKeywords = [
      "cook",
      "customer support",
      "technician",
      "cashier",
      "driver",
      "security",
      "hourly",
      "shift supervisor",
      "supervisor",
      "janitor",
    ];

    function isValidJobTitle(title: string): boolean {
      const lowerTitle = title.toLowerCase();
      return !excludeKeywords.some((kw) => lowerTitle.includes(kw));
    }

    let insertedCount = 0;

    // Fetch valid categories from DB
    const validCategories = await fetchJobCategories();

    for (let page = 1; page <= pages; page++) {
      console.log(`Fetching Adzuna page ${page}...`);

      const adzunaUrl = `https://api.adzuna.com/v1/api/jobs/${ADZUNA_COUNTRY}/search/${page}?app_id=${ADZUNA_APP_ID}&app_key=${ADZUNA_APP_KEY}&results_per_page=50&max_days_old=30&content-type=application/json${keyword ? `&what=${encodeURIComponent(keyword)}` : ""}${location ? `&where=${encodeURIComponent(location)}` : ""}`;

      const response = await axios.get(adzunaUrl);
      const jobs = response.data.results;
      console.log(`Fetched ${jobs.length} jobs from Adzuna.`);

      for (const job of jobs) {
        if (!job.title || !isValidJobTitle(job.title)) {
          console.log(`Skipped job due to excluded title: ${job.title}`);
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

        // Infer categories and map to DB categories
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
              job_type,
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
    }

    console.log(`Adzuna import completed. Total inserted jobs: ${insertedCount}`);

    res.json({ success: true, inserted: insertedCount });
  })
);

// ----------------- CAREERJET IMPORT -------------------
router.post(
  "/import-careerjet-jobs",
  adminOnly,
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const CAREERJET_AFFID = process.env.CAREERJET_AFFID!;

    const keyword = toSingleString(req.body.keyword) || "";
    const location = toSingleString(req.body.location) || "United States";
    const pages = Number(req.body.pages) || 10;
    const job_type = toSingleString(req.body.job_type) || "entry_level";

    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: "User not authenticated" });
    }

    let insertedCount = 0;

    const userIp = req.ip || (req.headers["x-forwarded-for"] as string) || "8.8.8.8";
    const userAgent = req.headers["user-agent"] || "ypropel-backend/1.0";

    const excludeKeywords = [
      "technician",
      "shift",
      "customer service",
      "hourly",
      "cook",
      "nurse",
    ];

    const includeKeywords = [
      "engineer",
      "software",
      "product manager",
      "finance",
      "accounting",
      "architect",
      "data science",
      "cyber security",
      "cybersecurity",
      "analyst",
      "developer",
      "consultant",
      "marketing",
      "sales",
      "business analyst",
      "quality assurance",
      "qa",
      "researcher",
      "designer",
      "project manager",
      "operations",
      "human resources",
      "hr",
      "recruiter",
      "legal",
      "compliance",
      "audit",
      "controller",
      "tax",
      "strategy",
      "planner",
      "administrator",
      "executive assistant",
      "account manager",
      "customer success",
      "content writer",
      "copywriter",
      "public relations",
      "communications",
      "trainer",
      "product owner",
      "scrum master",
      "software engineer",
      "business development",
      "ux designer",
      "ui designer",
      "graphic designer",
      "digital marketing",
      "social media",
      "information security",
      "network engineer",
      "system administrator",
      "database administrator",
      "cloud engineer",
      "financial analyst",
      "risk analyst",
      "portfolio manager",
      "operations manager",
      "supply chain",
      "logistics",
      "procurement",
      "technical writer",
      "event coordinator",
      "content strategist",
      "brand manager",
      "accountant",
      "tax specialist",
      "payroll",
      "business intelligence",
      "data analyst",
      "machine learning engineer",
      "ai engineer",
      "software developer",
      "devops engineer",
      "product specialist",
      "corporate trainer",
      "customer service manager",
      "marketing coordinator",
      "office manager",
      "financial controller",
      "investment analyst",
      "credit analyst",
      "legal assistant",
      "paralegal",
      "corporate communications",
      "editor",
      "auditor",
      "compliance officer",
      "market researcher",
      "quality control",
      "procurement specialist",
    ];

    function containsKeyword(text: string, keywords: string[]): boolean {
      const lowerText = text.toLowerCase();
      return keywords.some((kw) => lowerText.includes(kw));
    }

    const validCategories = await fetchJobCategories();

    for (let page = 1; page <= pages; page++) {
      console.log(`Fetching Careerjet page ${page}...`);

      const careerjetUrl = `http://public.api.careerjet.net/search?affid=${CAREERJET_AFFID}&keywords=${encodeURIComponent(
        keyword
      )}&location=${encodeURIComponent(location)}&pagesize=50&pagenumber=${page}&sort=relevance&user_ip=${encodeURIComponent(
        userIp
      )}&user_agent=${encodeURIComponent(userAgent)}`;

      try {
        const response = await axios.get(careerjetUrl, {
          headers: {
            "User-Agent": userAgent,
          },
        });

        const data = response.data;

        if (data.type === "ERROR") {
          console.error("Careerjet API error:", data.error);
          return res.status(500).json({ error: "Careerjet API error: " + data.error });
        }

        if (data.type === "JOBS" && data.jobs && Array.isArray(data.jobs)) {
          console.log(`Fetched ${data.jobs.length} jobs from Careerjet.`);

          for (const job of data.jobs) {
            if (!job.title) {
              console.log("Skipped job with missing title");
              continue;
            }

            if (containsKeyword(job.title, excludeKeywords)) {
              console.log(`Excluded job by exclude keyword: ${job.title}`);
              continue;
            }

            if (!containsKeyword(job.title, includeKeywords)) {
              console.log(`Skipped job - does not match include keywords: ${job.title}`);
              continue;
            }

            const locParts = (job.locations || "").split(",").map((s: string) => s.trim());
            const city = locParts[0] || null;
            const stateFull = locParts[1] || null;

            let stateAbbreviation: string | null = null;
            if (stateFull) {
              if (stateFull.length === 2) {
                stateAbbreviation = stateFull.toUpperCase();
              } else {
                const result = await query(
                  "SELECT abbreviation FROM us_states WHERE LOWER(name) = LOWER($1) LIMIT 1",
                  [stateFull]
                );
                if (result.rows.length > 0) {
                  stateAbbreviation = result.rows[0].abbreviation;
                }
              }
            }

            const inferredCategoriesRaw = inferCategoriesFromTitle(job.title);
            const matchedCategories = mapCategoriesToValid(inferredCategoriesRaw, validCategories);
            const primaryCategory = matchedCategories[0] || null;

            const existing = await query(
              "SELECT id FROM jobs WHERE title = $1 AND company = $2 AND location = $3",
              [job.title, job.company || null, job.locations || null]
            );

            if (existing.rows.length > 0) {
              console.log(`Job already exists: ${job.title} at ${job.company}`);
              continue;
            }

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
                  job.company || null,
                  job.locations || null,
                  null,
                  job.url,
                  new Date(job.date),
                  true,
                  job_type,
                  "United States",
                  stateAbbreviation,
                  city,
                ]
              );
              insertedCount++;
              console.log(`Inserted internship job: ${job.title}`);
            } catch (error) {
              console.error(`Error inserting internship job ${job.title}:`, error);
            }
          }
        }
      } catch (error) {
        console.error("Error fetching Careerjet internship jobs data:", error);
      }
    }

    console.log(`Careerjet internship jobs import completed. Total inserted jobs: ${insertedCount}`);

    res.json({ success: true, inserted: insertedCount });
  })
);

// ----------------- SIMPLYHIRED IMPORT -------------------
router.post(
  "/import-simplyhired-jobs",
  adminOnly,
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const parser = new Parser();
    const { q = "software engineer", location = "" } = req.body;

    const baseUrl = "https://www.simplyhired.com/search/rss";
    const urlParams = new URLSearchParams();
    urlParams.append("q", q);
    if (location) urlParams.append("l", location);

    const rssUrl = req.body.rssUrl;
    if (!rssUrl) {
      return res.status(400).json({ error: "rssUrl parameter is required." });
    }
    const feed = await parser.parseURL(rssUrl);

    const validCategories = await fetchJobCategories();

    let inserted = 0;
    let updated = 0;

    for (const item of feed.items) {
      const sourceJobId = item.guid || item.link || "";

      if (!sourceJobId) continue;

      const existing = await query(
        "SELECT id FROM jobs WHERE source_job_id = $1 LIMIT 1",
        [sourceJobId]
      );

      const feedCategories = Array.isArray(item.categories)
        ? item.categories.map((c) => String(c || "").trim()).filter(Boolean)
        : [];
      const matchedCategories = mapCategoriesToValid(
        [...feedCategories, ...inferCategoriesFromTitle(item.title || "")],
        validCategories
      );
      const primaryCategory = matchedCategories[0] || null;

      let jobLocation = "onsite";
      const textToCheck = `${item.title} ${item.contentSnippet}`.toLowerCase();
      if (textToCheck.includes("remote")) jobLocation = "remote";
      else if (textToCheck.includes("hybrid")) jobLocation = "hybrid";

      const jobData = {
        title: item.title || "",
        description: item.content || "",
        category: primaryCategory,
        categories: matchedCategories,
        company: item.creator || item["dc:creator"] || "Unknown",
        location: jobLocation,
        requirements: "",
        apply_url: item.link || "",
        posted_by: req.user?.userId || 1,
        posted_at: item.pubDate ? new Date(item.pubDate) : new Date(),
        is_active: true,
        expires_at: null,
        salary: "",
        job_type: "",
        country: "",
        state: "",
        city: "",
        source_job_id: sourceJobId,
      };

      if (existing.rows.length === 0) {
        await query(
          `INSERT INTO jobs (
            title, description, category, company, location, requirements,
            apply_url, posted_by, posted_at, is_active, expires_at, salary, job_type,
            country, state, city, source_job_id
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            jobData.title,
            jobData.description,
            jobData.category,
            jobData.company,
            jobData.location,
            jobData.requirements,
            jobData.apply_url,
            jobData.posted_by,
            jobData.posted_at,
            jobData.is_active,
            jobData.expires_at,
            jobData.salary,
            jobData.job_type,
            jobData.country,
            jobData.state,
            jobData.city,
            jobData.source_job_id,
          ]
        );
        inserted++;
      } else {
        updated++;
      }
    }

    res.json({ message: `SimplyHired import complete. Inserted: ${inserted}, Updated: ${updated}` });
  })
);

// ----------------- EXTRACT JOB FROM URL -------------------
router.post(
  "/extract-job-from-url",
  adminOnly,
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
    if (!rawUrl) {
      return res.status(400).json({ error: "Job URL is required" });
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return res.status(400).json({ error: "Invalid URL format" });
    }

    const extracted: {
      title: string;
      company: string;
      description: string;
      requirements: string;
      location: string;
      country: string;
      state: string;
      city: string;
      salary: string;
      job_type: string;
      expires_at: string;
      apply_url: string;
      category: string;
      categories: string[];
    } = {
      title: "",
      company: "",
      description: "",
      requirements: "",
      location: "",
      country: "",
      state: "",
      city: "",
      salary: "",
      job_type: "entry_level",
      expires_at: "",
      apply_url: rawUrl,
      category: "",
      categories: [],
    };

    try {
      const ghMatch = parsedUrl.hostname.includes("greenhouse.io")
        ? parsedUrl.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/)
        : null;

      if (ghMatch) {
        const [, boardToken, jobId] = ghMatch;
        const { data } = await axios.get(
          `https://boards-api.greenhouse.io/v1/boards/${boardToken}/jobs/${jobId}`
        );
        extracted.title = data.title || "";
        extracted.company =
          data.company_name ||
          boardToken.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
        extracted.description = stripHtml(data.content || "");
        extracted.apply_url = data.absolute_url || rawUrl;

        const locName = data.location?.name || "";
        if (/remote/i.test(locName)) extracted.location = "Remote";
        else if (/hybrid/i.test(locName)) extracted.location = "Hybrid";
        else if (locName) extracted.location = "Onsite";

        const parts = locName.split(",").map((s: string) => s.trim());
        if (parts.length >= 2) {
          extracted.city = parts[0];
          if (parts[1].length === 2) {
            extracted.state = parts[1].toUpperCase();
            extracted.country = "USA";
          } else {
            extracted.country = normalizeCountry(parts[parts.length - 1]);
          }
        }
      }

      if (!extracted.title) {
        const pageRes = await axios.get(rawUrl, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            Accept: "text/html,application/xhtml+xml",
          },
          timeout: 12000,
        });

        const html: string = typeof pageRes.data === "string" ? pageRes.data : "";
        const ldBlocks = [
          ...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi),
        ];
        let jobPosting: any = null;

        for (const match of ldBlocks) {
          try {
            const parsed = JSON.parse(match[1].trim());
            const items = Array.isArray(parsed)
              ? parsed
              : parsed["@graph"]
              ? parsed["@graph"]
              : [parsed];
            const found = items.find(
              (item: any) =>
                item &&
                (item["@type"] === "JobPosting" ||
                  (Array.isArray(item["@type"]) && item["@type"].includes("JobPosting")))
            );
            if (found) {
              jobPosting = found;
              break;
            }
          } catch {
            // Skip malformed JSON-LD block
          }
        }

        if (jobPosting) {
          extracted.title = stripHtml(jobPosting.title || "");
          extracted.company = stripHtml(
            typeof jobPosting.hiringOrganization === "string"
              ? jobPosting.hiringOrganization
              : jobPosting.hiringOrganization?.name || ""
          );
          extracted.description = stripHtml(jobPosting.description || "");
          extracted.requirements = stripHtml(
            [
              jobPosting.qualifications,
              jobPosting.experienceRequirements,
              jobPosting.educationRequirements,
              jobPosting.skills,
            ]
              .filter(Boolean)
              .map((v) => (typeof v === "string" ? v : v.description || v.name || ""))
              .join("\n")
          );

          if (jobPosting.validThrough) {
            extracted.expires_at = String(jobPosting.validThrough).split("T")[0];
          }

          const locType = String(jobPosting.jobLocationType || "").toUpperCase();
          if (locType.includes("TELECOMMUTE") || /remote/i.test(extracted.title)) {
            extracted.location = "Remote";
          } else {
            extracted.location = "Onsite";
          }

          const jobLoc = Array.isArray(jobPosting.jobLocation)
            ? jobPosting.jobLocation[0]
            : jobPosting.jobLocation;
          const addr = jobLoc?.address;
          if (addr) {
            extracted.city = addr.addressLocality || "";
            extracted.state = (addr.addressRegion || "").trim();
            extracted.country = normalizeCountry(
              typeof addr.addressCountry === "string"
                ? addr.addressCountry
                : addr.addressCountry?.name
            );
          }

          const baseSalary = jobPosting.baseSalary;
          if (baseSalary) {
            const val = baseSalary.value;
            const currency = baseSalary.currency || "USD";
            const unit = val?.unitText ? `/${val.unitText.toLowerCase()}` : "";
            if (val?.minValue && val?.maxValue) {
              extracted.salary = `${currency} ${val.minValue} - ${val.maxValue}${unit}`;
            } else if (val?.value) {
              extracted.salary = `${currency} ${val.value}${unit}`;
            }
          }

          extracted.job_type = normalizeJobType(jobPosting.employmentType, extracted.title);
        } else {
          const ogTitle =
            html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
            html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ||
            "";
          const ogSite =
            html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
            "";
          const ogDesc =
            html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
            "";

          extracted.title = stripHtml(ogTitle);
          extracted.company = stripHtml(ogSite);
          extracted.description = stripHtml(ogDesc);
          extracted.job_type = normalizeJobType("", extracted.title);
        }
      }

      if (extracted.title) {
        const validCategories = await fetchJobCategories();
        const inferred = inferCategoriesFromTitle(extracted.title);
        const mapped = mapCategoriesToValid(inferred, validCategories);
        extracted.categories = mapped;
        if (mapped.length > 0) {
          extracted.category = mapped[0];
        }
      }

      res.json(extracted);
    } catch (err: any) {
      console.error("❌ Failed to extract job from URL:", err.message || err);
      res.status(400).json({
        error: "Could not fetch or parse that job URL. Try a direct company or ATS job link.",
      });
    }
  })
);

// ----------------- IMPORT ALL JOBS FROM A CAREER PAGE LINK -------------------
registerCareerPageImport(router, adminOnly);

export default router;