import { IInvoice } from "../models/Billing";
import { ISettings } from "../models/Misc";
import { getSettings } from "./settings";
import { computeBill, sellerFromSettings } from "./billing";
import { fetchImage } from "./pdfAssets";
import {
  CONTENT_W, Doc, Flow, GOLD, GREEN, INK, LEFT, LINE, MUTED, PAGE, RIGHT, WASH,
  day, hr, kv, label, letterhead, newDoc, paginate, panel, qtyFmt, rs, stamp, watermark,
} from "./pdfCommon";

const TITLES: Record<IInvoice["type"], string> = {
  tax_invoice: "Tax Invoice",
  proforma: "Proforma Invoice",
  credit_note: "Credit Note",
};

interface Col {
  key: string;
  title: string;
  w: number;
  align?: "left" | "right";
}

function columns(showHsn: boolean): Col[] {
  return [
    { key: "n", title: "#", w: 16 },
    { key: "item", title: "Item / description", w: showHsn ? 134 : 170 },
    ...(showHsn ? [{ key: "hsn", title: "HSN", w: 36 } as Col] : []),
    { key: "qty", title: "Qty", w: 40, align: "right" },
    { key: "rate", title: "Rate", w: 50, align: "right" },
    { key: "disc", title: "Disc.", w: 54, align: "right" },
    { key: "taxable", title: "Taxable", w: 56, align: "right" },
    { key: "gstp", title: "GST", w: 26, align: "right" },
    { key: "gst", title: "GST amt", w: 50, align: "right" },
    { key: "amount", title: "Amount", w: 53, align: "right" },
  ];
}

function xs(cols: Col[]) {
  let x = LEFT;
  return cols.map((c) => {
    const at = x;
    x += c.w;
    return at;
  });
}

function tableHead(doc: Doc, cols: Col[], y: number) {
  const pos = xs(cols);
  panel(doc, LEFT, y, CONTENT_W, 17, GREEN, GREEN);
  cols.forEach((c, i) => {
    doc
      .fillColor("#eef3ef")
      .font("Helvetica-Bold")
      .fontSize(7)
      .text(c.title.toUpperCase(), pos[i] + 3, y + 5.5, { width: c.w - 6, align: c.align || "left", characterSpacing: 0.5 });
  });
  return y + 17;
}

