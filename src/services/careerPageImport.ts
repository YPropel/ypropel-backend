// Admin import of all open US jobs from one company's career page link (page: /admin/AdminImportJobFromUrl).
// The page calls "scan" again and again until the whole list is read, then "import" with a few chosen jobs at a time,
// so long lists never time out. Works with career sites run on Eightfold (such as jobs.nvidia.com), Greenhouse,
// Lever, Ashby and Workday, also when the company's own page only links to or embeds one of those.
import { lookup } from "dns/promises";
import { isIP } from "net";
import type { Router, Request, Response, RequestHandler } from "express";
import { query } from "../../db";
import { categorize, primaryState, usLocation } from "./companyJobImport";

type Ats = "eightfold" | "greenhouse" | "lever" | "ashby" | "workday";
// search and facets come from the link, when it opens a filtered list (such as ?q=stock+associate&jobFamilyGroup=...)
type Site = { ats: Ats; token: string; host: string; company: string; search: string; facets: Record<string, string[]> };
type Level = "internship" | "entry_level" | "hourly" | "unstated" | "senior";
type Place = { city: string | null; state: string | null };
type Job = {
  id: string; title: string; url: string; location: string; place: Place | null; // place = null: not in the US
  mode: "Remote" | "Hybrid" | "Onsite"; postedAt: number | null; description: string; reqId: string;
  postedLabel?: string; partTime?: boolean;
};

const DAY = 86400000;
const SCAN_BUDGET_MS = 15000; // one scan request reads pages for about this long, then the page asks for more
const WAIT_MS = 20000; // pause after a site says "too many requests"
const USER_AGENT = "YpropelJobBot/1.0 (+https://www.ypropel.com)";
// Insurance jobs are never imported
const INSURANCE = /\b(insurance|insurer|underwrit\w*|claims?|actuar\w*|reinsurance)\b/i;

class UserError extends Error {} // a message meant for the admin page
class Busy extends Error { constructor(public waitMs = WAIT_MS) { super(); } } // the site needs a pause
class Gone extends Error {} // the job is closed

// ---------- Job level, from the title ----------
const NEW_GRAD = /\b((new|recent|college|university)[- ]+(college[- ]+)?grad(uate)?s?|graduate program|ncg)\b/i;
const ENTRY = /\b(entry[- ]level|early[- ]career|junior|jr|apprentice(ship)?|trainee)\b/i;
const HOURLY = new RegExp("\\b(part[- ]?time|seasonal|hourly|crew|team member|cashier|barista|brand rep(resentative)?s?|key[- ]?(lead|holder)s?|" +
  "(stock|sales|store|retail|warehouse|fulfillment|floor|fitting room|experience|overnight|replenishment) associate|sales floor|" +
  "stocker|stocking|stock (team|crew|lead)|guest advocate|host(ess)?|server|busser|dishwasher|food runner|line cook|lifeguard|attendant|" +
  "package handler|picker|packer|merchandise associate)\\b", "i");
const NOT_HOURLY = /\b(manager|supervisor|director|principal|senior|sr|engineer|developer|software|analyst|architect|scientist|administrator|nurse)\b/i;
const SENIOR = /\b(senior|sr|staff|principal|distinguished|lead|leader|director|head|manager|vp|vice president|chief|fellow|II|III|IV)\b/i;

export function levelOf(title: string): Level {
  if (/\brecruiter\b/i.test(title) && !/\bintern\b/i.test(title)) return SENIOR.test(title) ? "senior" : "unstated";
  if (/\b(interns?|internships?|co-?op)\b/i.test(title)) return "internship";
  if (NEW_GRAD.test(title)) return "entry_level";
  if (HOURLY.test(title) && !NOT_HOURLY.test(title)) return "hourly";
  if (SENIOR.test(title)) return "senior";
  if (ENTRY.test(title)) return "entry_level";
  return "unstated";
}

