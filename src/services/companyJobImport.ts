// Admin-run import of internships and entry-level jobs from public company career feeds.
import sources from "./jobSources.json";
import hourlySources from "./hourlySources.json";
// Job-type groups shown on the admin page: well-known companies, plus which job titles belong in the group
import roleGroups from "./roleGroups.json";

// "early" = internships and entry level together; "internship" and "entry_level" import one type each
export type Mode = "early" | "internship" | "entry_level" | "hourly";

const HOURLY = /\b(part[- ]?time|seasonal|crew|cashier|barista|team member|(sales|store|retail) associate|host(ess)?|server|busser|dishwasher|food runner|stocker|stocking|lifeguard|attendant|guest advocate|sales floor)\b/i;
const NOT_HOURLY = /\b(manager|supervisor|lead|leader|senior|sr|director|intern|internship|driver|cdl|bartender|nurse|rn|pharmac\w*|therapist|engineer|developer|administrator|security|keyholder|key holder|full[- ]time)\b/i;
// Roles that state an adult minimum age are left out of the hourly import
const ADULTS_ONLY = /\b(at least|minimum( age)?( of)?|must be)\s*(18|19|21)\b|\b(18|21)\s*(\+|years of age|years or older|or older)/i;
const rejected = new Set<string>(); // adults-only jobs already checked since the server started
const MAX_LOOKUPS = 25; // new Workday jobs read per company per run
// Insurance jobs are never imported (Rania, Dec 18)
const INSURANCE = /\b(insurance|insurer|underwrit\w*|claims?|actuar\w*|reinsurance)\b/i;

const HOURLY_CATEGORIES: [RegExp, ...string[]][] = [
  [/\b(crew|barista|host(ess)?|server|busser|dishwasher|food|kitchen|cook)\b/i, "Food Service"],
  [/\b(stocker|stocking|warehouse|fulfillment|unloader|package)\b/i, "Warehouse & Fulfillment", "Retail"],
  [/\b(cashier|sales|store|retail|guest advocate|merchandise|team member)\b/i, "Retail"],
  [/\b(lifeguard|recreation)\b/i, "Events & Recreation"],
];

type Deps = {
  query: (text: string, params?: any[]) => Promise<any>;
  categorizeTitle: (title: string) => string;
  splitLocation: (raw: string) => { city: string | null; state: string | null; country: string | null };
  getOrCreateCompanyByName: (name: string, ownerUserId: number | null) => Promise<{ id: number | null }>;
};
type Source = { name: string; ats: string; token: string; group?: string; titleFilter?: RegExp };
type Found = { id: string; title: string; location: string; url: string; description: string; ageDays?: number; details?: () => Promise<{ location: string; description: string }> };

const INTERN = /\b(intern|interns|internship|co-?op)\b/i;
const ENTRY = /\b(entry[- ]level|new grad(uate)?|graduate program|junior|jr\.?|apprentice(ship)?|early career|trainee|nurse resident|nurse residency|residency program)(?!\w)/i;
const SENIOR = /\b(senior|sr|staff|principal|lead|director|head|manager|vp|II|III|IV)\b/i;

export function classify(title: string): "internship" | "entry_level" | null {
  if (INTERN.test(title)) return "internship";
  if (ENTRY.test(title) && !SENIOR.test(title)) return "entry_level";
  return null;
}

const decode = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");

const toText = (html: string) =>
  decode(decode(html || "").replace(/<\/(p|li|h\d|div)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""))
    .replace(/\n{3,}/g, "\n\n").trim();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// When Workday keeps answering HTTP 429 (too many requests), Workday companies wait a few minutes.
// The admin page then tries those companies again by itself once the wait is over.
// Each Workday site (tenant) gets its own pause, so one busy site no longer holds back all the others.
export const workday = { pausedUntil: new Map<string, number>() };
const tenantOf = (s: Source) => s.token.split("/")[0];
// When several different Workday sites say "slow down" within a few minutes, Workday is limiting our server
// as a whole, so every Workday company is set aside at once instead of each one being tried and refused.
const busySites = new Map<string, number>(); // tenant -> time of its last HTTP 429
const ALL_BUSY_AFTER = 3;
const allWorkdayBusyUntil = () => {
  const recent = [...busySites.values()].filter((t) => Date.now() - t < WORKDAY_COOLDOWN_MS);
  return recent.length >= ALL_BUSY_AFTER ? Math.max(...recent) + WORKDAY_COOLDOWN_MS : 0;
};
const pausedFor = (s: Source) =>
  Math.max(0, Math.max(workday.pausedUntil.get(tenantOf(s)) || 0, allWorkdayBusyUntil()) - Date.now());
const WORKDAY_COOLDOWN_MS = 3 * 60 * 1000;
// Workday refuses rapid requests (HTTP 429). Measured Dec 28: about 3 requests a minute from one server
// get through; more and Workday blocks every Workday site for about a minute. The slow import stays under that.
export const pace = { gapMs: 1500, retryMs: 5000, slowGapMs: 25000, slowBlockedMs: 90000 };

