// Live hourly job search from Careerjet's partner API, shown on /jobs?type=hourly.
// Careerjet's API is a live search: each request must carry the visitor's own IP address and browser
// (user agent) and the page that shows the results. So jobs are fetched when a visitor opens the page,
// never bulk-imported or saved to the database. Clicks go through Careerjet's tracking links (that is how
// the publisher account earns). Key: Render environment variable CAREERJET_API_KEY.

const API = "https://search.api.careerjet.net/v4/query";
const PAGE_URL = "https://www.ypropel.com/jobs?type=hourly";
const INSURANCE = /\b(insurance|insurer|underwrit\w*|claims?|actuar\w*|reinsurance)\b/i;

// Well-known hourly employers (YPropel shows only these). Matched as whole words inside the company name.
const KNOWN = [
  "7-Eleven", "Ace Hardware", "Advance Auto Parts", "Albertsons", "Aldi", "AMC Theatres", "Amazon", "Apple",
  "Applebee's", "Arby's", "Aritzia", "AutoZone", "Avis", "Bass Pro Shops", "Bath & Body Works", "Best Buy",
  "BJ's Wholesale", "Burger King", "Buffalo Wild Wings", "Cabela's", "Carmax", "Chick-fil-A", "Chili's",
  "Chipotle", "Chuck E. Cheese", "Cinemark", "Circle K", "Costco", "Cracker Barrel", "CVS", "Dave & Buster's",
  "Dick's Sporting Goods", "Dollar General", "Dollar Tree", "Domino's", "DoorDash", "Dunkin", "FedEx",
  "Five Below", "Foot Locker", "GameStop", "Gap", "Goodwill", "H-E-B", "Hertz", "Hilton", "Hobby Lobby",
  "Home Depot", "Hy-Vee", "IHOP", "IKEA", "In-N-Out", "Instacart", "J.Crew", "JCPenney", "Jersey Mike's",
  "Kohl's", "Kroger", "L.L.Bean", "Levi's", "Little Caesars", "Lowe's", "Lululemon", "Macy's", "Marriott",
  "McDonald's", "Meijer", "Michaels", "Nike", "Nordstrom", "Old Navy", "Olive Garden", "Panda Express",
  "Panera", "Papa John's", "Petco", "PetSmart", "Pizza Hut", "Publix", "RaceTrac", "REI", "Ross", "Safeway",
  "Sam's Club", "Sephora", "Sheetz", "Six Flags", "Sonic", "Southwest Airlines", "Sprouts", "Starbucks",
  "Subway", "Sweetgreen", "Taco Bell", "Target", "TJ Maxx", "TJX", "Trader Joe's", "Uber", "Ulta", "UPS",
  "United Parcel Service", "U-Haul", "Walgreens", "Walmart", "Wawa", "Wegmans", "Wendy's", "Whole Foods",
  "Wingstop", "YMCA", "Zara",
];
const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9&'+-]+/g, " ").trim();
const KNOWN_NORM = KNOWN.map(norm);
export const isKnownEmployer = (company = "") => {
  const c = ` ${norm(company)} `;
  return KNOWN_NORM.some((k) => c.includes(` ${k} `));
};

// Small guard so one visitor cannot use up the API allowance
const hits = new Map<string, number[]>();
function tooMany(ip: string) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 20;
}

async function careerjet(params: Record<string, string>, ip: string, agent: string) {
  const key = process.env.CAREERJET_API_KEY;
  if (!key) throw new Error("CAREERJET_API_KEY is not set");
  const url = `${API}?${new URLSearchParams({ locale_code: "en_US", user_ip: ip, user_agent: agent, ...params })}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`,
      "Content-Type": "application/json",
      Referer: PAGE_URL,
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Careerjet HTTP ${res.status}`);
  return res.json();
}

const text = (v: any) => (Array.isArray(v) ? v.join("; ") : typeof v === "string" ? v : "");
const clean = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim();

export function registerCareerjetRoutes(app: any) {
  // GET /careerjet/hourly?keywords=cashier&location=Dallas, TX&page=1&all=1
  app.get("/careerjet/hourly", async (req: any, res: any) => {
    const ip = String(req.ip || req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const agent = String(req.headers["user-agent"] || "");
    if (!ip || !agent) return res.status(400).json({ error: "Missing visitor details" });
    if (tooMany(ip)) return res.status(429).json({ error: "Too many searches, please wait a minute." });

    const keywords = String(req.query.keywords || "").slice(0, 80).trim() || "part time";
    const location = String(req.query.location || "").slice(0, 80).trim() || "United States";
    const page = Math.min(9, Math.max(1, Number(req.query.page) || 1));
    const knownOnly = req.query.all !== "1";
    try {
      const data = await careerjet(
        { keywords, location, sort: "date", page_size: "100", offset: String((page - 1) * 100) }, ip, agent);
      const jobs = (data.jobs || [])
        .map((j: any) => ({
          title: clean(j.title || ""), company: clean(j.company || ""), location: clean(text(j.locations)),
          salary: clean(text(j.salary)), date: j.date || "", description: clean(j.description || ""), url: j.url,
        }))
        .filter((j: any) => j.url && j.title && !INSURANCE.test(`${j.title} ${j.company}`))
        .filter((j: any) => !knownOnly || isKnownEmployer(j.company));
      res.json({ jobs, page, pages: Math.min(9, Number(data.pages) || 1), hits: Number(data.hits) || 0 });
    } catch (err: any) {
      console.warn("Careerjet search failed:", err.message);
      res.status(502).json({ error: "Hourly job search is not available right now." });
    }
  });
}
