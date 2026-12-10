/**
 * Fetches remote images (logo, signature) for the PDF builders.
 * Cached in memory so printing twenty bills does not mean twenty downloads,
 * and failure is always silent — a bill must never fail to print because a
 * logo URL went down.
 */
import fs from "fs";
import path from "path";

const cache = new Map<string, { at: number; buf: Buffer | null }>();
const TTL_MS = 30 * 60 * 1000;
const MAX_BYTES = 3 * 1024 * 1024;

export async function fetchImage(url?: string): Promise<Buffer | null> {
  const src = (url || "").trim();
  if (!src || !/^https?:\/\//i.test(src)) return null;

  const hit = cache.get(src);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.buf;

  let buf: Buffer | null = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const res = await fetch(src, { signal: ctrl.signal, redirect: "follow" });
    clearTimeout(timer);
    if (res.ok) {
      const type = res.headers.get("content-type") || "";
      // pdfkit can only embed PNG and JPEG.
      if (/image\/(png|jpe?g)/i.test(type) || /\.(png|jpe?g)(\?|$)/i.test(src)) {
        const ab = await res.arrayBuffer();
        if (ab.byteLength <= MAX_BYTES) buf = Buffer.from(ab);
      }
    }
  } catch {
    buf = null;
  }
  cache.set(src, { at: Date.now(), buf });
  return buf;
}

/**
 * The resort logo shipped with the app (backend/assets/brand-logo.png).
 * Used on invoices and vouchers until a logo is uploaded in Settings.
 * The path resolves the same from src/ (ts-node) and dist/ (built).
 */
let bundled: Buffer | null | undefined;
export function bundledLogo(): Buffer | null {
  if (bundled !== undefined) return bundled;
  try {
    bundled = fs.readFileSync(path.resolve(__dirname, "..", "..", "assets", "brand-logo.png"));
  } catch {
    bundled = null;
  }
  return bundled;
}

/** Remote logo when one is configured, otherwise the bundled mark. */
export async function fetchLogo(url?: string): Promise<Buffer | null> {
  return (await fetchImage(url)) || bundledLogo();
}

export function clearImageCache() {
  cache.clear();
  bundled = undefined;
}