// Requests to the same Workday site wait their turn, a short gap apart. Different sites run at the same time.
const siteQueue = new Map<string, Promise<void>>();
// Workday sites read by the slow background import get a longer gap between requests
export const slowTenants = new Set<string>();
function waitTurn(url: string): Promise<void> {
  const host = new URL(url).host;
  const slow = slowTenants.has(host.split(".")[0]);
  // The limit covers all of Workday, so slow requests share one line across every Workday site
  const line = slow ? "all-workday" : host;
  const prev = siteQueue.get(line) || Promise.resolve();
  const next = prev.then(() => sleep(slow ? pace.slowGapMs : pace.gapMs));
  siteQueue.set(line, next);
  return prev;
}

async function getJson(url: string, body?: object, attempt = 0): Promise<any> {
  const workday = url.includes(".myworkdayjobs.com");
  if (workday) await waitTurn(url);
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers: { "User-Agent": "YpropelJobBot/1.0 (+https://www.ypropel.com)", Accept: "application/json",
      "Content-Type": "application/json" },
    signal: AbortSignal.timeout(30000),
  });
  const slow = workday && slowTenants.has(new URL(url).host.split(".")[0]);
  if (res.status === 429 && slow && attempt < 3) {
    // Slow import: Workday is cooling down. Wait it out and ask again, instead of skipping the company.
    await sleep(pace.slowBlockedMs);
    return getJson(url, body, attempt + 1);
  }
  if (res.status === 429 && !slow && attempt < 1) {
    // One short wait, then give up on this company for now: the admin page tries it again later.
    // (Long waits here made each run take far too long.)
    const asked = Number(res.headers?.get("retry-after")) * 1000;
    await sleep(Math.min(asked || pace.retryMs, 10000));
    return getJson(url, body, attempt + 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// How many days ago a job was posted. Undefined if the feed does not say.
const ageFrom = (date?: string | number) => {
  const time = date ? new Date(date).getTime() : NaN;
  return Number.isNaN(time) ? undefined : (Date.now() - time) / 86400000;
};
// Workday only gives text such as "Posted Today" or "Posted 3 Days Ago"
export const workdayAge = (text = "") =>
  /today/i.test(text) ? 0 : /yesterday/i.test(text) ? 1 : Number(text.match(/(\d+)\+? days? ago/i)?.[1] ?? NaN);

async function fetchJobs({ ats, token }: Source, mode: Mode): Promise<Found[]> {
  const terms = mode === "hourly" ? HOURLY_TERMS : mode === "internship" ? INTERN_TERMS : mode === "entry_level" ? ENTRY_TERMS : WORKDAY_TERMS;
  if (ats === "greenhouse") {
    const d = await getJson(`https://boards-api.greenhouse.io/v1/boards/${token}/jobs?content=true`);
    return d.jobs.map((j: any) => ({ id: String(j.id), title: j.title, location: j.location?.name || "",
      url: j.absolute_url, description: toText(j.content), ageDays: ageFrom(j.first_published) }));
  }
  if (ats === "lever") {
    const d = await getJson(`https://api.lever.co/v0/postings/${token}?mode=json`);
    return d.map((j: any) => ({ id: j.id, title: j.text, location: j.categories?.location || "",
      url: j.hostedUrl, description: j.descriptionPlain || "", ageDays: ageFrom(j.createdAt) }));
  }
  if (ats === "ashby") {
    const d = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${token}`);
    return d.jobs.filter((j: any) => j.isListed !== false).map((j: any) => ({ id: j.id, title: j.title,
      location: j.location || "", url: j.jobUrl, description: j.descriptionPlain || "", ageDays: ageFrom(j.publishedAt) }));
  }
  if (ats === "workday") {
    const slow = slowTenants.has(token.split("/")[0]);
    return fetchWorkday(token, slow ? SLOW_TERMS[mode] || terms : terms, slow);
  }
  throw new Error(`Unknown system "${ats}"`);
}

// Workday token is "tenant/wdN/site", taken from https://tenant.wdN.myworkdayjobs.com/site
const WORKDAY_TERMS = ["intern", "new grad", "entry level", "junior", "early career", "residency", "trainee"];
const INTERN_TERMS = ["intern", "co-op"]; // fewer searches = fewer Workday requests
const ENTRY_TERMS = ["new grad", "entry level", "early career", "junior", "residency"];
const HOURLY_TERMS = ["part time", "seasonal", "cashier", "crew member", "team member", "sales associate"];
const WORKDAY_PAGES = 2;
// Slow import: fewer, bigger searches so each company needs only about 10-15 requests
const SLOW_TERMS: Record<string, string[]> = {
  hourly: ["part time", "team member", "cashier"], internship: ["intern"], entry_level: ["entry level", "new grad", "early career"],
};
const SLOW_LOOKUPS = 12; // new Workday jobs read per company by the slow background import // 20 jobs per page, per search term

async function fetchWorkday(token: string, terms: string[], slow = false): Promise<Found[]> {
  const [tenant, wd, site] = token.split("/");
  const host = `https://${tenant}.${wd}.myworkdayjobs.com`;
  const api = `${host}/wday/cxs/${tenant}/${site}`;
  const found = new Map<string, Found>();
  let truncated = false;

  for (const searchText of terms) {
    for (let page = 0; ; page++) {
      // The slow background import can afford to read more pages
      // The slow import reads 3 pages when it has one search, 1 page when it has several
      if (page === (slow ? (terms.length === 1 ? 3 : 1) : WORKDAY_PAGES)) { truncated = true; break; }
      let d: any;
      try {
        d = await getJson(`${api}/jobs`, { appliedFacets: {}, limit: 20, offset: page * 20, searchText });
      } catch (err: any) {
        if (!found.size || /HTTP 429/.test(err?.message || "")) throw err;
        truncated = true; // keep what was already read
        break;
      }
      for (const j of d.jobPostings || []) {
        if (!j.externalPath) continue;
        found.set(j.externalPath, {
          id: j.externalPath, title: j.title, location: j.locationsText || "",
          url: `${host}/${site}${j.externalPath}`, description: "", ageDays: workdayAge(j.postedOn),
          details: async () => {
            const info = (await getJson(`${api}${j.externalPath}`)).jobPostingInfo;
            const country: string = info.country?.descriptor || "";
            const location = /United States/i.test(country) ? `${info.location}, United States`
              : country ? `${info.location}, ${country}` : info.location;
            // A job whose main location is abroad is skipped
            return { location: country && !/United States/i.test(country) ? "" : location,
              description: toText(info.jobDescription) };
          },
        });
      }
      if ((d.jobPostings || []).length < 20) break;
    }
  }
  const list = [...found.values()];
  // If we could not read every result, do not treat missing jobs as closed
  return Object.assign(list, { truncated });
}

// Each rule lists category names to try, in order; the first one found in job_categories is used.
// Every rule that matches the title adds a category (up to MAX_CATEGORIES). The first one is the main category.
const MAX_CATEGORIES = 3;
const CATEGORIES: [RegExp, ...string[]][] = [
  [/\b(machine learning|ml engineer|deep learning)\b/i, "Machine Learning Engineering", "Artificial Intelligence"],
  [/\b(ai|artificial intelligence|llm|genai)\b/i, "Artificial Intelligence"],
  [/\bdata scien(ce|tist)/i, "Data Science"],
  [/\bdata engineer/i, "Data Engineering"],
  [/\bbusiness intelligence\b/i, "Business Intelligence"],
  [/\bmarketing (analy\w*|insights)\b/i, "Marketing Analysis"],
  [/\b(data|analytics)\b/i, "Data Analysis", "Data / Analytics"],
  [/\bquantitative\b/i, "Quantitative & Statistical Analysis"],
  [/\btax\b/i, "Tax Services", "Accounting"],
  [/\b(audit\w*|assurance)\b/i, "Audit and Assurance", "Accounting"],
  [/\b(accounting|accountant|accounts (payable|receivable)|bookkeep\w*|cpa)\b/i, "Accounting"],
  [/\b(banking|banker|bank teller|teller)\b/i, "Banking"],
  [/\b(wealth|investment|portfolio|asset management|private equity|equity research)\b/i, "Wealth & Investment Management", "Finance"],
  [/\b(finance|financial|treasury)\b/i, "Finance"],
  [/\b(real estate|leasing|property management)\b/i, "Real Estate"],
  [/\beconom\w*/i, "Economics"],
  [/\b(nurse|nursing|rn|lpn)\b/i, "Nursing", "Health"],
  [/\b(pharmacy|pharmacist)\b/i, "Pharmacy", "Health"],
  [/\b(physical|occupational) therap/i, "Physical & Occupational Therapy", "Health"],
  [/\bdental\b/i, "Dental & Allied Health", "Health"],
  [/psycholog|psychiatr|behaviou?ral/i, "Psychology", "Health"],
  [/counsel(or|ing)|therapist|mental health/i, "Therapy & Counseling", "Psychology"],
  [/\bpublic health\b/i, "Public Health", "Health"],
  [/\b(health ?care admin\w*|patient (access|registration)|medical (office|records|billing|coding))\b/i, "Healthcare Administration"],
  [/\bhospital\b/i, "Hospitals"],
  [/\b(medical|clinical|patient|radiolog\w*|physician)\b/i, "Medical", "Health"],
  [/\b(social work\w*|social services|case manage\w*)\b/i, "Social Services"],
  [/\b(nonprofit|non-profit|volunteer|community (outreach|engagement))\b/i, "Non-Profit & Community"],
  [/\b(hr|human resources)\b/i, "Human Resources"],
  [/\bpeople (operations|partner|team)\b/i, "People Operations", "Human Resources"],
  [/\b(recruit\w*|talent)\b/i, "Recruiting & Talent Acquisition", "Human Resources"],
  [/\b(organizational development|change management)\b/i, "Organizational Development"],
  [/\bsocial media\b/i, "Social Media", "Digital Marketing"],
  [/\b(digital marketing|seo)\b/i, "Digital Marketing", "Marketing"],
  [/\b(marketing|brand|growth|advertising)\b/i, "Marketing"],
  [/\bpublic relations\b/i, "Public Relations"],
  [/\b(communications?)\b/i, "Communication"],
  [/\b(journalis\w*|editorial|news|media)\b/i, "Journalism & Media"],
  [/\b(producer|editor|editing)\b/i, "Producing & Editing"],
  [/\bcontent\b/i, "Digital Content"],
  [/\b(video|animation)\b/i, "Animation & Video"],
  [/\b(creative|copywrit\w*|art director)\b/i, "Creative"],
  [/\b(music\w*|theat(er|re)|dancer|fine arts|performing)\b/i, "Performing & Fine Arts"],
  [/\b(fashion|apparel|textile|industrial design\w*)\b/i, "Fashion & Industrial Design"],
  [/\b(architectural|interior design\w*)\b/i, "Architecture & Interior Design"],
  [/\bgraphic\b/i, "Graphic Design", "Design"],
  [/\b(ux|ui|user experience)\b/i, "UX / UI Design", "Design"],
  [/\bdesign\w*/i, "Design"],
  [/\b(game|embedded|firmware)\b/i, "Game & Embedded Development"],
  [/\b(web|mobile|ios|android|front[- ]?end) (developer|engineer\w*)\b/i, "Web & Mobile Development", "Software Engineering"],
  [/\b(quality assurance|qa|test engineer)\b/i, "Quality Assurance & Testing"],
  [/\b(software|developer)\b/i, "Software Engineering", "Information Technology"],
  [/\b(cyber\w*|security engineer|information security)\b/i, "Cyber Security"],
  [/\b(cloud|network engineer\w*|devops|sre|site reliability)\b/i, "Cloud & Network Engineering"],
  [/\b(help ?desk|it support|desktop support|technical support)\b/i, "IT Support & Help Desk", "Customer Support"],
  [/\b(telecom\w*|wireless)\b/i, "Telecommunications"],
  [/\bbiomedical\b/i, "Biomedical Engineering"],
  [/\bchemical engineer/i, "Chemical Engineering"],
  [/\bindustrial engineer/i, "Industrial Engineering"],
  [/\b(aerospace|propulsion|avionics)\b/i, "Aerospace & Energy Engineering"],
  [/\bmechanical\b/i, "Mechanical Engineering"],
  [/\belectrical\b/i, "Electrical Engineering"],
  [/\b(civil|structural)\b/i, "Civil & Structural Engineering"],
  [/\bhardware\b/i, "Hardware Engineering"],
  [/\b(construction|estimator)\b/i, "Construction"],
  [/\b(manufacturing|assembl\w*|machine operator)\b/i, "Manufacturing"],
  [/\b(electrician|plumber|welder|machinist|carpenter|hvac)\b/i, "Skilled Trades"],
  [/\b(environmental health|ehs|safety)\b/i, "Environment, Health & Safety"],
  [/\b(environmental|geolog\w*|hydrolog\w*|sustainability|climate)\b/i, "Environmental & Earth Science"],
  [/\bchemist\w*/i, "Chemistry"],
  [/\bphysic(s|ist)\b/i, "Physics"],
  [/\b(agricultur\w*|agronom\w*|food science)\b/i, "Agriculture & Food Science"],
  [/\b(biolog\w*|life science\w*|genom\w*)\b/i, "Biology & Life Sciences", "Biotech & Lab Science"],
  [/\bresearch assistant\b/i, "Research Assistant", "Research"],
  [/\b(research|lab|laboratory)\b/i, "Research", "Biotech & Lab Science"],
  [/\b(product manag\w*|product manager)\b/i, "Product Management"],
  [/\b(project|program) (manag\w*|coordinator)\b/i, "Project Management"],
  [/\b(business analyst|business analysis)\b/i, "Business Analysis"],
  [/\banalyst\b/i, "Data Analysis", "Data / Analytics"],
  [/\b(consulting|consultant)\b/i, "Consulting"],
  [/\b(supply chain|logistics)\b/i, "Supply Chain & Logistics", "Operations"],
  [/\bprocurement\b/i, "Procurement"],
  [/\b(administrative|admin assistant|office assistant|clerk)\b/i, "Administrative"],
  [/\b(reception\w*|front desk)\b/i, "Reception & Front Desk"],
  [/\b(janitor\w*|custodian|housekeep\w*|cleaner|facilit(y|ies))\b/i, "Cleaning & Facilities"],
  [/\b(merchandis\w*|store operations)\b/i, "Store Operations & Merchandising"],
  [/\boperations\b/i, "Operations"],
  [/\b(sales development|account (executive|manager|management)|sdr|bdr)\b/i, "Sales & Account Management", "Sales"],
  [/\b(sales|business development)\b/i, "Sales", "Client Relations"],
  [/\bcustomer success\b/i, "Customer Success"],
  [/\b(call center|contact center)\b/i, "Call Center", "Customer Service"],
  [/\b(customer (service|support|experience))\b/i, "Customer Service"],
  [/\b(legal|law|paralegal)\b/i, "Legal"],
  [/\bcompliance\b/i, "Compliance"],
  [/\b(policy|government|public affairs|legislative)\b/i, "Government & Public Policy"],
  [/\b(police|security officer|loss prevention|dispatcher)\b/i, "Law Enforcement & Protective Services"],
  [/\b(defense|military)\b/i, "Military & Defense"],
  [/\b(teacher|substitute|paraprofessional)\b/i, "School Teaching", "Teaching"],
  [/\bteaching\b/i, "Teaching"],
  [/\b(tutor\w*|academic support)\b/i, "Tutoring & Academic Support"],
  [/\b(admissions|registrar|faculty|professor|adjunct|student affairs)\b/i, "Higher Education"],
  [/\b(child ?care|youth|daycare|after[- ]school|nanny)\b/i, "Childcare & Youth Development"],
  [/\b(training|coach\w*|learning (and|&) development)\b/i, "Corporate Training & Coaching"],
  [/\b(cook|chef|kitchen|culinary)\b/i, "Culinary & Kitchen", "Food Service"],
  [/\b(hotel|lodging|concierge|resort)\b/i, "Hotels & Lodging", "Hospitality & Tourism"],
  [/\b(hospitality|tourism)\b/i, "Hospitality & Tourism"],
  [/\b(fitness|trainer|salon|stylist|barber|esthetic\w*)\b/i, "Personal Care & Fitness"],
  [/\b(event\w*|recreation|lifeguard|camp)\b/i, "Events & Recreation"],
];

// Only used when no rule above matched
const FALLBACK: [RegExp, ...string[]][] = [
  [/\btechnician\b/i, "Technician"],
  [/\b(engineer(ing)?)\b/i, "Engineering"],
  [/\b(health|healthcare|care)\b/i, "Health"],
  [/\b(business)\b/i, "Business"],
  [/\b(intern|internship)\b/i, "Internship"],
];

type Category = { name: string; pillar_slug: string | null };

// Up to MAX_CATEGORIES categories for a title, main one first. Only names found in job_categories are used.
export function categorize(title: string, table: Category[], rules = CATEGORIES): Category[] {
  const find = (name: string) => table.find((c) => c.name.toLowerCase() === name.toLowerCase());
  const pick = (list: [RegExp, ...string[]][]) => {
    const found: Category[] = [];
    for (const [pattern, ...names] of list) {
      if (found.length >= MAX_CATEGORIES) break;
      if (!pattern.test(title)) continue;
      const match = names.map(find).find(Boolean);
      if (match && !found.includes(match)) found.push(match);
    }
    return found;
  };
  const found = pick(rules);
  if (found.length) return found;
  const fallback = pick(FALLBACK);
  if (fallback.length) return fallback;
  return [find("General") || { name: "General", pillar_slug: null }];
}

const STATES: Record<string, string> = Object.fromEntries(
  ("Alabama:AL,Alaska:AK,Arizona:AZ,Arkansas:AR,California:CA,Colorado:CO,Connecticut:CT,Delaware:DE,Florida:FL,Georgia:GA," +
   "Hawaii:HI,Idaho:ID,Illinois:IL,Indiana:IN,Iowa:IA,Kansas:KS,Kentucky:KY,Louisiana:LA,Maine:ME,Maryland:MD,Massachusetts:MA," +
   "Michigan:MI,Minnesota:MN,Mississippi:MS,Missouri:MO,Montana:MT,Nebraska:NE,Nevada:NV,New Hampshire:NH,New Jersey:NJ," +
   "New Mexico:NM,New York:NY,North Carolina:NC,North Dakota:ND,Ohio:OH,Oklahoma:OK,Oregon:OR,Pennsylvania:PA,Rhode Island:RI," +
   "South Carolina:SC,South Dakota:SD,Tennessee:TN,Texas:TX,Utah:UT,Vermont:VT,Virginia:VA,Washington:WA,West Virginia:WV," +
   "Wisconsin:WI,Wyoming:WY,District of Columbia:DC").split(",").map((p) => p.split(":"))
);

// ---- United States only. A location we cannot recognise is left out. ----
const US_WORDS = /\b(United States|USA)\b|\bU\.S\.(A\.)?|\bUS\b/;
const FOREIGN = /\b(Canada|Ontario|Quebec|British Columbia|Toronto|Vancouver|Montreal|Ottawa|United Kingdom|UK|England|London|Ireland|Dublin|India|Bangalore|Bengaluru|Hyderabad|Pune|Mumbai|Delhi|Gurgaon|Germany|Berlin|Munich|France|Paris|Spain|Madrid|Barcelona|Netherlands|Amsterdam|Poland|Warsaw|Romania|Bucharest|Sweden|Stockholm|Switzerland|Zurich|Israel|Tel Aviv|Singapore|Japan|Tokyo|China|Beijing|Shanghai|Hong Kong|Korea|Seoul|Taiwan|Australia|Sydney|Melbourne|Brazil|Sao Paulo|S\u00e3o Paulo|Mexico|Colombia|Bogota|Argentina|Dubai|Philippines|Manila|Europe|EMEA|APAC|LATAM)\b/i;
const US_CITIES = /\b(New York|NYC|San Francisco|Seattle|Austin|Boston|Chicago|Los Angeles|Denver|Atlanta|Houston|Dallas|Miami|Washington|San Jose|San Diego|Palo Alto|Mountain View|Philadelphia|Phoenix|Pittsburgh)\b/i;
const CODES = new Set(Object.values(STATES));
const SHARED_CODES = new Set(["CA", "IN", "DE", "CO", "ID", "IL", "MA"]); // also country codes
const STATE_NAMES = new RegExp(`\\b(${Object.keys(STATES).join("|")})\\b`, "i");

function stateIn(part: string): string | null {
  const dashed = part.match(/\bUSA?\s*-\s*([A-Z]{2})\b/)?.[1];
  if (dashed && CODES.has(dashed)) return dashed;
  const code = [...part.matchAll(/,\s*([A-Z]{2})\b/g)].map((m) => m[1]).find((c) => CODES.has(c));
  if (code) return code;
  const name = part.match(STATE_NAMES)?.[1].toLowerCase();
  const key = Object.keys(STATES).find((n) => n.toLowerCase() === name);
  return key ? STATES[key] : null;
}

function isUS(part: string): boolean {
  if (US_WORDS.test(part)) return true;
  const state = stateIn(part);
  if (state && !SHARED_CODES.has(state)) return true;
  if (FOREIGN.test(part.replace(/New Mexico/gi, ""))) return false;
  return !!state || US_CITIES.test(part);
}

// State of the FIRST city listed, so "San Francisco, New York City" is filed as CA, not NY.
const CITY_STATES: Record<string, string> = {
  "New York": "NY", "New York City": "NY", NYC: "NY", "San Francisco": "CA", "South San Francisco": "CA",
  "Los Angeles": "CA", "San Jose": "CA", "San Diego": "CA", "Palo Alto": "CA", "Mountain View": "CA",
  "Menlo Park": "CA", Seattle: "WA", Bellevue: "WA", Austin: "TX", Houston: "TX", Dallas: "TX", Boston: "MA",
  Chicago: "IL", Denver: "CO", Atlanta: "GA", Miami: "FL", Philadelphia: "PA", Phoenix: "AZ", Pittsburgh: "PA",
};

export function primaryState(place: string): string | null {
  const [head, next = ""] = place.split(/[,\u2022]/).map((p) => p.trim());
  if (CODES.has(next)) return next;
  if (CITY_STATES[head]) return CITY_STATES[head];
  return stateIn(next) || stateIn(head);
}

// Returns the US part of a location such as "London; New York, NY", or null.
export function usLocation(raw: string): string | null {
  return (raw || "").split(/[;|\/]| or /).map((p) => p.trim()).find(isUS) || null;
}

type RoleGroup = { title: string; companies: string[] };
const ROLE_GROUPS = roleGroups as Record<string, RoleGroup>;
export const ROLE_GROUP_NAMES = Object.keys(ROLE_GROUPS);
const RETRY = "retry::"; // the admin page sends "retry::" + a JSON list of company names to try again

// Workday companies are spread out between the others, so Workday gets fewer requests in a row
function spreadWorkday(list: Source[]): Source[] {
  const wd = list.filter((s) => s.ats === "workday");
  const other = list.filter((s) => s.ats !== "workday");
  const out: Source[] = [];
  while (wd.length || other.length) {
    if (other.length) out.push(other.shift()!);
    if (wd.length) out.push(wd.shift()!);
  }
  return out;
}

// Workday companies of one job type, or of every job type ("all"), for the slow background import.
// A company in several job types keeps every job type's titles.
export function workdayCompaniesFor(group: string, mode: Mode = "early"): Source[] {
  if (mode === "hourly") return hourlySources.filter((s: Source) => s.ats === "workday");
  const groups = group === "all" ? ROLE_GROUP_NAMES : [group];
  const byToken = new Map<string, Source>();
  for (const g of groups) {
    for (const s of companiesFor("early", g)) {
      if (s.ats !== "workday") continue;
      const had = byToken.get(s.token);
      byToken.set(s.token, had?.titleFilter && s.titleFilter
        ? { ...had, titleFilter: new RegExp(`${had.titleFilter.source}|${s.titleFilter.source}`, "i") }
        : had || s);
    }
  }
  return [...byToken.values()];
}
export const tenantOfSource = (s: Source) => tenantOf(s);
export type { Source };

const NO_WORKDAY = "noworkday::"; // the admin page puts this before the group to leave out Workday companies

export function companiesFor(mode: Mode, group?: string): Source[] {
  if (group?.startsWith(NO_WORKDAY)) return companiesFor(mode, group.slice(NO_WORKDAY.length)).filter((s) => s.ats !== "workday");
  const all: Source[] = mode === "hourly" ? hourlySources : sources;
  if (group?.startsWith(RETRY)) {
    // [ [group, companyName], ... ]
    let pairs: [string, string][] = [];
    try { pairs = JSON.parse(group.slice(RETRY.length)); } catch { pairs = []; }
    return pairs.flatMap(([g, name]) => {
      const role = ROLE_GROUPS[g];
      const unique = new Map(all.filter((s) => s.name === name).map((s) => [s.ats + s.token, s]));
      return [...unique.values()].map((s) => ({ ...s, group: g, titleFilter: role ? new RegExp(role.title, "i") : undefined }));
    });
  }
  const role = group ? ROLE_GROUPS[group] : undefined;
  if (role && mode !== "hourly") {
    const names = new Set(role.companies);
    const titleFilter = new RegExp(role.title, "i");
    const unique = new Map(all.filter((s) => names.has(s.name)).map((s) => [s.ats + s.token, s]));
    return spreadWorkday([...unique.values()].map((s) => ({ ...s, group, titleFilter })));
  }
  return group && mode !== "hourly" ? all.filter((c) => c.group === group) : all;
}

export async function importCompanyJobs(deps: Deps, dryRun = false, list?: Source[], mode: Mode = "early", maxDays?: number) {
  // With a day limit, jobs with no posting date are left out
  const tooOld = (job: Found) => !!maxDays && !(job.ageDays !== undefined && job.ageDays <= maxDays);
  const companies: Source[] = list || (mode === "hourly" ? hourlySources : sources);
  // Hourly jobs try their own rules first, then the full list, so e.g. an HR role is not left in General
  const rules = mode === "hourly" ? [...HOURLY_CATEGORIES, ...CATEGORIES] : CATEGORIES;
  // When only one type is imported, only that type may be hidden as "closed"
  const onlyType = mode === "internship" || mode === "entry_level" ? mode : null;
  const summary = { added: 0, closed: 0, failed: [] as string[], preview: [] as string[], processed: 0, skippedWorkday: 0,
    // Workday companies to try again after workdayWaitMs: [group, companyName]
    retryLater: [] as [string, string][], workdayWaitMs: 0 };
  const later = (source: Source) => {
    summary.skippedWorkday++;
    summary.processed++;
    if (!summary.retryLater.some(([, n]) => n === source.name)) summary.retryLater.push([source.group || "", source.name]);
    summary.workdayWaitMs = Math.max(summary.workdayWaitMs, pausedFor(source));
  };
  // Imported jobs are linked to a company profile only if one already exists.
  // New company profiles are created by employers, never by this import (Rania, Dec 18).
  const companyIds = new Map<string, number | null>();
  const existingCompanyId = async (name: string) => {
    if (!companyIds.has(name)) {
      const r = await deps.query(`SELECT id FROM companies WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`, [name]);
      companyIds.set(name, r.rows[0]?.id ?? null);
    }
    return companyIds.get(name)!;
  };

  const table: Category[] = (await deps.query(`SELECT name, pillar_slug FROM job_categories`)).rows;

  const refreshCategory = (key: string, list: Category[]) =>
    deps.query(`UPDATE jobs SET category = $2, categories = $3, pillar_slug = $4 WHERE source_job_id = $1`,
      [key, list[0].name, list.map((c) => c.name), list[0].pillar_slug]);

  // All companies of a request are read at the same time (each Workday site still one request at a time)
  const handle = async (source: Source) => {
    if (source.ats === "workday" && !slowTenants.has(tenantOf(source)) && pausedFor(source) > 0) {
      later(source);
      return;
    }
    try {
      const jobs = await fetchJobs(source, mode);
      let lookups = 0;
      // Separate prefixes, so running one import never hides the other one's jobs
      const prefix = `${mode === "hourly" ? "bot-hourly" : "bot"}:${source.ats}:${source.token}:`;
      const liveKeys: string[] = [];

      for (const job of jobs) {
        const jobType = mode === "hourly"
          ? (HOURLY.test(job.title) && !NOT_HOURLY.test(job.title) ? "hourly" : null)
          : classify(job.title);
        if (jobType && (mode === "internship" || mode === "entry_level") && jobType !== mode) continue;
        if (!jobType || !job.url) continue;
        const key = prefix + job.id;
        // Jobs left out below are still open at the company. They count as live, so jobs imported
        // earlier (for example by another job type) are not hidden by mistake.
        const skipped = (mode !== "hourly" && INSURANCE.test(job.title))
          // In a job-type group, only titles of that type are imported (checked before any extra Workday request)
          || (source.titleFilter && (!source.titleFilter.test(job.title) || /\bdata entry\b/i.test(job.title)));
        if (skipped) {
          liveKeys.push(key);
          continue;
        }
        // Workday needs one extra request per job, so only new jobs are looked up
        if (job.details) {
          const saved = await deps.query(
            `SELECT 1 FROM jobs WHERE source_job_id = $1 OR apply_url = $2 LIMIT 1`, [key, job.url]);
          if (saved.rows.length) {
            liveKeys.push(key);
            if (!dryRun) await refreshCategory(key, categorize(job.title, table, rules));
            continue;
          }
          if (tooOld(job) || rejected.has(key) || lookups >= (dryRun ? 5 : slowTenants.has(tenantOf(source)) ? SLOW_LOOKUPS : MAX_LOOKUPS)) continue;
          lookups++;
          try {
            Object.assign(job, await job.details());
          } catch (err: any) {
            if (/HTTP 429/.test(err.message)) throw err; // Workday wants a break: try this company again later
            console.warn(`Could not read ${job.title} (${source.name}): ${err.message}`);
            continue;
          }
        }
        const place = usLocation(job.location);
        if (!place) {
          console.log(`Skipped (not recognised as US): ${job.title} - ${job.location}`);
          continue;
        }
        if (mode === "hourly" && ADULTS_ONLY.test(job.description)) {
          rejected.add(key);
          continue;
        }
        liveKeys.push(key);
        const cats = categorize(job.title, table, rules);

        // Jobs imported earlier get the current category and pillar
        if (!dryRun) await refreshCategory(key, cats);

        const exists = await deps.query(
          `SELECT 1 FROM jobs WHERE source_job_id = $1 OR apply_url = $2 LIMIT 1`, [key, job.url]);
        if (exists.rows.length || tooOld(job)) continue;

        if (dryRun) {
          summary.added++;
          summary.preview.push(`${jobType}: ${job.title} [${cats.map((c) => c.name).join(" / ")}] (${source.name}, ${place})`);
          continue;
        }

        // Store sites often give "Stevens Point (0982)" and put the state in the title
        const state = primaryState(place) || primaryState(job.title.match(/\(([^)]+)\)\s*$/)?.[1] || "");
        const country = "United States";
        const head = place.split(/[,\u2022]/)[0].replace(/\(\d+\)/g, "").trim();
        const city = place.includes(",") && !US_WORDS.test(head) && !/remote|hybrid/i.test(head) && !STATE_NAMES.test(head.replace(/^(New York|Washington)$/i, ""))
          ? head : US_CITIES.test(head) ? head.match(US_CITIES)![0] : null;
        const label = /remote/i.test(job.location) ? "Remote" : /hybrid/i.test(job.location) ? "Hybrid" : "Onsite";

        let companyId: number | null = null;
        try {
          companyId = await existingCompanyId(source.name);
        } catch (err: any) {
          console.warn(`Company lookup failed for ${source.name}: ${err.message}`);
        }

        await deps.query(
          `INSERT INTO jobs
            (title, description, category, categories, company, location, apply_url, posted_at, is_active,
             expires_at, job_type, country, state, city, source_job_id, status, company_id, plan_type, is_featured, pillar_slug)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),TRUE,NOW() + INTERVAL '30 days',$8,$9,$10,$11,$12,'published',$13,'free',FALSE,$14)`,
          [job.title, job.description, cats[0].name, cats.map((c) => c.name), source.name, label, job.url,
           jobType, country, state, city, key, companyId, cats[0].pillar_slug]);
        summary.added++;
      }

      // Jobs that are still open but were hidden by mistake (Dec 18 bug) are shown again
      if (!dryRun && liveKeys.length) {
        await deps.query(
          `UPDATE jobs SET is_active = TRUE
           WHERE is_active = FALSE AND source_job_id = ANY($1::text[]) AND expires_at > NOW()`, [liveKeys]);
      }
      // Hide jobs the company has removed. Only reached if its feed loaded successfully.
      if (!dryRun && !(jobs as any).truncated) {
        const res = await deps.query(
          `UPDATE jobs SET is_active = FALSE
           WHERE is_active = TRUE AND left(source_job_id, $1) = $2 AND NOT (source_job_id = ANY($3::text[]))
             AND ($4::text IS NULL OR job_type = $4)`,
          [prefix.length, prefix, liveKeys, onlyType]);
        summary.closed += res.rowCount || 0;
      }
      // Very large sites cannot be read in full, so their imported jobs are hidden after 30 days
      if (!dryRun && (jobs as any).truncated) {
        const old = await deps.query(
          `UPDATE jobs SET is_active = FALSE
           WHERE is_active = TRUE AND left(source_job_id, $1) = $2 AND expires_at < NOW()
             AND ($3::text IS NULL OR job_type = $3)`,
          [prefix.length, prefix, onlyType]);
        summary.closed += old.rowCount || 0;
      }
      summary.processed++;
    } catch (err: any) {
      if (source.ats === "workday" && /HTTP 429/.test(err.message)) {
        workday.pausedUntil.set(tenantOf(source), Date.now() + WORKDAY_COOLDOWN_MS);
        busySites.set(tenantOf(source), Date.now());
        later(source);
        return;
      }
      summary.failed.push(`${source.name}: ${err.message}`);
      summary.processed++;
    }
  };
  await Promise.all(companies.map(handle));
  return summary;
}