// Store and restaurant jobs get these categories ("Brand Representative" is a store job, not marketing)
const HOURLY_CATEGORIES: [RegExp, ...string[]][] = [
  [/\b(barista|crew|host(ess)?|server|busser|dishwasher|food|kitchen|cook)\b/i, "Food Service", "Retail"],
  [/\b(warehouse|fulfillment|package|picker|packer|distribution)\b/i, "Warehouse & Fulfillment", "Retail"],
  [/\b(lifeguard|recreation)\b/i, "Events & Recreation"],
  [/\b(brand rep|key[- ]?(lead|holder)|stock|sales|store|retail|cashier|guest advocate|fitting room|merchandise|team member)/i, "Retail"],
];
function categoriesFor(title: string, jobType: string, table: any[]) {
  const store = jobType === "hourly" && HOURLY_CATEGORIES.some(([pattern, ...names]) =>
    pattern.test(title) && names.some((n) => table.some((c) => c.name.toLowerCase() === n.toLowerCase())));
  return store ? categorize(title, table, HOURLY_CATEGORIES) : categorize(title, table);
}

// ---------- Text helpers ----------
const decode = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&(apos|rsquo|lsquo);/g, "'")
    .replace(/&nbsp;/g, " ").replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");

export const toText = (html: string) =>
  decode(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").replace(/<li[^>]*>/gi, "• ")
    .replace(/<\/(p|li|h\d|div|ul)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""))
    .replace(/[ \t\u00a0]+/g, " ").replace(/ *\n */g, "\n").replace(/•\s*(?=\n|$)/g, "").replace(/\n{3,}/g, "\n\n").trim();

// The first pay range in the description, such as "$30 - $94 per hour" or "124,000 USD - 195,500 USD"
export function salaryIn(text: string): string {
  const amount = "(\\d{1,3}(?:,\\d{3})+|\\d{2,6})(\\.\\d{2})?";
  const range = new RegExp(`(?:USD\\s*)?\\$?\\s?${amount}\\s*(?:USD)?\\s*(?:-|–|—|to)\\s*(?:USD\\s*)?\\$?\\s?${amount}\\s*(?:USD)?`, "g");
  const m = [...text.matchAll(range)].find((r) => /\$|USD/.test(r[0]));
  if (!m) return "";
  const high = Number(m[3].replace(/,/g, ""));
  const cents = (c?: string) => (c && c !== ".00" ? c : "");
  return `$${m[1]}${cents(m[2])} - $${m[3]}${cents(m[4])}${high < 500 ? " per hour" : high >= 15000 ? " per year" : ""}`;
}

// "Santa Clara, CA, US" / "US, CA, Santa Clara" / "New York, NY" -> city and state
export function parsePlace(text: string): Place {
  if (/\bWashington,?\s*D\.?\s?C\b/i.test(text)) return { city: "Washington", state: "DC" };
  const parts = text.split(/[,•]/).map((p) => p.trim()).filter(Boolean);
  const country = /^(US|USA|United States( of America)?)$/i;
  const rest = parts.filter((p) => !country.test(p));
  if (country.test(parts[0] || "") && rest.length > 1) rest.reverse(); // country first means state before city
  const state = primaryState(rest.join(", ")) || (/^[A-Z]{2}$/.test(rest[0] || "") ? primaryState(`x, ${rest[0]}`) : null);
  const city = rest[0] || "";
  const isCity = city && !/remote|hybrid|\d|united states|\bUSA?\b/i.test(city) && !/^[A-Z]{2}$/.test(city) &&
    (rest.length > 1 || (primaryState(city) !== null && !isStateName(city)));
  return { city: isCity ? city : null, state };
}
const isStateName = (s: string) => primaryState(`x, ${s}`) !== null && !/^(new york|washington)$/i.test(s);

const modeOf = (text: string): Job["mode"] => (/remote/i.test(text) ? "Remote" : /hybrid/i.test(text) ? "Hybrid" : "Onsite");
const time = (v: any): number | null => {
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isNaN(t) ? null : t;
};
const nice = (token: string) => token.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const shortCompany = (name: string) =>
  name.replace(/,?\s+(corporation|corp\.?|incorporated|inc\.?|llc|ltd\.?)$/i, "").trim();

// ---------- Requests ----------
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const GAP: Partial<Record<Ats, number>> = { eightfold: 850 }; // refuses rapid requests
const lastTurn = new Map<string, number>();

