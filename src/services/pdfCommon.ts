import PDFDocument from "pdfkit";
import { SellerSnapshot } from "../models/Billing";
import { fetchImage, fetchLogo } from "./pdfAssets";

export const INK = "#14201a";
export const GREEN = "#1c3a2b";
export const GOLD = "#a8842f";
export const MUTED = "#6b7a71";
export const LINE = "#d7ded9";
export const WASH = "#f3f6f4";

export const PAGE = { width: 595.28, height: 841.89, margin: 40 };
export const CONTENT_W = PAGE.width - PAGE.margin * 2; // 515.28
export const LEFT = PAGE.margin;
export const RIGHT = PAGE.width - PAGE.margin;

export const rs = (n: number) => "Rs. " + (Math.round((Number(n) || 0) * 100) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const rs0 = (n: number) => "Rs. " + Math.round(Number(n) || 0).toLocaleString("en-IN");
export const qtyFmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000));

export const day = (d?: Date | null) =>
  d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }) : "-";
export const stamp = (d?: Date | null) =>
  d
    ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })
    : "-";

export type Doc = PDFKit.PDFDocument;

export function newDoc(title: string, subject: string): Doc {
  return new PDFDocument({
    size: "A4",
    margin: PAGE.margin,
    bufferPages: true,
    info: { Title: title, Subject: subject, Creator: "Livora Resort Platform" },
  });
}

/** Horizontal rule. */
export function hr(doc: Doc, y: number, color = LINE, width = 0.7, x1 = LEFT, x2 = RIGHT) {
  doc.save().moveTo(x1, y).lineTo(x2, y).lineWidth(width).strokeColor(color).stroke().restore();
}

/** Rounded panel with an optional fill. */
export function panel(doc: Doc, x: number, y: number, w: number, h: number, fill?: string, stroke = LINE) {
  doc.save().roundedRect(x, y, w, h, 5);
  if (fill) doc.fillAndStroke(fill, stroke);
  else doc.lineWidth(0.7).strokeColor(stroke).stroke();
  doc.restore();
}

export function label(doc: Doc, text: string, x: number, y: number, w?: number, color = GOLD) {
  doc.save().fillColor(color).font("Helvetica-Bold").fontSize(7).text(text.toUpperCase(), x, y, { width: w, characterSpacing: 1.1 }).restore();
}

export function kv(doc: Doc, k: string, v: string, x: number, y: number, w: number, kw = 74) {
  doc.save().fillColor(MUTED).font("Helvetica").fontSize(8).text(k, x, y, { width: kw });
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text(v || "-", x + kw, y, { width: w - kw });
  doc.restore();
}

/** Diagonal watermark across the current page (DRAFT, CANCELLED, PROFORMA…). */
export function watermark(doc: Doc, text: string, color = "#c6342e") {
  doc.save();
  doc.rotate(-32, { origin: [PAGE.width / 2, PAGE.height / 2] });
  doc.fillColor(color).opacity(0.1).font("Helvetica-Bold").fontSize(78).text(text.toUpperCase(), 0, PAGE.height / 2 - 50, { width: PAGE.width, align: "center", characterSpacing: 4 });
  doc.opacity(1).restore();
}

/**
 * Letterhead used by both the invoice and the voucher.
 * Returns the y position where body content can start.
 */
