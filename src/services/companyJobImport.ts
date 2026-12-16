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
        const key = prefix + job.id;
        liveKeys.push(key);

        const exists = await deps.query(
          `SELECT 1 FROM jobs WHERE source_job_id = $1 OR apply_url = $2 LIMIT 1`, [key, job.url]);
        if (exists.rows.length) continue;

        if (dryRun) {
          summary.added++;
          summary.preview.push(`${jobType}: ${job.title} (${source.name}, ${job.location})`);
          continue;
        }

        const first = job.location.split(/[;|]/)[0].trim();
        let { city, state, country } = deps.splitLocation(first);
        const stateCode = STATES[state || ""] || STATES[country || ""];
        if (stateCode) {
          if (!state) city = city === country ? null : city;
          state = stateCode;
          country = "United States";
        }
        if (country === "US" || country === "USA") country = "United States";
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