// Workday lets one server make about 3 requests a minute, for all companies together, and then refuses everything
// for about a minute. We stay within that: when the 3 are used, the admin page waits and continues by itself.
const WORKDAY_PER_MINUTE = 3;
const WORKDAY_MINUTE_MS = 62000;
let workdayTurns: number[] = [];
let workdayBlockedUntil = 0;
function takeWorkdayTurn() {
  const now = Date.now();
  if (workdayBlockedUntil > now) throw new Busy(workdayBlockedUntil - now);
  workdayTurns = workdayTurns.filter((t) => now - t < WORKDAY_MINUTE_MS);
  if (workdayTurns.length >= WORKDAY_PER_MINUTE) throw new Busy(workdayTurns[0] + WORKDAY_MINUTE_MS - now);
  workdayTurns.push(now);
}

async function getJson(site: Site, url: string, body?: object): Promise<any> {
  const gap = GAP[site.ats];
  if (gap) {
    const at = Math.max(Date.now(), (lastTurn.get(site.host) || 0) + gap);
    lastTurn.set(site.host, at);
    await sleep(at - Date.now());
  }
  if (site.ats === "workday") takeWorkdayTurn();
  const res = await safeFetch(url, body);
  if (res.status === 429) {
    if (site.ats !== "workday") throw new Busy();
    workdayBlockedUntil = Date.now() + WORKDAY_MINUTE_MS;
    throw new Busy(WORKDAY_MINUTE_MS);
  }
  if (res.status === 404 || res.status === 410) throw new Gone();
  if (!res.ok) throw new UserError(`${site.host} answered with an error (HTTP ${res.status}). It may be blocking automatic reading.`);
  try {
    return await res.json();
  } catch {
    throw new UserError(`${site.host} did not send a job list that can be read.`);
  }
}

// Only public https addresses are opened, also after a redirect
async function safeFetch(url: string, body?: object): Promise<globalThis.Response> {
  for (let hop = 0; hop < 5; hop++) {
    const u = new URL(url);
    if (u.protocol !== "https:" || isIP(u.hostname.replace(/[[\]]/g, "")) || !u.hostname.includes(".")) {
      throw new UserError("Please paste a public https:// link.");
    }
    // Behind an outgoing proxy names may not resolve here; the proxy then decides
    const ips = await lookup(u.hostname, { all: true }).catch(() => []);
    if (ips.some(({ address: a }) => /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(a) ||
      /^(::1?$|f[cd]|fe[89ab]|::ffff:)/i.test(a))) {
      throw new UserError("Please paste a public https:// link.");
    }
    let res: globalThis.Response;
    try {
      res = await fetch(url, {
        method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, redirect: "manual",
        headers: { "User-Agent": USER_AGENT, Accept: body ? "application/json" : "application/json, text/html",
          ...(body ? { "Content-Type": "application/json" } : {}) },
        signal: AbortSignal.timeout(25000),
      });
    } catch {
      throw new UserError(`Could not open ${u.hostname}. Check the link and try again.`);
    }
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!next) return res;
    url = new URL(next, url).href;
  }
  throw new UserError("That link redirects too many times.");
}