export async function buildInvoicePdf(inv: IInvoice): Promise<Doc> {
  const settings = await getSettings();
  const billing = (settings.billing || {}) as ISettings["billing"];
  // Issued bills print their own snapshot; drafts preview against live settings.
  const seller = inv.seller?.legalName || inv.seller?.tradeName ? inv.seller : sellerFromSettings(settings);
  const showHsn = billing.showHsn !== false;
  const inter = inv.supplyType === "inter";
  const title = TITLES[inv.type] || "Tax Invoice";

  const doc = newDoc(`${title} ${inv.invoiceNo || "draft"}`, `${title} for ${inv.party?.name || ""}`);

  const rightRows: [string, string][] = [
    [inv.type === "credit_note" ? "Note no." : "Invoice no.", inv.invoiceNo || "DRAFT — not issued"],
    ["Date", day(inv.date)],
  ];
  if (inv.dueDate) rightRows.push(["Due date", day(inv.dueDate)]);
  if (inv.againstInvoiceNo) rightRows.push(["Against", inv.againstInvoiceNo]);
  rightRows.push(["Place of supply", `${inv.placeOfSupply || seller.stateName || "-"}${inv.placeOfSupplyCode ? ` (${inv.placeOfSupplyCode})` : ""}`]);
  rightRows.push(["Supply", inter ? "Inter-state (IGST)" : "Intra-state (CGST+SGST)"]);
  if (inv.reverseCharge) rightRows.push(["Reverse charge", "Yes"]);

  const startY = await letterhead(doc, seller, title, rightRows);
  const flow = new Flow(doc, startY);

  if (inv.status === "draft") watermark(doc, "Draft");
  if (inv.status === "cancelled") watermark(doc, "Cancelled");
  else if (inv.type === "proforma") watermark(doc, "Proforma", GOLD);

  /* ---------------- party + reference ---------------- */
  const halfW = (CONTENT_W - 10) / 2;
  const partyLines: string[] = [];
  if (inv.party?.company) partyLines.push(inv.party.company);
  if (inv.party?.address) partyLines.push(inv.party.address);
  const pc = [inv.party?.phone, inv.party?.email].filter(Boolean).join("  ·  ");
  if (pc) partyLines.push(pc);

  const refRows: [string, string][] = [];
  if (inv.bookingRef) refRows.push(["Booking", inv.bookingRef]);
  if (inv.roomNumber) refRows.push(["Room", inv.roomNumber]);
  refRows.push(["Status", inv.status === "issued" ? "Issued" : inv.status === "cancelled" ? "Cancelled" : "Draft"]);
  refRows.push(["Payment", inv.paymentStatus === "paid" ? "Paid in full" : inv.paymentStatus === "partial" ? "Part paid" : "Unpaid"]);

  const boxH = Math.max(72, 34 + partyLines.length * 10, 34 + refRows.length * 12);
  let y = flow.need(boxH + 14);
  panel(doc, LEFT, y, halfW, boxH);
  panel(doc, LEFT + halfW + 10, y, halfW, boxH, WASH);

  label(doc, inv.type === "credit_note" ? "Credit to" : "Billed to", LEFT + 10, y + 8, halfW - 20);
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(inv.party?.name || "-", LEFT + 10, y + 19, { width: halfW - 20 });
  let py = doc.y + 1;
  doc.fillColor(MUTED).font("Helvetica").fontSize(7.8);
  partyLines.forEach((l) => {
    doc.text(l, LEFT + 10, py, { width: halfW - 20 });
    py = doc.y;
  });
  if (inv.party?.gstin) {
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text(`GSTIN: ${inv.party.gstin}`, LEFT + 10, py + 1, { width: halfW - 20 });
    py = doc.y;
    if (inv.party.stateName) {
      doc.fillColor(MUTED).font("Helvetica").fontSize(7.4).text(`State: ${inv.party.stateName}${inv.party.stateCode ? ` (${inv.party.stateCode})` : ""}`, LEFT + 10, py, { width: halfW - 20 });
    }
  } else {
    doc.fillColor(MUTED).font("Helvetica-Oblique").fontSize(7.4).text("Unregistered / B2C", LEFT + 10, py + 1, { width: halfW - 20 });
  }

  label(doc, "Reference", LEFT + halfW + 20, y + 8, halfW - 20);
  let ry = y + 20;
  refRows.forEach(([k, v]) => {
    kv(doc, k, v, LEFT + halfW + 20, ry, halfW - 30, 56);
    ry += 12;
  });
  flow.move(boxH + 14);

  /* ---------------- items ---------------- */
  const cols = columns(showHsn);
  const pos = xs(cols);
  y = flow.need(60);
  y = tableHead(doc, cols, y);
  flow.y = y;

  inv.lines.forEach((l, i) => {
    const itemCol = cols[1];
    const sub = [l.description, l.discountPct ? `${l.discountPct}% off` : ""].filter(Boolean).join("  ·  ");
    const descH = sub ? doc.font("Helvetica").fontSize(7).heightOfString(sub, { width: itemCol.w - 6 }) : 0;
    const nameH = doc.font("Helvetica-Bold").fontSize(8).heightOfString(l.name, { width: itemCol.w - 6 });
    const h = Math.max(19, nameH + descH + 9);

    let ty = flow.need(h, (ny) => tableHead(doc, cols, ny));
    if (i % 2 === 1) doc.save().rect(LEFT, ty, CONTENT_W, h).fill("#fafbfa").restore();

    const cells: Record<string, string> = {
      n: String(i + 1),
      hsn: l.hsnCode || "-",
      qty: `${qtyFmt(l.qty)}${l.unit && l.unit !== "pcs" ? " " + l.unit : ""}`,
      rate: rs(l.rate),
      disc: l.discountAmount ? rs(l.discountAmount) : "-",
      taxable: rs(l.taxableValue),
      gstp: `${l.taxRate}%`,
      gst: rs(l.taxAmount),
      amount: rs(l.lineTotal),
    };

    cols.forEach((c, ci) => {
      if (c.key === "item") {
        doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text(l.name, pos[ci] + 3, ty + 4.5, { width: c.w - 6 });
        if (sub) doc.fillColor(MUTED).font("Helvetica").fontSize(7).text(sub, pos[ci] + 3, doc.y, { width: c.w - 6 });
        return;
      }
      doc
        .fillColor(c.key === "amount" ? INK : "#3b4a42")
        .font(c.key === "amount" ? "Helvetica-Bold" : "Helvetica")
        .fontSize(7.6)
        .text(cells[c.key] ?? "", pos[ci] + 3, ty + 5.5, { width: c.w - 6, align: c.align || "left" });
    });
    hr(doc, ty + h, LINE, 0.4);
    flow.move(h);
  });

  if (!inv.lines.length) {
    const ty = flow.need(24);
    doc.fillColor(MUTED).font("Helvetica-Oblique").fontSize(8).text("No items on this bill yet.", LEFT + 6, ty + 7, { width: CONTENT_W - 12 });
    flow.move(24);
  }

  /* ---------------- totals ---------------- */
  const tw = 228;
  const tx = RIGHT - tw;
  const rows: [string, string, boolean?][] = [["Sub total", rs(inv.subTotal)]];
  if (inv.discountTotal) rows.push(["Discount", "- " + rs(inv.discountTotal)]);
  if (inv.serviceChargeAmount) rows.push([`Service charge (${inv.serviceChargeRate}%)`, rs(inv.serviceChargeAmount)]);
  rows.push(["Taxable value", rs(inv.taxableTotal)]);
  if (inter) {
    if (inv.igstTotal) rows.push(["IGST", rs(inv.igstTotal)]);
  } else {
    if (inv.cgstTotal) rows.push(["CGST", rs(inv.cgstTotal)]);
    if (inv.sgstTotal) rows.push(["SGST", rs(inv.sgstTotal)]);
  }
  if (inv.roundOff) rows.push(["Round off", (inv.roundOff > 0 ? "+ " : "- ") + rs(Math.abs(inv.roundOff))]);
  rows.push([inv.type === "credit_note" ? "Credit total" : "Grand total", rs(inv.grandTotal), true]);
  if (inv.paidAmount) rows.push(["Amount received", rs(inv.paidAmount)]);
  if (inv.balanceDue > 0.5) rows.push(["Balance due", rs(inv.balanceDue), true]);

  const totalsH = rows.length * 14 + 12;
  y = flow.need(totalsH + 10);
  panel(doc, tx, y, tw, totalsH, WASH);
  let ty = y + 7;
  rows.forEach(([k, v, strong]) => {
    if (strong) hr(doc, ty - 2.5, "#c3cec7", 0.7, tx + 8, RIGHT - 8);
    doc
      .fillColor(strong ? GREEN : MUTED)
      .font(strong ? "Helvetica-Bold" : "Helvetica")
      .fontSize(strong ? 9 : 8)
      .text(k, tx + 10, ty, { width: 118 });
    doc
      .fillColor(strong ? GREEN : INK)
      .font("Helvetica-Bold")
      .fontSize(strong ? 9.5 : 8)
      .text(v, tx + 128, ty, { width: tw - 138, align: "right" });
    ty += 14;
  });

  // Amount in words sits beside the totals block.
  label(doc, "Amount in words", LEFT, y + 6, tx - LEFT - 14);
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.4).text(inv.amountInWords || "-", LEFT, y + 17, { width: tx - LEFT - 14 });
  flow.move(totalsH + 12);

  /* ---------------- rate-wise tax summary ---------------- */
  const breakup = computeBill({
    lines: inv.lines.map((l) => ({
      name: l.name, qty: l.qty, rate: l.rate, taxRate: l.taxRate, taxMode: l.taxMode, discountPct: l.discountPct, hsnCode: l.hsnCode, unit: l.unit,
    })),
    supplyType: inv.supplyType,
    serviceChargeRate: inv.serviceChargeRate,
    serviceChargeTaxRate: inv.serviceChargeTaxRate,
    extraDiscount: inv.extraDiscount,
    roundOff: !!inv.roundOff || billing.roundOff !== false,
  }).taxBreakup;

  if (breakup.length) {
    const bw = [82, 92, 84, 84, 84];
    const heads = inter ? ["GST rate", "Taxable value", "IGST", "Total tax"] : ["GST rate", "Taxable value", "CGST", "SGST", "Total tax"];
    const widths = inter ? [82, 110, 100, 100] : bw;
    const h = 15 + breakup.length * 13 + 14;
    y = flow.need(h + 8);
    label(doc, "Tax summary", LEFT, y, 200);
    y += 11;
    let hx = LEFT;
    panel(doc, LEFT, y, widths.reduce((a, b) => a + b, 0), 14, WASH);
    heads.forEach((t, i) => {
      doc.fillColor(GREEN).font("Helvetica-Bold").fontSize(7).text(t.toUpperCase(), hx + 4, y + 4, { width: widths[i] - 8, align: i ? "right" : "left" });
      hx += widths[i];
    });
    let by = y + 14;
    breakup.forEach((b) => {
      const vals = inter
        ? [`${b.rate}%`, rs(b.taxable), rs(b.igst), rs(b.igst)]
        : [`${b.rate}%`, rs(b.taxable), rs(b.cgst), rs(b.sgst), rs(b.cgst + b.sgst)];
      let vx = LEFT;
      vals.forEach((v, i) => {
        doc.fillColor(INK).font(i ? "Helvetica" : "Helvetica-Bold").fontSize(7.6).text(v, vx + 4, by + 3.5, { width: widths[i] - 8, align: i ? "right" : "left" });
        vx += widths[i];
      });
      hr(doc, by + 13, LINE, 0.4, LEFT, LEFT + widths.reduce((a, b2) => a + b2, 0));
      by += 13;
    });
    flow.y = by + 10;
  }

  /* ---------------- payments ---------------- */
  if (inv.payments?.length) {
    y = flow.need(20 + inv.payments.length * 12 + 10);
    label(doc, "Payments received", LEFT, y, 240);
    y += 12;
    inv.payments.forEach((p) => {
      doc
        .fillColor(MUTED)
        .font("Helvetica")
        .fontSize(7.6)
        .text(`${stamp(p.at)}  ·  ${String(p.method).replace(/_/g, " ").toUpperCase()}${p.reference ? "  ·  " + p.reference : ""}${p.note ? "  ·  " + p.note : ""}`, LEFT, y, { width: 360 });
      doc.fillColor(p.amount < 0 ? "#b4342c" : INK).font("Helvetica-Bold").fontSize(7.8).text(rs(p.amount), RIGHT - 110, y, { width: 110, align: "right" });
      y += 12;
    });
    flow.y = y + 8;
  }

  /* ---------------- bank / UPI ---------------- */
  const bankBits: [string, string][] = [];
  if (seller.bankAccountName) bankBits.push(["Account name", seller.bankAccountName]);
  if (seller.bankName) bankBits.push(["Bank", [seller.bankName, seller.bankBranch].filter(Boolean).join(", ")]);
  if (seller.bankAccountNumber) bankBits.push(["Account no.", seller.bankAccountNumber]);
  if (seller.bankIfsc) bankBits.push(["IFSC", seller.bankIfsc]);
  if (seller.upiId) bankBits.push(["UPI", seller.upiId]);

  const notes = [inv.notes, billing.invoiceNotes].filter(Boolean).join("\n");
  const terms = (inv.terms && inv.terms.length ? inv.terms : billing.invoiceTerms || []).filter(Boolean);

  if (bankBits.length || notes) {
    const bankH = Math.max(bankBits.length * 12 + 22, notes ? 50 : 0);
    y = flow.need(bankH + 10);
    if (bankBits.length) {
      panel(doc, LEFT, y, 250, bankH, WASH);
      label(doc, "Payment details", LEFT + 10, y + 7, 200);
      let bky = y + 19;
      bankBits.forEach(([k, v]) => {
        kv(doc, k, v, LEFT + 10, bky, 230, 66);
        bky += 12;
      });
    }
    if (notes) {
      const nx = bankBits.length ? LEFT + 262 : LEFT;
      const nw = bankBits.length ? CONTENT_W - 262 : CONTENT_W;
      label(doc, "Notes", nx, y + 7, nw);
      doc.fillColor(MUTED).font("Helvetica").fontSize(7.6).text(notes, nx, y + 19, { width: nw });
    }
    flow.move(bankH + 10);
  }

  /* ---------------- terms, declaration, signature ---------------- */
  const sign = await fetchImage(seller.signatureUrl);
  const termsText = terms.map((t, i) => `${i + 1}. ${t}`).join("\n");
  const termsH = termsText ? doc.font("Helvetica").fontSize(7).heightOfString(termsText, { width: CONTENT_W - 180 }) : 0;
  const declH = seller.declaration ? doc.font("Helvetica-Oblique").fontSize(6.8).heightOfString(seller.declaration, { width: CONTENT_W - 180 }) : 0;
  const blockH = Math.max(66, termsH + declH + 30);
  y = flow.need(blockH);

  if (termsText) {
    label(doc, "Terms & conditions", LEFT, y, CONTENT_W - 180);
    doc.fillColor(MUTED).font("Helvetica").fontSize(7).text(termsText, LEFT, y + 11, { width: CONTENT_W - 180 });
  }
  if (seller.declaration) {
    doc.fillColor("#8c988f").font("Helvetica-Oblique").fontSize(6.8).text(seller.declaration, LEFT, y + 13 + termsH, { width: CONTENT_W - 180 });
  }

  // Signature block, bottom-right.
  const sx = RIGHT - 160;
  let sy = y + 6;
  doc.fillColor(MUTED).font("Helvetica").fontSize(7.4).text(`For ${seller.legalName || seller.tradeName || ""}`, sx, sy, { width: 160, align: "right" });
  sy += 12;
  if (sign) {
    try {
      doc.image(sign, sx + 60, sy, { fit: [100, 36] });
    } catch {
      /* ignore */
    }
  }
  sy += 40;
  hr(doc, sy, "#aab5ae", 0.7, sx + 20, RIGHT);
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(7.6).text(seller.signatoryName || "Authorised signatory", sx, sy + 4, { width: 160, align: "right" });

  paginate(
    doc,
    `${seller.tradeName || seller.legalName}${seller.gstin ? ` · GSTIN ${seller.gstin}` : ""} · ${inv.invoiceNo || "Draft"} · Computer generated ${title.toLowerCase()}.`
  );
  return doc;
}

export const invoiceFileName = (inv: IInvoice) =>
  `${(TITLES[inv.type] || "invoice").toLowerCase().replace(/\s+/g, "-")}-${(inv.invoiceNo || String(inv._id)).replace(/[^\w.-]+/g, "-")}.pdf`;

void PAGE;
