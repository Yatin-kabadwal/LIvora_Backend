import { IVoucher } from "../models/Billing";
import { getSettings } from "./settings";
import { sellerFromSettings } from "./billing";
import { amountInWords } from "../utils/words";
import {
  CONTENT_W, Doc, Flow, GOLD, GREEN, INK, LEFT, LINE, MUTED, RIGHT, WASH,
  day, hr, kv, label, letterhead, newDoc, paginate, panel, rs, watermark,
} from "./pdfCommon";

const nights = (n: number) => `${n} night${n === 1 ? "" : "s"}`;

export async function buildVoucherPdf(v: IVoucher): Promise<Doc> {
  const settings = await getSettings();
  const seller = v.seller?.legalName || v.seller?.tradeName ? v.seller : sellerFromSettings(settings);
  const doc = newDoc(`Booking voucher ${v.voucherNo}`, `Confirmation voucher for ${v.guest?.name || ""}`);

  const rightRows: [string, string][] = [
    ["Voucher no.", v.voucherNo],
    ["Booking ref", v.bookingRef],
    ["Issued", day(v.date)],
    ["Status", v.status === "cancelled" ? "Cancelled" : "Confirmed"],
  ];

  const startY = await letterhead(doc, seller, "Booking Confirmation Voucher", rightRows);
  const flow = new Flow(doc, startY);
  if (v.status === "cancelled") watermark(doc, "Cancelled");

  /* ---------------- confirmation banner ---------------- */
  let y = flow.need(40);
  panel(doc, LEFT, y, CONTENT_W, 32, "#eef5f0", "#cfe0d5");
  doc.fillColor(GREEN).font("Helvetica-Bold").fontSize(10).text(`Confirmed — ${v.stay.roomName || v.stay.roomType} for ${nights(v.stay.nights)}`, LEFT + 12, y + 7, { width: CONTENT_W - 24 });
  doc
    .fillColor(MUTED)
    .font("Helvetica")
    .fontSize(7.8)
    .text(
      `${day(v.stay.checkIn)} (from ${v.stay.checkInTime})   to   ${day(v.stay.checkOut)} (by ${v.stay.checkOutTime})   ·   ${v.stay.adults} adult${v.stay.adults === 1 ? "" : "s"}${v.stay.children ? `, ${v.stay.children} child${v.stay.children === 1 ? "" : "ren"}` : ""}`,
      LEFT + 12,
      y + 20,
      { width: CONTENT_W - 24 }
    );
  flow.move(42);

  /* ---------------- guest + stay ---------------- */
  const halfW = (CONTENT_W - 10) / 2;
  const stayRows: [string, string][] = [
    ["Room", `${v.stay.roomName || v.stay.roomType}${v.stay.roomNumber ? ` · No. ${v.stay.roomNumber}` : ""}`],
    ["Check-in", `${day(v.stay.checkIn)}, from ${v.stay.checkInTime}`],
    ["Check-out", `${day(v.stay.checkOut)}, by ${v.stay.checkOutTime}`],
    ["Nights", nights(v.stay.nights)],
    ["Guests", `${v.stay.adults} adult${v.stay.adults === 1 ? "" : "s"}${v.stay.children ? `, ${v.stay.children} child${v.stay.children === 1 ? "" : "ren"}` : ""}`],
    ["Plan", v.stay.mealPlanLabel || v.stay.mealPlan.toUpperCase()],
  ];

  const guestLines: string[] = [];
  if (v.guest?.company) guestLines.push(v.guest.company);
  if (v.guest?.address) guestLines.push(v.guest.address);
  const gc = [v.guest?.phone, v.guest?.email].filter(Boolean).join("  ·  ");
  if (gc) guestLines.push(gc);
  if (v.guest?.gstin) guestLines.push(`GSTIN: ${v.guest.gstin}`);

  const boxH = Math.max(stayRows.length * 13 + 30, guestLines.length * 10 + 42);
  y = flow.need(boxH + 14);
  panel(doc, LEFT, y, halfW, boxH);
  panel(doc, LEFT + halfW + 10, y, halfW, boxH, WASH);

  label(doc, "Guest", LEFT + 10, y + 8, halfW - 20);
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(10.5).text(v.guest?.name || "-", LEFT + 10, y + 19, { width: halfW - 20 });
  let gy = doc.y + 1;
  doc.fillColor(MUTED).font("Helvetica").fontSize(7.8);
  guestLines.forEach((l) => {
    doc.text(l, LEFT + 10, gy, { width: halfW - 20 });
    gy = doc.y;
  });
  if (v.agent?.name || v.agent?.company) {
    doc.fillColor(GOLD).font("Helvetica-Bold").fontSize(7).text("BOOKED BY", LEFT + 10, gy + 4, { width: halfW - 20, characterSpacing: 1 });
    doc
      .fillColor(MUTED)
      .font("Helvetica")
      .fontSize(7.6)
      .text([v.agent.name, v.agent.company, v.agent.phone].filter(Boolean).join(" · "), LEFT + 10, doc.y, { width: halfW - 20 });
  }

  label(doc, "Stay details", LEFT + halfW + 20, y + 8, halfW - 20);
  let sy = y + 20;
  stayRows.forEach(([k, val]) => {
    kv(doc, k, val, LEFT + halfW + 20, sy, halfW - 30, 58);
    sy += 13;
  });
  flow.move(boxH + 14);

  /* ---------------- tariff ---------------- */
  const t = v.tariff;
  const rows: [string, string, boolean?][] = [[`Room tariff (${nights(v.stay.nights)} × ${rs(t.pricePerNight)})`, rs(t.roomAmount)]];
  if (t.mealAmount) rows.push([`Meal plan (${v.stay.mealPlan.toUpperCase()})`, rs(t.mealAmount)]);
  if (t.extrasTotal) rows.push(["Extras already added", rs(t.extrasTotal)]);
  if (v.pickup?.required && v.pickup.charge) rows.push(["Pick-up / transfer", rs(v.pickup.charge)]);
  if (t.discountAmount) rows.push(["Discount", "- " + rs(t.discountAmount)]);
  rows.push(["Total payable (incl. GST)", rs(t.totalAmount), true]);
  if (t.paidAmount) rows.push(["Advance received", rs(t.paidAmount)]);
  rows.push(["Balance at check-in", rs(t.balanceDue), true]);

  const tariffH = rows.length * 14 + 14;
  y = flow.need(tariffH + 12);
  label(doc, "Tariff", LEFT, y, 200);
  panel(doc, LEFT, y + 11, CONTENT_W, tariffH, WASH);
  let ty = y + 18;
  rows.forEach(([k, val, strong]) => {
    if (strong) hr(doc, ty - 2.5, "#c3cec7", 0.7, LEFT + 10, RIGHT - 10);
    doc.fillColor(strong ? GREEN : MUTED).font(strong ? "Helvetica-Bold" : "Helvetica").fontSize(strong ? 9 : 8).text(k, LEFT + 12, ty, { width: CONTENT_W - 150 });
    doc.fillColor(strong ? GREEN : INK).font("Helvetica-Bold").fontSize(strong ? 9.5 : 8).text(val, RIGHT - 130, ty, { width: 118, align: "right" });
    ty += 14;
  });
  flow.move(tariffH + 14);

  doc.fillColor(MUTED).font("Helvetica-Oblique").fontSize(7.2).text(
    `${amountInWords(t.totalAmount)}${t.gstRate ? `  ·  Tariff is inclusive of GST at ${Math.round(t.gstRate * 100)}%.` : ""}`,
    LEFT,
    flow.y,
    { width: CONTENT_W }
  );
  flow.move(16);

  /* ---------------- pick-up ---------------- */
  if (v.pickup?.required) {
    const bits = [v.pickup.point && `Pick-up: ${v.pickup.point}`, v.pickup.time && `Time: ${v.pickup.time}`, v.pickup.vehicle && `Vehicle: ${v.pickup.vehicle}`]
      .filter(Boolean)
      .join("   ·   ");
    y = flow.need(34);
    panel(doc, LEFT, y, CONTENT_W, 28, "#fbf6ea", "#e8dcc0");
    label(doc, "Transfer arranged", LEFT + 10, y + 6, 200);
    doc.fillColor(INK).font("Helvetica").fontSize(8).text(bits || "Arranged — our team will confirm the timing.", LEFT + 10, y + 16, { width: CONTENT_W - 20 });
    flow.move(36);
  }

  /* ---------------- inclusions / exclusions ---------------- */
  const incl = (v.inclusions || []).filter(Boolean);
  const excl = (v.exclusions || []).filter(Boolean);
  if (incl.length || excl.length) {
    const inTxt = incl.map((i) => `•  ${i}`).join("\n");
    const exTxt = excl.map((i) => `•  ${i}`).join("\n");
    const inH = inTxt ? doc.font("Helvetica").fontSize(7.6).heightOfString(inTxt, { width: halfW - 20 }) : 0;
    const exH = exTxt ? doc.font("Helvetica").fontSize(7.6).heightOfString(exTxt, { width: halfW - 20 }) : 0;
    const h = Math.max(inH, exH) + 26;
    y = flow.need(h + 12);
    panel(doc, LEFT, y, halfW, h);
    panel(doc, LEFT + halfW + 10, y, halfW, h);
    label(doc, "Included", LEFT + 10, y + 7, halfW - 20, GREEN);
    if (inTxt) doc.fillColor(INK).font("Helvetica").fontSize(7.6).text(inTxt, LEFT + 10, y + 18, { width: halfW - 20 });
    label(doc, "Not included", LEFT + halfW + 20, y + 7, halfW - 20, "#a8552f");
    if (exTxt) doc.fillColor(INK).font("Helvetica").fontSize(7.6).text(exTxt, LEFT + halfW + 20, y + 18, { width: halfW - 20 });
    flow.move(h + 12);
  }

  /* ---------------- payment terms + notes ---------------- */
  const blocks: [string, string][] = [];
  if (v.paymentTerms) blocks.push(["Payment terms", v.paymentTerms]);
  if (v.notes) blocks.push(["Notes for the guest", v.notes]);
  blocks.forEach(([k, val]) => {
    const h = doc.font("Helvetica").fontSize(7.8).heightOfString(val, { width: CONTENT_W }) + 16;
    const by = flow.need(h + 6);
    label(doc, k, LEFT, by, CONTENT_W);
    doc.fillColor(MUTED).font("Helvetica").fontSize(7.8).text(val, LEFT, by + 11, { width: CONTENT_W });
    flow.move(h + 6);
  });

  /* ---------------- terms + how to reach us ---------------- */
  const terms = (v.terms && v.terms.length ? v.terms : settings.billing?.voucherTerms || []).filter(Boolean);
  if (terms.length) {
    const txt = terms.map((x, i) => `${i + 1}. ${x}`).join("\n");
    const h = doc.font("Helvetica").fontSize(7).heightOfString(txt, { width: CONTENT_W }) + 16;
    const by = flow.need(h + 6);
    label(doc, "Terms & conditions", LEFT, by, CONTENT_W);
    doc.fillColor(MUTED).font("Helvetica").fontSize(7).text(txt, LEFT, by + 11, { width: CONTENT_W });
    flow.move(h + 8);
  }

  const reach = [
    settings.phone && `Front desk: ${settings.phone}`,
    settings.phoneSecondary && `Reservations: ${settings.phoneSecondary}`,
    settings.email && settings.email,
    settings.mapsUrl && `Directions: ${settings.mapsUrl}`,
  ]
    .filter(Boolean)
    .join("\n");
  if (reach) {
    const h = doc.font("Helvetica").fontSize(7.6).heightOfString(reach, { width: CONTENT_W - 24 }) + 22;
    y = flow.need(h + 6);
    panel(doc, LEFT, y, CONTENT_W, h, WASH);
    label(doc, "Reaching us", LEFT + 12, y + 7, 200);
    doc.fillColor(INK).font("Helvetica").fontSize(7.6).text(reach, LEFT + 12, y + 18, { width: CONTENT_W - 24 });
    flow.move(h + 8);
  }

  hr(doc, flow.y, LINE, 0.6);
  doc
    .fillColor(MUTED)
    .font("Helvetica-Oblique")
    .fontSize(7)
    .text("Please present this voucher at check-in. It is not a tax invoice; a GST invoice is issued at check-out.", LEFT, flow.y + 5, { width: CONTENT_W });

  paginate(doc, `${seller.tradeName || seller.legalName} · Voucher ${v.voucherNo} · Booking ${v.bookingRef} · Computer generated.`);
  return doc;
}

export const voucherFileName = (v: IVoucher) => `voucher-${(v.voucherNo || v.bookingRef).replace(/[^\w.-]+/g, "-")}.pdf`;
