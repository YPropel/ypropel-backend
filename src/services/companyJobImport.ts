// Admin-run import of internships and entry-level jobs from public company career feeds.
import sources from "./jobSources.json";

type Deps = {
  query: (text: string, params?: any[]) => Promise<any>;
  categorizeTitle: (title: string) => string;
  splitLocation: (raw: string) => { city: string | null; state: string | null; country: string | null };
  getOrCreateCompanyByName: (name: string, ownerUserId: number | null) => Promise<{ id: number | null }>;
};
type Source = { name: string; ats: string; token: string };
type Found = { id: string; title: string; location: string; url: string; description: string };

const INTERN = /\b(intern|interns|internship|co-?op)\b/i;
const ENTRY = /\b(entry[- ]level|new grad(uate)?|graduate program|junior|jr\.?|apprentice(ship)?|early career)(?!\w)/i;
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

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, {
    headers: { "User-Agent": "YpropelJobBot/1.0 (+https://www.ypropel.com)" },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchJobs({ ats, token }: Source): Promise<Found[]> {
  if (ats === "greenhouse") {
    const d = await getJson(`https://boards-api.greenhouse.io/v1/boards/${token}/jobs?content=true`);
    return d.jobs.map((j: any) => ({ id: String(j.id), title: j.title, location: j.location?.name || "",
      url: j.absolute_url, description: toText(j.content) }));
  }
  if (ats === "lever") {
    const d = await getJson(`https://api.lever.co/v0/postings/${token}?mode=json`);
    return d.map((j: any) => ({ id: j.id, title: j.text, location: j.categories?.location || "",
      url: j.hostedUrl, description: j.descriptionPlain || "" }));
  }
  if (ats === "ashby") {
    const d = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${token}`);
    return d.jobs.filter((j: any) => j.isListed !== false).map((j: any) => ({ id: j.id, title: j.title,
      location: j.location || "", url: j.jobUrl, description: j.descriptionPlain || "" }));
  }
  throw new Error(`Unknown system "${ats}"`);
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

export async function importCompanyJobs(deps: Deps, dryRun = false, list: Source[] = sources) {
  const summary = { added: 0, closed: 0, failed: [] as string[], preview: [] as string[] };

  for (const source of list) {
    try {
      const jobs = await fetchJobs(source);
      const prefix = `bot:${source.ats}:${source.token}:`;
      const liveKeys: string[] = [];

      for (const job of jobs) {
        const jobType = classify(job.title);
        if (!jobType || !job.url) continue;
        const place = usLocation(job.location);
        if (!place) {
          console.log(`Skipped (not recognised as US): ${job.title} - ${job.location}`);
          continue;
        }
        const key = prefix + job.id;
        liveKeys.push(key);

        const exists = await deps.query(
          `SELECT 1 FROM jobs WHERE source_job_id = $1 OR apply_url = $2 LIMIT 1`, [key, job.url]);
        if (exists.rows.length) continue;

        if (dryRun) {
          summary.added++;
          summary.preview.push(`${jobType}: ${job.title} (${source.name}, ${place})`);
          continue;
        }

        const state = primaryState(place);
        const country = "United States";
        const head = place.split(/[,\u2022]/)[0].trim();
        const city = place.includes(",") && !US_WORDS.test(head) && !/remote|hybrid/i.test(head) && !STATE_NAMES.test(head.replace(/^(New York|Washington)$/i, ""))
          ? head : US_CITIES.test(head) ? head.match(US_CITIES)![0] : null;
        const label = /remote/i.test(job.location) ? "Remote" : /hybrid/i.test(job.location) ? "Hybrid" : "Onsite";
        const category = deps.categorizeTitle(job.title);

        let companyId: number | null = null;
        try {
          companyId = (await deps.getOrCreateCompanyByName(source.name, null)).id;
        } catch (err: any) {
          console.warn(`Company record not created for ${source.name}: ${err.message}`);
        }

        await deps.query(
          `INSERT INTO jobs
            (title, description, category, categories, company, location, apply_url, posted_at, is_active,
             expires_at, job_type, country, state, city, source_job_id, status, company_id, plan_type, is_featured)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),TRUE,NOW() + INTERVAL '30 days',$8,$9,$10,$11,$12,'published',$13,'free',FALSE)`,
          [job.title, job.description, category, [category], source.name, label, job.url,
           jobType, country, state, city, key, companyId]);
        summary.added++;
      }

      // Hide jobs the company has removed. Only reached if its feed loaded successfully.
      if (!dryRun) {
        const res = await deps.query(
          `UPDATE jobs SET is_active = FALSE
           WHERE is_active = TRUE AND left(source_job_id, $1) = $2 AND NOT (source_job_id = ANY($3::text[]))`,
          [prefix.length, prefix, liveKeys]);
        summary.closed += res.rowCount || 0;
      }
    } catch (err: any) {
      summary.failed.push(`${source.name}: ${err.message}`);
    }
  }
  return summary;
}