export async function letterhead(doc: Doc, seller: SellerSnapshot, docTitle: string, rightRows: [string, string][]) {
  const logo = await fetchLogo(seller.logoUrl);
  const top = PAGE.margin;
  let x = LEFT;

  if (logo) {
    try {
      doc.image(logo, x, top, { fit: [56, 50] });
      x += 66;
    } catch {
      /* unsupported image — fall through without a logo */
    }
  }

  const boxW = 182;
  const boxX = RIGHT - boxW;
  const nameW = boxX - 14 - x;
  doc.fillColor(GREEN).font("Helvetica-Bold").fontSize(15).text(seller.legalName || seller.tradeName || "", x, top + 2, { width: nameW });
  let y = doc.y + 1;
  if (seller.tradeName && seller.legalName && seller.tradeName !== seller.legalName) {
    doc.fillColor(MUTED).font("Helvetica").fontSize(8).text(seller.tradeName, x, y, { width: nameW });
    y = doc.y;
  }
  doc.fillColor(MUTED).font("Helvetica").fontSize(7.6);
  if (seller.address) { doc.text(seller.address, x, y, { width: nameW }); y = doc.y; }
  const contact = [seller.phone, seller.email].filter(Boolean).join("  ·  ");
  if (contact) { doc.text(contact, x, y, { width: nameW }); y = doc.y; }
  const ids = [seller.gstin && `GSTIN: ${seller.gstin}`, seller.pan && `PAN: ${seller.pan}`, seller.stateName && `State: ${seller.stateName}${seller.stateCode ? ` (${seller.stateCode})` : ""}`]
    .filter(Boolean)
    .join("   ");
  if (ids) { doc.fillColor(INK).font("Helvetica-Bold").fontSize(7.6).text(ids, x, y, { width: nameW }); y = doc.y; }

  // Right-hand document block
  const rowH = 12.5;
  // A long title ("Booking Confirmation Voucher") wraps, so the rows below it
  // are pushed down by however tall the title actually turns out to be.
  const titleOpts = { width: boxW - 20, characterSpacing: 1.4 } as const;
  const titleH = doc.font("Helvetica-Bold").fontSize(10.5).heightOfString(docTitle.toUpperCase(), titleOpts);
  const boxH = 14 + titleH + rightRows.length * rowH + 8;
  panel(doc, boxX, top, boxW, boxH, WASH);
  doc.fillColor(GREEN).font("Helvetica-Bold").fontSize(10.5).text(docTitle.toUpperCase(), boxX + 10, top + 7, titleOpts);
  let ry = top + 11 + titleH + 5;
  rightRows.forEach(([k, v]) => {
    doc.fillColor(MUTED).font("Helvetica").fontSize(7.6).text(k, boxX + 10, ry, { width: 66 });
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(7.8).text(v || "-", boxX + 76, ry, { width: boxW - 86, align: "right" });
    ry += rowH;
  });

  const bottom = Math.max(y, top + boxH, top + (logo ? 54 : 0)) + 10;
  hr(doc, bottom, GOLD, 1.2);
  return bottom + 12;
}

/** Page numbers + a one-line footer on every page. Call once, right before doc.end(). */
export function paginate(doc: Doc, footer: string) {
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    // Writing inside the bottom margin would make pdfkit spill onto a fresh
    // page, so the margin is dropped for the footer line.
    doc.page.margins.bottom = 0;
    const y = PAGE.height - 34;
    hr(doc, y - 6, LINE, 0.6);
    doc.fillColor(MUTED).font("Helvetica").fontSize(7).text(footer, LEFT, y, { width: CONTENT_W - 70 });
    doc.fillColor(MUTED).font("Helvetica").fontSize(7).text(`Page ${i + 1} of ${range.count}`, RIGHT - 70, y, { width: 70, align: "right" });
  }
}

/** Cursor helper that adds a page when the next block will not fit. */
export class Flow {
  y: number;
  constructor(private doc: Doc, startY: number, private bottomPad = 46) {
    this.y = startY;
  }
  room(h: number) {
    return this.y + h <= PAGE.height - this.bottomPad;
  }
  need(h: number, onNewPage?: (y: number) => number) {
    if (!this.room(h)) {
      this.doc.addPage();
      this.y = PAGE.margin;
      if (onNewPage) this.y = onNewPage(this.y);
    }
    return this.y;
  }
  move(h: number) {
    this.y += h;
    return this.y;
  }
}

/** Collect a finished PDF into a Buffer (for email attachments). Ends the doc. */
export function docToBuffer(doc: Doc): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.end();
  });
}
