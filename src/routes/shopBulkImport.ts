// =====================================================================
// Shop: bulk add affiliate products  (mounted at /admin/shop)
//
//   POST /admin/shop/preview-links   -> { links: string[] } -> filled-in rows to review
//   POST /admin/shop/products/bulk   -> { category_slug, items: [...] } -> saves them
//
// Amazon links: we do NOT open amazon.com product pages (Amazon forbids
// scraping). We read the product ID (ASIN) and name from the link itself,
// and add your Associate tag (env AMAZON_ASSOCIATE_TAG) if the link has none.
// Amazon prices are not stored: Amazon only allows prices that come from its
// API, so the shop shows "See price on Amazon" instead.
//
// Other stores (Walmart, Target, IKEA, ...): we read the page's public
// preview info (title, image, price), the same data a link preview uses.
// =====================================================================
import express, { RequestHandler } from "express";
import { query } from "../../db";

const MAX_LINKS = 50;
const FETCH_TIMEOUT_MS = 8000;
const MAX_HTML_BYTES = 1_500_000;

export type PreviewRow = {
  input: string;
  ok: boolean;
  store: string;
  title: string;
  price_text: string;
  image_url: string;
  affiliate_url: string;
  warning?: string;
  error?: string;
};

// ---------- helpers ----------
const AMAZON_HOST = /(^|\.)amazon\.(com|ca|co\.uk|de|fr|it|es|in|com\.au|co\.jp|com\.mx)$/i;
const AMAZON_SHORT = /^(amzn\.to|a\.co|amzn\.com)$/i;

function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0 || a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  return h.includes(":") || h.startsWith("[");
}

function parseUrl(raw: string): URL | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (isPrivateHost(u.hostname)) return null;
    return u;
  } catch {
    return null;
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function storeName(host: string): string {
  const h = host.replace(/^www\./, "").toLowerCase();
  if (AMAZON_HOST.test(h) || AMAZON_SHORT.test(h)) return "Amazon";
  const base = h.split(".").slice(-2, -1)[0] || h;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

// Follow redirects of a short link WITHOUT downloading the page.
async function resolveRedirect(u: URL): Promise<URL> {
  let current = u;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(current.toString(), {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      const next = parseUrl(new URL(loc, current).toString());
      if (!next) break;
      current = next;
      if (AMAZON_HOST.test(current.hostname)) break;
    } else break;
  }
  return current;
}

// ---------- Amazon ----------
function titleFromAmazonSlug(u: URL): string {
  // e.g. /Mainstays-Twin-XL-Sheet-Set/dp/B0ABC12345
  const parts = u.pathname.split("/").filter(Boolean);
  const i = parts.findIndex((p) => p === "dp" || p === "gp");
  const slug = i > 0 ? parts[i - 1] : "";
  if (!slug || /^(dp|gp|product|exec|s)$/i.test(slug)) return "";
  try {
    return decodeURIComponent(slug).replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  } catch {
    return slug.replace(/[-_]+/g, " ").trim();
  }
}

async function previewAmazon(input: string, u: URL): Promise<PreviewRow> {
  const row: PreviewRow = {
    input, ok: false, store: "Amazon", title: "", price_text: "", image_url: "", affiliate_url: "",
  };
  let full = u;
  if (AMAZON_SHORT.test(u.hostname)) {
    try {
      full = await resolveRedirect(u);
    } catch {
      /* keep short link */
    }
  }

  const asinMatch =
    full.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/asin)\/([A-Z0-9]{10})/i) ||
    full.pathname.match(/\/([A-Z0-9]{10})(?:[/?]|$)/);
  const asin = asinMatch ? asinMatch[1].toUpperCase() : "";
  const tag = full.searchParams.get("tag") || u.searchParams.get("tag") || process.env.AMAZON_ASSOCIATE_TAG || "";

  if (asin) {
    const tld = (full.hostname.match(/amazon\.([a-z.]+)$/i) || [])[1] || "com";
    const host = `www.amazon.${tld.toLowerCase()}`;
    row.affiliate_url = `https://${host}/dp/${asin}${tag ? `?tag=${encodeURIComponent(tag)}` : ""}`;
  } else if (AMAZON_SHORT.test(u.hostname)) {
    row.affiliate_url = u.toString(); // short SiteStripe link already carries your tag
  } else {
    row.error = "Couldn't find the Amazon product ID in this link.";
    return row;
  }

  row.title = titleFromAmazonSlug(full);
  const warnings: string[] = [];
  if (!tag && !AMAZON_SHORT.test(u.hostname)) warnings.push("No Associate tag: set AMAZON_ASSOCIATE_TAG on Render");
  if (!row.title) warnings.push("Type a product name");
  warnings.push("No photo for Amazon items (Amazon rules): add your own photo or leave blank");
  row.warning = warnings.join(". ");
  row.ok = true;
  return row;
}