// ---------- Which system runs this career page? ----------
function siteFromLink(link: string): Site | null {
  let u: URL;
  try { u = new URL(link); } catch { return null; }
  const [first, second] = u.pathname.split("/").filter(Boolean);
  const make = (ats: Ats, token?: string | null, host = u.hostname): Site | null =>
    token && /^[\w.%/-]+$/.test(token) ? { ats, token, host, company: nice(decodeURIComponent(token)), search: "", facets: {} } : null;

  if (/(^|\.)greenhouse\.io$/.test(u.hostname)) {
    if (first === "v1") return make("greenhouse", u.pathname.split("/")[3]);
    return make("greenhouse", first === "embed" ? u.searchParams.get("for") : first);
  }
  if (/^(jobs|api)\.lever\.co$/.test(u.hostname)) return make("lever", first === "v0" ? u.pathname.split("/")[3] : first);
  if (u.hostname === "jobs.ashbyhq.com") return make("ashby", first);
  const wd = u.hostname.match(/^([\w-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
  if (wd) {
    if (first === "wday") return null;
    const site = /^[a-z]{2}-[A-Z]{2}$/.test(first || "") ? second : first;
    if (!site) return null;
    // Workday filter ids are 32 letters and digits; anything else in the link is not a filter
    const facets: Record<string, string[]> = {};
    for (const [name, value] of u.searchParams) if (/^\w+$/.test(name) && /^[0-9a-f]{32}$/i.test(value)) (facets[name] ||= []).push(value);
    return { ats: "workday", token: `${wd[1]}/${wd[2]}/${site}`, host: u.hostname, company: nice(wd[1]),
      search: (u.searchParams.get("q") || "").trim().slice(0, 100), facets };
  }
  return null;
}

export function siteFromHtml(link: string, html: string): Site | null {
  const text = decode(html).replace(/\\\//g, "/");
  const u = new URL(link);
  if (/eightfold/i.test(text)) {
    const domain = u.searchParams.get("domain") || text.match(/"domain"\s*:\s*"([a-z0-9.-]+\.[a-z]+)"/i)?.[1];
    const company = text.match(/"companyName"\s*:\s*"([^"]+)"/)?.[1];
    if (domain) return { ats: "eightfold", token: domain, host: u.hostname, company: shortCompany(company || nice(domain.split(".")[0])),
      search: (u.searchParams.get("query") || "").trim().slice(0, 100), facets: {} };
  }
  const links = text.match(/https?:\/\/(?:[\w-]+\.)*(?:greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs\.com)\/[^\s"'<>\\)]*/g) || [];
  for (const l of links) {
    const site = siteFromLink(l);
    if (site && !/^(assets|static|images|js|css|embed)$/.test(site.token)) return site;
  }
  return null;
}

const sites = new Map<string, Site>();
export async function findSite(link: string): Promise<Site> {
  const known = sites.get(link);
  if (known) return known;
  let site = siteFromLink(link);
  if (!site) {
    const res = await safeFetch(link);
    if (!res.ok) throw new UserError(`${new URL(link).hostname} did not let us open that page (HTTP ${res.status}).`);
    site = siteFromHtml(res.url || link, await res.text());
  }
  if (!site) {
    throw new UserError("This career page can't be read automatically. It works with sites run on Eightfold (like NVIDIA), " +
      "Greenhouse, Lever, Ashby and Workday. Open one job on the company's site: if its address has greenhouse.io, lever.co, " +
      "ashbyhq.com or myworkdayjobs.com in it, paste that link here instead.");
  }
  if (site.ats === "greenhouse") {
    const info = await getJson(site, `https://boards-api.greenhouse.io/v1/boards/${site.token}`).catch(() => null);
    if (info?.name) site.company = info.name.trim();
  }
  if (sites.size > 200) sites.clear();
  sites.set(link, site);
  return site;
}

// ---------- Reading jobs ----------
function eightfoldJob(site: Site, j: any): Job {
  const standard: string[] = j.standardizedLocations || [];
  const raw: string[] = j.locations || [];
  const us = standard.find((l) => /(^|,\s*)US$/.test(l)) || raw.find((l) => /^(US|USA|United States)\b/.test(l));
  const place = us ? parsePlace(us) : null;
  return {
    id: String(j.id), title: String(j.name || "").trim(), url: j.publicUrl || `https://${site.host}${j.positionUrl || `/careers/job/${j.id}`}`,
    location: us && us !== "US" ? us : raw.join("; "), place, mode: modeOf(j.workLocationOption || ""),
    // Some jobs have posted date 0; the creation date is used for those
    postedAt: (j.postedTs || j.creationTs) ? (j.postedTs || j.creationTs) * 1000 : null,
    description: toText(j.jobDescription || ""), reqId: String(j.atsJobId || j.displayJobId || ""),
  };
}

// Text locations such as "London; New York, NY" (country, when known, settles unclear ones)
function textPlace(locations: string[], isUS?: boolean): { location: string; place: Place | null } {
  const all = locations.filter(Boolean);
  const us = isUS === false ? null : usLocation(all.join("; ")) || (isUS ? all[0] || "United States" : null);
  return { location: us || all.join("; "), place: us ? parsePlace(us) : null };
}

const boards = new Map<string, { at: number; jobs: Job[] }>();
// Greenhouse, Lever and Ashby send the whole list, with descriptions, in one request
async function readBoard(site: Site): Promise<Job[]> {
  const key = `${site.ats}:${site.token}`;
  const saved = boards.get(key);
  if (saved && Date.now() - saved.at < 10 * 60000) return saved.jobs;
  let jobs: Job[];
  if (site.ats === "greenhouse") {
    const d = await getJson(site, `https://boards-api.greenhouse.io/v1/boards/${site.token}/jobs?content=true`);
    jobs = d.jobs.map((j: any) => ({ id: String(j.id), title: j.title.trim(), url: j.absolute_url, ...textPlace([j.location?.name || ""]),
      mode: modeOf(j.location?.name || ""), postedAt: time(j.first_published), description: toText(decode(j.content || "")), reqId: "" }));
  } else if (site.ats === "lever") {
    const d = await getJson(site, `https://api.lever.co/v0/postings/${site.token}?mode=json`);
    jobs = d.map((j: any) => ({ id: j.id, title: j.text.trim(), url: j.hostedUrl,
      ...textPlace(j.categories?.allLocations || [j.categories?.location || ""], j.country && !j.categories?.allLocations?.[1] ? j.country === "US" : undefined),
      mode: modeOf(j.workplaceType || j.categories?.location || ""), postedAt: time(j.createdAt),
      description: [j.descriptionPlain, ...(j.lists || []).map((l: any) => `${l.text}\n${toText(l.content || "")}`), j.additionalPlain]
        .filter(Boolean).join("\n\n"), reqId: "" }));
  } else {
    const d = await getJson(site, `https://api.ashbyhq.com/posting-api/job-board/${site.token}`);
    jobs = d.jobs.filter((j: any) => j.isListed !== false).map((j: any) => {
      const country = j.address?.postalAddress?.addressCountry;
      const others = (j.secondaryLocations || []).map((l: any) => l.location);
      return { id: j.id, title: j.title.trim(), url: j.jobUrl,
        ...textPlace([j.location || "", ...others], country && !others.length ? /^(US|USA|United States( of America)?)$/i.test(country) : undefined),
        mode: j.isRemote ? "Remote" : modeOf(j.workplaceType || j.location || ""), postedAt: time(j.publishedAt),
        description: j.descriptionPlain || toText(j.descriptionHtml || ""), reqId: "" };
    });
  }
  if (boards.size > 20) boards.clear();
  boards.set(key, { at: Date.now(), jobs });
  return jobs;
}

// Workday only says "Posted Today", "Posted 3 Days Ago" or "Posted 30+ Days Ago"
export function workdayDate(text = ""): number | null {
  if (/today/i.test(text)) return Date.now();
  if (/yesterday/i.test(text)) return Date.now() - DAY;
  const m = text.match(/(\d+)(\+?) days? ago/i);
  return m ? Date.now() - (Number(m[1]) + (m[2] ? 1 : 0)) * DAY : null;
}
const workdayApi = (site: Site) => {
  const [tenant, , name] = site.token.split("/");
  return `https://${site.host}/wday/cxs/${tenant}/${name}`;
};

// partTimeId: the id of the "Part time" filter, on Workday sites that offer it
type Page = { jobs: Job[]; total: number; last: boolean; size: number; partTimeId?: string };
async function readPage(site: Site, start: number, partTime = ""): Promise<Page> {
  if (site.ats === "eightfold") {
    const d = (await getJson(site, `https://${site.host}/api/pcsx/search?domain=${encodeURIComponent(site.token)}` +
      `&query=${encodeURIComponent(site.search)}&location=United%20States&start=${start}&sort_by=timestamp`)).data;
    if (!Array.isArray(d?.positions)) throw new UserError(`${site.host} did not send a job list that can be read.`);
    const size = d.positions.length;
    return { jobs: d.positions.map((j: any) => eightfoldJob(site, j)), total: d.count || 0, size, last: !size || start + size >= d.count };
  }
  if (site.ats === "workday") {
    const d = await getJson(site, `${workdayApi(site)}/jobs`, { appliedFacets: partTime ? { ...site.facets, timeType: [partTime] } : site.facets, limit: 20, offset: start, searchText: site.search });
    const list = (d.jobPostings || []).filter((j: any) => j.externalPath);
    const size = (d.jobPostings || []).length;
    const partTimeId = (d.facets || []).find((f: any) => f.facetParameter === "timeType")?.values
      ?.find((v: any) => /part[- ]?time/i.test(v.descriptor || ""))?.id;
    return { total: d.total || 0, size, last: size < 20, partTimeId, jobs: list.map((j: any) => {
      // "3 Locations" or nothing at all: checked when the job itself is read
      const unclear = !j.locationsText || /^\d+ locations$/i.test(j.locationsText);
      return { id: j.externalPath, title: j.title, url: `https://${site.host}/${site.token.split("/")[2]}${j.externalPath}`,
        ...(unclear ? { location: j.locationsText || "Location is checked when adding", place: { city: null, state: null } } : textPlace([j.locationsText || ""])),
        mode: "Onsite", postedAt: workdayDate(j.postedOn), postedLabel: /\+/.test(j.postedOn || "") ? j.postedOn : undefined,
        description: "", reqId: "" };
    }) };
  }
  const jobs = await readBoard(site);
  return { jobs, total: jobs.length, size: jobs.length, last: true };
}

async function readJob(site: Site, id: string): Promise<Job> {
  if (site.ats === "eightfold") {
    if (!/^\d+$/.test(id)) throw new Gone();
    const d = await getJson(site, `https://${site.host}/api/pcsx/position_details?position_id=${id}&domain=${encodeURIComponent(site.token)}&hl=en`);
    if (!d?.data?.id) throw new Gone();
    return eightfoldJob(site, d.data);
  }
  if (site.ats === "workday") {
    if (!/^\/job\/[^?#]+$/.test(id) || id.includes("..")) throw new Gone();
    const info = (await getJson(site, `${workdayApi(site)}${id}`)).jobPostingInfo;
    if (!info) throw new Gone();
    const country: string = info.country?.descriptor || "";
    return { id, title: info.title, url: info.externalUrl || `https://${site.host}/${site.token.split("/")[2]}${id}`,
      ...textPlace([info.location || "", ...(info.additionalLocations || [])], country ? /United States/i.test(country) : undefined),
      mode: modeOf(`${info.remoteType || ""} ${info.location || ""}`), postedAt: workdayDate(info.postedOn),
      description: toText(info.jobDescription || ""), reqId: info.jobReqId || "", partTime: /part/i.test(info.timeType || "") };
  }
  const job = (await readBoard(site)).find((j) => j.id === id);
  if (!job) throw new Gone();
  return job;
}

// ---------- Jobs already on YPropel ----------
// Own key prefix, so the other company import never hides these jobs
const keyOf = (site: Site, id: string) => `link:${site.ats}:${site.token}:${id}`;
const REQ = /^[A-Z]{1,4}-?\d{5,}$/i;

// Job id -> true if students can see it, false if it is on YPropel but hidden
async function alreadySaved(site: Site, company: string, jobs: Job[]): Promise<Map<string, boolean>> {
  const saved = new Map<string, boolean>();
  if (!jobs.length) return saved;
  const reqs = jobs.map((j) => j.reqId).filter((r) => REQ.test(r));
  const { rows } = await query(
    `SELECT source_job_id, apply_url, is_active FROM jobs
     WHERE source_job_id = ANY($1::text[]) OR apply_url = ANY($2::text[])
        OR (LOWER(TRIM(company)) = LOWER(TRIM($3)) AND apply_url LIKE '%myworkdayjobs.com%'
            AND substring(apply_url from '_([A-Za-z]{1,4}-?[0-9]{5,})(-[0-9]+)?/?$') = ANY($4::text[]))`,
    [jobs.map((j) => keyOf(site, j.id)), jobs.map((j) => j.url), company, reqs]);
  // The same job may have been imported earlier from the company's Workday page
  const reqOf = (url: string) =>
    /myworkdayjobs\.com/.test(url || "") ? url.match(/_([A-Za-z]{1,4}-?\d{5,})(-\d+)?\/?$/)?.[1] : undefined;
  for (const j of jobs) {
    const same = rows.filter((r: any) => r.source_job_id === keyOf(site, j.id) || r.apply_url === j.url ||
      (REQ.test(j.reqId) && reqOf(r.apply_url) === j.reqId));
    if (same.length) saved.set(j.id, same.some((r: any) => r.is_active));
  }
  return saved;
}

// ---------- Scan and import ----------
// hourly: only part-time jobs are read where the site has that filter, because long store lists take very long otherwise.
// partTime is that filter's id; the admin page sends it back with every next request.
export async function scan(link: string, days: number, start: number, hourly = false, partTime = "") {
  const site = await findSite(link);
  const began = Date.now();
  const oldest = days ? began - days * DAY : 0;
  const out = { company: site.company, jobs: [] as object[], next: null as number | null, waitMs: 0, total: 0,
    abroad: 0, undated: 0, insurance: 0, search: site.search, filters: Object.keys(site.facets).length,
    perMinute: site.ats === "workday" ? WORKDAY_PER_MINUTE : 0, partTime };
  const found: Job[] = [];
  for (;;) {
    let page: Page;
    try {
      page = await readPage(site, start, partTime);
      if (hourly && !start && !partTime && page.partTimeId && !site.facets.timeType) {
        out.partTime = partTime = page.partTimeId;
        page = await readPage(site, start, partTime);
      }
    } catch (err) {
      if (err instanceof Gone) throw new UserError("No job list was found at that link. Check that it opens the company's career page.");
      if (!(err instanceof Busy)) throw err;
      Object.assign(out, { next: start, waitMs: err.waitMs }); // the page waits, then continues from here
      break;
    }
    out.total = Math.max(out.total, page.total); // Workday gives the total with the first page only
    for (const j of page.jobs) {
      if (days && !j.postedAt) out.undated++;
      else if (days && j.postedAt! < oldest) continue;
      else if (!j.place) out.abroad++;
      else if (INSURANCE.test(j.title)) out.insurance++;
      else found.push(j);
    }
    start += page.size;
    // Eightfold and Workday list the newest jobs first, so a page with only older jobs ends the search
    const onlyOld = days > 0 && page.jobs.length > 0 && page.jobs.every((j) => j.postedAt !== null && j.postedAt < oldest);
    if (page.last || onlyOld) break;
    if (Date.now() - began > SCAN_BUDGET_MS) { out.next = start; break; }
  }
  const saved = await alreadySaved(site, site.company, found);
  out.jobs = found.map((j) => ({ id: j.id, title: j.title, location: j.location, url: j.url, postedAt: j.postedAt, postedLabel: j.postedLabel,
    level: levelOf(j.title), status: saved.has(j.id) ? (saved.get(j.id) ? "saved" : "hidden") : "new" }));
  return out;
}

// allHourly: the admin is importing hourly jobs, so every chosen job is saved as hourly whatever its title says
export async function importJobs(link: string, companyName: string, ids: string[], userId: number, allHourly = false) {
  const site = await findSite(link);
  const company = companyName.trim() || site.company;
  const out = { added: [] as string[], already: [] as string[], skipped: [] as { id: string; title: string; reason: string }[],
    remaining: [] as string[], waitMs: 0 };
  const table = (await query(`SELECT name, pillar_slug FROM job_categories`)).rows;
  // Linked to a company profile only if one exists; this import never creates profiles
  const companyId = (await query(`SELECT id FROM companies WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`, [company])).rows[0]?.id ?? null;

  const before = await query(`SELECT source_job_id FROM jobs WHERE source_job_id = ANY($1::text[])`, [ids.map((id) => keyOf(site, id))]);
  const savedKeys = new Set(before.rows.map((r: any) => r.source_job_id));

  for (let i = 0; i < ids.length; i++) {
    if (savedKeys.has(keyOf(site, ids[i]))) { out.already.push(ids[i]); continue; } // no need to read it again
    let job: Job;
    try {
      job = await readJob(site, ids[i]);
    } catch (err: any) {
      if (err instanceof Busy) {
        out.remaining = ids.slice(i);
        out.waitMs = err.waitMs;
        break;
      }
      out.skipped.push({ id: ids[i], title: "", reason: err instanceof Gone ? "the company has just closed it" : `could not be read (${err.message})` });
      continue;
    }
    const skip = (reason: string) => out.skipped.push({ id: ids[i], title: job.title, reason });
    if (!job.place) { skip("not in the US"); continue; }
    if (INSURANCE.test(job.title)) { skip("insurance job"); continue; }
    if (!job.description) { skip("the company gave no description"); continue; }
    if ((await alreadySaved(site, company, [job])).size) { out.already.push(ids[i]); continue; }

    const level = levelOf(job.title);
    // YPropel has three job types; jobs of other levels are filed under entry level
    const jobType = allHourly || level === "hourly" || (level === "unstated" && job.partTime) ? "hourly"
      : level === "internship" ? "internship" : "entry_level";
    const cats = categoriesFor(job.title, jobType, table);
    try {
      await query(
        `INSERT INTO jobs
          (title, description, category, categories, company, location, salary, apply_url, posted_by, posted_at, is_active,
           expires_at, job_type, country, state, city, source_job_id, status, company_id, plan_type, is_featured, pillar_slug)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),TRUE,NOW() + INTERVAL '30 days',
           $10,'United States',$11,$12,$13,'published',$14,'free',FALSE,$15)`,
        [job.title, job.description, cats[0].name, cats.map((c) => c.name), company, job.mode, salaryIn(job.description), job.url, userId,
         // posted_at is the day the job is added, because the jobs pages show and sort by it
         jobType,
         job.place.state, job.place.city, keyOf(site, job.id), companyId, cats[0].pillar_slug]);
      out.added.push(ids[i]);
    } catch (err: any) {
      // One job the database refuses does not stop the others, and the admin sees why
      console.error(`Could not save ${job.title}:`, err);
      skip(`could not be saved (${err.message})`);
    }
  }
  return out;
}

// Jobs added earlier through this import get today's date, so they show at the top of the jobs pages
export async function moveToTop(link: string, ids: string[]) {
  const site = await findSite(link);
  const res = await query(
    `UPDATE jobs SET posted_at = NOW() WHERE is_active = TRUE AND source_job_id = ANY($1::text[]) RETURNING source_job_id`,
    [ids.map((id) => keyOf(site, id))]);
  const moved = new Set(res.rows.map((r: any) => r.source_job_id));
  return { moved: ids.filter((id) => moved.has(keyOf(site, id))) };
}

export function registerCareerPageImport(router: Router, adminOnly: any) {
  const run = (work: (req: any) => Promise<object>): RequestHandler => async (req: Request, res: Response) => {
    try {
      res.json(await work(req));
    } catch (err: any) {
      if (err instanceof UserError) { res.status(400).json({ error: err.message }); return; }
      if (err instanceof Busy) { res.status(429).json({ error: "The company's site is busy. Please try again in a minute." }); return; }
      console.error("Career page import failed:", err);
      res.status(500).json({ error: "Something went wrong on the server. The Render logs have the details." });
    }
  };
  const linkOf = (req: any) => {
    const link = String(req.body?.url || "").trim();
    let ok = /^https:\/\/\S+$/i.test(link);
    try { new URL(link); } catch { ok = false; }
    if (!ok) throw new UserError("Please paste the full career page link, starting with https://");
    return link;
  };
  router.post("/career-page/scan", adminOnly, run((req) => {
    const days = [5, 15, 30].includes(Number(req.body?.days)) ? Number(req.body.days) : 0;
    return scan(linkOf(req), days, Math.max(0, Math.floor(Number(req.body?.start)) || 0),
      req.body?.hourly === true, /^[0-9a-f]{32}$/i.test(req.body?.partTime) ? req.body.partTime : "");
  }));
  router.post("/career-page/move-to-top", adminOnly, run((req) =>
    moveToTop(linkOf(req), (Array.isArray(req.body?.ids) ? req.body.ids : []).slice(0, 5000).map(String))));
  router.post("/career-page/import", adminOnly, run((req) => {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).slice(0, 10).map(String);
    return importJobs(linkOf(req), String(req.body?.company || ""), ids, req.user.userId, req.body?.hourly === true);
  }));
}
