// Slow Workday import: runs on the server in the background, one Workday company at a time with a long
// pause between companies, so Workday does not refuse our server. Started and stopped from
// /admin/company-job-import. It keeps running if the admin closes the page, but stops if the server restarts.
import { query } from "../../db";
import { importCompanyJobs, workdayCompaniesFor, workday, slowTenants, tenantOfSource, Source, ROLE_GROUP_NAMES } from "./companyJobImport";

const GAP_MS = 20 * 1000; // pause between two companies (each Workday request is already spaced 25 s apart)
const BUSY_WAIT_MS = 5 * 60 * 1000; // extra pause after Workday says "slow down"
const MAX_TRIES = 3; // a busy company is put back at the end of the line up to this many times

type Mode = "internship" | "entry_level" | "hourly";
const state = {
  running: false, stopRequested: false,
  mode: "internship" as Mode, group: "all", maxDays: 0 as number | undefined,
  total: 0, done: 0, current: "", nextAt: 0,
  added: 0, closed: 0, failed: [] as string[], gaveUp: [] as string[],
  startedAt: 0, finishedAt: 0, log: [] as string[],
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const note = (line: string) => {
  state.log.unshift(`${new Date().toLocaleTimeString("en-US", { timeZone: "America/New_York" })} ${line}`);
  state.log = state.log.slice(0, 30);
};

// Waits, but wakes up early when Stop is clicked
async function pause(ms: number) {
  state.nextAt = Date.now() + ms;
  while (Date.now() < state.nextAt && !state.stopRequested) await sleep(1000);
  state.nextAt = 0;
}

async function runLoop(list: Source[]) {
  const deps: any = { query, categorizeTitle: () => "", splitLocation: () => ({}), getOrCreateCompanyByName: async () => ({ id: null }) };
  const queue = list.map((source) => ({ source, tries: 0 }));
  list.forEach((s) => slowTenants.add(tenantOfSource(s)));
  try {
    while (queue.length && !state.stopRequested) {
      const item = queue.shift()!;
      state.current = item.source.name;
      // A site that refused us recently is left alone a little longer
      workday.pausedUntil.delete(tenantOfSource(item.source));
      let busy = false;
      try {
        const s = await importCompanyJobs(deps, false, [item.source], state.mode, state.maxDays);
        state.added += s.added;
        state.closed += s.closed;
        state.failed.push(...s.failed);
        busy = s.retryLater.length > 0;
        if (!busy) {
          state.done++;
          note(`${item.source.name}: ${s.added} added${s.closed ? `, ${s.closed} hidden` : ""}${s.failed.length ? " (could not load)" : ""}`);
        }
      } catch (err: any) {
        state.done++;
        state.failed.push(`${item.source.name}: ${err.message}`);
        note(`${item.source.name}: error ${err.message}`);
      }
      if (busy) {
        item.tries++;
        if (item.tries < MAX_TRIES) {
          queue.push(item);
          note(`${item.source.name}: Workday busy, will try again later`);
        } else {
          state.done++;
          state.gaveUp.push(item.source.name);
          note(`${item.source.name}: Workday still busy after ${MAX_TRIES} tries, skipped`);
        }
      }
      state.current = "";
      if (queue.length && !state.stopRequested) await pause(busy ? BUSY_WAIT_MS : GAP_MS);
    }
    note(state.stopRequested ? "Stopped." : "Finished all companies.");
  } finally {
    list.forEach((s) => slowTenants.delete(tenantOfSource(s)));
    state.running = false;
    state.stopRequested = false;
    state.current = "";
    state.finishedAt = Date.now();
  }
}

export function registerSlowWorkdayRoutes(app: any, authenticateToken: any) {
  const adminOnly = (req: any, res: any) => {
    if (req.user?.isAdmin) return true;
    res.status(403).json({ error: "Admins only" });
    return false;
  };
  const status = () => ({ ...state, waitSeconds: state.nextAt ? Math.max(0, Math.round((state.nextAt - Date.now()) / 1000)) : 0 });

  app.get("/admin/jobs/slow-workday", authenticateToken, (req: any, res: any) => {
    if (adminOnly(req, res)) res.json(status());
  });

  app.post("/admin/jobs/slow-workday/start", authenticateToken, (req: any, res: any) => {
    if (!adminOnly(req, res)) return;
    if (state.running) return res.status(409).json({ error: "The slow Workday import is already running." });
    const mode: Mode = ["entry_level", "hourly"].includes(req.body?.mode) ? req.body.mode : "internship";
    const group = mode === "hourly" ? "hourly" : ROLE_GROUP_NAMES.includes(req.body?.group) ? req.body.group : "all";
    const list = workdayCompaniesFor(group, mode);
    Object.assign(state, {
      running: true, stopRequested: false, mode, group, maxDays: Number(req.body?.maxDays) || undefined,
      total: list.length, done: 0, current: "", nextAt: 0, added: 0, closed: 0, failed: [], gaveUp: [],
      startedAt: Date.now(), finishedAt: 0, log: [],
    });
    note(`Started: ${list.length} Workday companies (${group === "all" ? "all job types" : group}, ${mode === "internship" ? "internships" : mode === "hourly" ? "hourly and part-time" : "entry-level"}).`);
    runLoop(list).catch((err) => { note(`Stopped by an error: ${err.message}`); });
    res.json(status());
  });

  app.post("/admin/jobs/slow-workday/stop", authenticateToken, (req: any, res: any) => {
    if (!adminOnly(req, res)) return;
    if (state.running) { state.stopRequested = true; note("Stopping..."); }
    res.json(status());
  });
}