// ---------- Other stores (public preview tags) ----------
function metaContent(html: string, keys: string[]): string {
  for (const key of keys) {
    const k = key.replace(/[.:]/g, "\\$&");
    const val = `content=(?:"([^"]*)"|'([^']*)')`;
    const re1 = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${k}["'][^>]*${val}`, "i");
    const re2 = new RegExp(`<meta[^>]+${val}[^>]*(?:property|name|itemprop)=["']${k}["']`, "i");
    const m = html.match(re1) || html.match(re2);
    const v = m ? (m[1] ?? m[2] ?? "") : "";
    if (v.trim()) return decodeEntities(v);
  }
  return "";
}

function jsonLdProduct(html: string): { name?: string; image?: string; price?: string; currency?: string } {
  const blocks = html.match(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const b of blocks) {
    const body = b.replace(/^<script[^>]*>/i, "").replace(/<\/script>$/i, "");
    let data: any;
    try { data = JSON.parse(body); } catch { continue; }
    const items: any[] = [];
    const walk = (x: any) => {
      if (!x || typeof x !== "object") return;
      if (Array.isArray(x)) return x.forEach(walk);
      items.push(x);
      if (x["@graph"]) walk(x["@graph"]);
    };
    walk(data);
    const p = items.find((x) => String(x["@type"]).toLowerCase().includes("product"));
    if (!p) continue;
    const offer = Array.isArray(p.offers) ? p.offers[0] : p.offers;
    const img = Array.isArray(p.image) ? p.image[0] : p.image;
    return {
      name: p.name,
      image: typeof img === "string" ? img : img?.url,
      price: offer?.price ?? offer?.lowPrice,
      currency: offer?.priceCurrency,
    };
  }
  return {};
}

function formatPrice(amount: string | number | undefined, currency?: string): string {
  if (amount === undefined || amount === null || amount === "") return "";
  const n = Number(String(amount).replace(/[^0-9.]/g, ""));
  if (!isFinite(n) || n <= 0) return "";
  return (!currency || currency.toUpperCase() === "USD" ? "$" : currency.toUpperCase() + " ") + n.toFixed(2);
}

async function previewOtherStore(input: string, u: URL): Promise<PreviewRow> {
  const row: PreviewRow = {
    input, ok: false, store: storeName(u.hostname), title: "", price_text: "", image_url: "", affiliate_url: u.toString(),
  };
  try {
    const res = await fetch(u.toString(), {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; YPropelLinkPreview/1.0)",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    const finalUrl = parseUrl(res.url) || u;
    row.store = storeName(finalUrl.hostname);
    if (AMAZON_HOST.test(finalUrl.hostname)) {
      await res.body?.cancel().catch(() => {}); // don't read Amazon pages
      // An affiliate redirect that lands on Amazon: treat as Amazon, keep the original link.
      const r = await previewAmazon(input, finalUrl);
      r.affiliate_url = u.toString();
      return r;
    }
    if (!res.ok) {
      row.error = `The store blocked the preview (error ${res.status}). Fill it in by hand.`;
      row.ok = true; // still let her save it manually
      return row;
    }
    const buf = await res.arrayBuffer();
    const html = Buffer.from(buf.slice(0, MAX_HTML_BYTES)).toString("utf8");

    const ld = jsonLdProduct(html);
    row.title =
      metaContent(html, ["og:title", "twitter:title"]) ||
      (ld.name ? decodeEntities(String(ld.name)) : "") ||
      decodeEntities((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || "");
    let img = metaContent(html, ["og:image", "og:image:secure_url", "twitter:image"]) || ld.image || "";
    if (img) {
      try { img = new URL(img, finalUrl).toString(); } catch { img = ""; }
    }
    row.image_url = img.startsWith("http") ? img : "";
    row.price_text =
      formatPrice(metaContent(html, ["product:price:amount", "og:price:amount", "price"]),
                  metaContent(html, ["product:price:currency", "og:price:currency"])) ||
      formatPrice(ld.price, ld.currency);

    const missing = [!row.title && "name", !row.image_url && "photo", !row.price_text && "price"].filter(Boolean);
    if (missing.length) row.warning = `Couldn't find: ${missing.join(", ")}`;
    row.ok = true;
  } catch (e: any) {
    row.error = e?.name === "TimeoutError" ? "The store took too long. Fill it in by hand." : "Couldn't open this link. Fill it in by hand.";
    row.ok = true;
  }
  return row;
}

export const _test = { metaContent, jsonLdProduct, formatPrice };

export async function previewLink(input: string): Promise<PreviewRow> {
  const u = parseUrl(input);
  if (!u) {
    return { input, ok: false, store: "", title: "", price_text: "", image_url: "", affiliate_url: "", error: "Not a valid web link" };
  }
  if (AMAZON_HOST.test(u.hostname) || AMAZON_SHORT.test(u.hostname)) return previewAmazon(input, u);
  return previewOtherStore(input, u);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------- DB ----------
export async function ensureShopTables() {
  // Products added from Amazon links may have no photo.
  await query(`ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS store TEXT`);
  await query(`ALTER TABLE shop_products ALTER COLUMN image_url DROP NOT NULL`).catch(() => {});
}

// ---------- Router ----------
export function createShopBulkRouter({ authenticateToken }: { authenticateToken: RequestHandler }) {
  const router = express.Router();

  const adminOnly: RequestHandler = (req: any, res, next) => {
    if (!req.user?.isAdmin) {
      res.status(403).json({ error: "Admins only" });
      return;
    }
    next();
  };

  router.post("/preview-links", authenticateToken, adminOnly, async (req: any, res: any) => {
    try {
      const raw: unknown = req.body?.links;
      const text = Array.isArray(raw) ? raw.join("\n") : String(raw || "");
      const links = Array.from(
        new Set(text.split(/[\s,]+/).map((s) => s.trim()).filter((s) => /^https?:\/\//i.test(s)))
      );
      if (links.length === 0) return res.status(400).json({ error: "Paste at least one link (starting with https://)" });
      if (links.length > MAX_LINKS) return res.status(400).json({ error: `Please paste up to ${MAX_LINKS} links at a time` });

      const rows = await mapLimit(links, 5, previewLink);

      // Flag links already in the shop
      const urls = rows.map((r) => r.affiliate_url).filter(Boolean);
      if (urls.length) {
        const existing = await query(`SELECT affiliate_url FROM shop_products WHERE affiliate_url = ANY($1)`, [urls]);
        const set = new Set(existing.rows.map((r: any) => r.affiliate_url));
        rows.forEach((r) => {
          if (set.has(r.affiliate_url)) r.warning = "Already in your shop" + (r.warning ? `. ${r.warning}` : "");
        });
      }
      res.json({ rows });
    } catch (e: any) {
      console.error("[SHOP] preview failed:", e?.message || e);
      res.status(500).json({ error: "Failed to read the links" });
    }
  });

  router.post("/products/bulk", authenticateToken, adminOnly, async (req: any, res: any) => {
    const { category_slug, items } = req.body || {};
    if (!category_slug || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "category_slug and items are required" });
    }
    if (items.length > MAX_LINKS) return res.status(400).json({ error: `Up to ${MAX_LINKS} products at a time` });
    try {
      const cat = await query(`SELECT id FROM shop_categories WHERE slug = $1`, [category_slug]);
      if (cat.rowCount === 0) return res.status(400).json({ error: "Invalid category" });
      const categoryId = cat.rows[0].id;

      let added = 0;
      const skipped: { title: string; reason: string }[] = [];
      for (const it of items) {
        const title = String(it?.title || "").trim().slice(0, 300);
        const url = parseUrl(String(it?.affiliate_url || ""));
        const image = String(it?.image_url || "").trim();
        if (!title || !url) {
          skipped.push({ title: title || String(it?.affiliate_url || ""), reason: "Missing name or link" });
          continue;
        }
        const affiliateUrl = url.toString();
        const isAmazon = AMAZON_HOST.test(url.hostname) || AMAZON_SHORT.test(url.hostname);
        const dup = await query(`SELECT 1 FROM shop_products WHERE affiliate_url = $1 LIMIT 1`, [affiliateUrl]);
        if ((dup.rowCount ?? 0) > 0) {
          skipped.push({ title, reason: "Already in your shop" });
          continue;
        }
        await query(
          `INSERT INTO shop_products
             (category_id, title, note, price_text, image_url, affiliate_url, store, is_active, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, NOW())`,
          [
            categoryId,
            title,
            String(it?.note || "").trim() || null,
            isAmazon ? null : String(it?.price_text || "").trim() || null, // no stored Amazon prices
            /^https:\/\//i.test(image) ? image : null,
            affiliateUrl,
            String(it?.store || "").trim() || (isAmazon ? "Amazon" : storeName(url.hostname)),
          ]
        );
        added++;
      }
      console.log(`[SHOP] bulk add by ${req.user?.userId}: added=${added} skipped=${skipped.length}`);
      res.json({ success: true, added, skipped });
    } catch (e: any) {
      console.error("[SHOP] bulk add failed:", e?.message || e);
      res.status(500).json({ error: "Failed to save products" });
    }
  });

  return router;
}
