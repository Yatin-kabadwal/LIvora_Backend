import { Router } from "express";
import { z } from "zod";
import mongoose from "mongoose";
import { BillItem, Invoice, Voucher, ITEM_UNITS, BILL_PAY_METHODS, IInvoice } from "../models/Billing";
import { MenuItem, ISettings } from "../models/Misc";
import Booking from "../models/Booking";
import { authenticate, isStaff, isManager, AuthRequest } from "../middleware/auth";
import { ApiError, asyncHandler, escapeRegex, objectId, paginate, validate } from "../utils/http";
import { getSettings } from "../services/settings";
import {
  applyBill, computeBill, financialYear, inferSupplyType, isGstin, nextDocNumber,
  peekDocNumber, prefixFor, recalcPayments, round2, sellerFromSettings,
} from "../services/billing";
import { buildInvoicePdf, invoiceFileName } from "../services/invoicePdf";
import { buildVoucherPdf, voucherFileName } from "../services/voucherPdf";
import { docToBuffer } from "../services/pdfCommon";
import { emailInvoice, emailVoucher } from "../services/email";
import { audit } from "../services/audit";
import { emit } from "../socket";
import { parseDay } from "../utils/dates";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const gstinField = z
  .string()
  .trim()
  .toUpperCase()
  .max(15)
  .optional()
  .refine((v) => !v || isGstin(v), "That GSTIN doesn't look right (15 characters, e.g. 05ABCDE1234F1Z5)");

/* ======================================================================== *
 * ITEMS MASTER  ·  /api/bill-items
 * Add an item once, then click it on any bill and the rate, unit, HSN and
 * GST rate come along with it.
 * ======================================================================== */
export const billItemRouter = Router();
billItemRouter.use(authenticate, isStaff);

billItemRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const { search, category, all } = req.query as Record<string, string>;
    const q: any = {};
    if (all !== "1") q.isActive = true;
    if (category) q.category = category;
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      q.$or = [{ name: rx }, { code: rx }, { category: rx }, { hsnCode: rx }];
    }
    const [items, categories] = await Promise.all([
      BillItem.find(q).sort({ isFavourite: -1, category: 1, sortOrder: 1, name: 1 }).limit(1000),
      BillItem.distinct("category", all === "1" ? {} : { isActive: true }),
    ]);
    res.json({ items, categories: (categories as string[]).filter(Boolean).sort() });
  })
);

const itemBody = z.object({
  name: z.string().trim().min(1, "Enter a name").max(140),
  code: z.string().trim().toUpperCase().max(30).optional().or(z.literal("")),
  category: z.string().trim().min(1).max(60).default("General"),
  description: z.string().trim().max(400).optional().or(z.literal("")),
  rate: z.coerce.number().min(0, "Rate cannot be negative"),
  unit: z.enum(ITEM_UNITS).default("pcs"),
  hsnCode: z.string().trim().max(12).optional().or(z.literal("")),
  taxRate: z.coerce.number().min(0).max(40).default(5),
  taxMode: z.enum(["inclusive", "exclusive"]).default("inclusive"),
  isActive: z.boolean().default(true),
  isFavourite: z.boolean().default(false),
  sortOrder: z.coerce.number().default(0),
});

const cleanItem = (b: any) => ({ ...b, code: b.code || undefined, hsnCode: b.hsnCode || undefined, description: b.description || undefined });

billItemRouter.post(
  "/",
  validate(itemBody),
  asyncHandler(async (req: AuthRequest, res) => {
    const body = cleanItem(req.body);
    if (body.code && (await BillItem.exists({ code: body.code }))) throw new ApiError(409, `Item code ${body.code} is already in use`);
    const item = await BillItem.create({ ...body, createdBy: req.user!.id });
    audit(req, "billitem.create", "billitem", item.id, { name: item.name, rate: item.rate });
    res.status(201).json(item);
  })
);

billItemRouter.put(
  "/:id",
  validate(itemBody.partial()),
  asyncHandler(async (req: AuthRequest, res) => {
    const body = cleanItem(req.body);
    if (body.code && (await BillItem.exists({ code: body.code, _id: { $ne: req.params.id } }))) {
      throw new ApiError(409, `Item code ${body.code} is already in use`);
    }
    const item = await BillItem.findByIdAndUpdate(req.params.id, body, { new: true });
    if (!item) throw new ApiError(404, "Item not found");
    audit(req, "billitem.update", "billitem", item.id, body);
    res.json(item);
  })
);

billItemRouter.delete(
  "/:id",
  isManager,
  asyncHandler(async (req: AuthRequest, res) => {
    const item = await BillItem.findByIdAndDelete(req.params.id);
    if (!item) throw new ApiError(404, "Item not found");
    audit(req, "billitem.delete", "billitem", req.params.id, { name: item.name });
    res.json({ message: "Item removed" });
  })
);

/** Pull the restaurant menu into the items master in one go. */
billItemRouter.post(
  "/import-menu",
  isManager,
  validate(z.object({ taxRate: z.coerce.number().min(0).max(40).default(5), hsnCode: z.string().trim().max(12).default("996331") })),
  asyncHandler(async (req: AuthRequest, res) => {
    const menu = await MenuItem.find({});
    const existing = new Set((await BillItem.find({ menuItemId: { $ne: null } }).select("menuItemId")).map((b) => String(b.menuItemId)));
    const fresh = menu.filter((m) => !existing.has(String(m._id)));
    if (!fresh.length) return res.json({ imported: 0, message: "Every menu item is already in the rate list" });
    await BillItem.insertMany(
      fresh.map((m) => ({
        name: m.name, description: m.description, category: m.category || "Restaurant", rate: m.price, unit: "plate",
        hsnCode: req.body.hsnCode || undefined, taxRate: req.body.taxRate, taxMode: "inclusive",
        isActive: m.isAvailable !== false, menuItemId: m._id, createdBy: req.user!.id,
      }))
    );
    audit(req, "billitem.import-menu", "billitem", undefined, { count: fresh.length });
    res.status(201).json({ imported: fresh.length, message: `${fresh.length} menu item${fresh.length === 1 ? "" : "s"} added to the rate list` });
  })
);

/** Paste-in / CSV style bulk add. */
billItemRouter.post(
  "/bulk",
  isManager,
  validate(z.object({ items: z.array(itemBody).min(1).max(500) })),
  asyncHandler(async (req: AuthRequest, res) => {
    const docs = req.body.items.map((i: any) => ({ ...cleanItem(i), createdBy: req.user!.id }));
    const created = await BillItem.insertMany(docs, { ordered: false }).catch((e: any) => {
      if (e?.insertedDocs) return e.insertedDocs;
      throw e;
    });
    audit(req, "billitem.bulk", "billitem", undefined, { count: created.length });
    res.status(201).json({ imported: created.length });
  })
);

/* ======================================================================== *
 * INVOICES  ·  /api/invoices
 * ======================================================================== */
export const invoiceRouter = Router();

const partyBody = z.object({
  name: z.string().trim().min(1, "Who is this bill for?").max(140),
  company: z.string().trim().max(160).optional().or(z.literal("")),
  gstin: gstinField,
  phone: z.string().trim().max(20).optional().or(z.literal("")),
  email: z.string().trim().toLowerCase().max(140).optional().or(z.literal("")),
  address: z.string().trim().max(400).optional().or(z.literal("")),
  stateName: z.string().trim().max(60).optional().or(z.literal("")),
  stateCode: z.string().trim().max(2).optional().or(z.literal("")),
});

const lineBody = z.object({
  itemId: objectId.optional(),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(300).optional().or(z.literal("")),
  hsnCode: z.string().trim().max(12).optional().or(z.literal("")),
  unit: z.string().trim().max(16).optional().or(z.literal("")),
  qty: z.coerce.number().min(0.001, "Quantity must be more than zero").max(10000),
  rate: z.coerce.number().min(0),
  taxRate: z.coerce.number().min(0).max(40).default(0),
  taxMode: z.enum(["inclusive", "exclusive"]).default("inclusive"),
  discountPct: z.coerce.number().min(0).max(100).default(0),
});

const invoiceBody = z.object({
  type: z.enum(["tax_invoice", "proforma", "credit_note"]).default("tax_invoice"),
  date: day.optional(),
  dueDate: day.optional().or(z.literal("")),
  party: partyBody,
  supplyType: z.enum(["intra", "inter"]).optional(),
  placeOfSupply: z.string().trim().max(60).optional().or(z.literal("")),
  placeOfSupplyCode: z.string().trim().max(2).optional().or(z.literal("")),
  reverseCharge: z.boolean().default(false),
  bookingId: objectId.optional().or(z.literal("")),
  bookingRef: z.string().trim().toUpperCase().max(30).optional().or(z.literal("")),
  roomNumber: z.string().trim().max(10).optional().or(z.literal("")),
  lines: z.array(lineBody).max(200).default([]),
  serviceChargeRate: z.coerce.number().min(0).max(25).optional(),
  serviceChargeTaxRate: z.coerce.number().min(0).max(40).optional(),
  extraDiscount: z.coerce.number().min(0).default(0),
  notes: z.string().trim().max(600).optional().or(z.literal("")),
  terms: z.array(z.string().max(300)).max(20).optional(),
  againstInvoiceNo: z.string().trim().max(40).optional().or(z.literal("")),
  roundOff: z.boolean().optional(),
});

const blank = (v?: string | null): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

async function hydrate(inv: IInvoice, body: z.infer<typeof invoiceBody>, settings: ISettings) {
  const billing = (settings.billing || {}) as ISettings["billing"];
  const seller = sellerFromSettings(settings);

  inv.type = body.type;
  if (body.date) inv.date = parseDay(body.date);
  inv.dueDate = body.dueDate ? parseDay(body.dueDate) : undefined;
  inv.party = {
    name: body.party.name,
    company: blank(body.party.company) as string | undefined,
    gstin: blank(body.party.gstin) as string | undefined,
    phone: blank(body.party.phone) as string | undefined,
    email: blank(body.party.email) as string | undefined,
    address: blank(body.party.address) as string | undefined,
    stateName: blank(body.party.stateName) as string | undefined,
    stateCode: blank(body.party.stateCode) as string | undefined,
  };
  inv.supplyType = body.supplyType || inferSupplyType(inv.party.stateCode, seller.stateCode);
  inv.placeOfSupply = blank(body.placeOfSupply) || (inv.supplyType === "inter" ? inv.party.stateName || "" : seller.stateName || "");
  inv.placeOfSupplyCode = blank(body.placeOfSupplyCode) || (inv.supplyType === "inter" ? inv.party.stateCode || "" : seller.stateCode || "");
  inv.reverseCharge = !!body.reverseCharge;
  inv.bookingId = (blank(body.bookingId) as string | undefined) as any;
  inv.bookingRef = blank(body.bookingRef) as string | undefined;
  inv.roomNumber = blank(body.roomNumber) as string | undefined;
  inv.serviceChargeRate = body.serviceChargeRate ?? inv.serviceChargeRate ?? billing.serviceChargeRate ?? 0;
  inv.serviceChargeTaxRate = body.serviceChargeTaxRate ?? inv.serviceChargeTaxRate ?? billing.serviceChargeTaxRate ?? 0;
  inv.extraDiscount = round2(body.extraDiscount || 0);
  inv.notes = blank(body.notes) as string | undefined;
  inv.terms = body.terms ?? (inv.terms?.length ? inv.terms : billing.invoiceTerms || []);
  inv.againstInvoiceNo = blank(body.againstInvoiceNo) as string | undefined;
  if (!inv.seller?.legalName) inv.seller = seller as any;

  applyBill(
    inv,
    computeBill({
      lines: body.lines.map((l) => ({ ...l, description: blank(l.description) as string | undefined, hsnCode: blank(l.hsnCode) as string | undefined, unit: blank(l.unit) as string | undefined })),
      supplyType: inv.supplyType,
      serviceChargeRate: inv.serviceChargeRate,
      serviceChargeTaxRate: inv.serviceChargeTaxRate,
      extraDiscount: inv.extraDiscount,
      roundOff: body.roundOff ?? billing.roundOff !== false,
    })
  );
}

/** Stamp the running series number on and freeze the seller block. */
async function issueInvoice(inv: IInvoice, settings: ISettings) {
  if (inv.invoiceNo) return inv;
  if (!inv.lines.length) throw new ApiError(400, "Add at least one item before issuing this bill");
  const fy = financialYear(inv.date || new Date());
  const { series, seq, number } = await nextDocNumber(prefixFor(inv.type, settings), fy);
  inv.invoiceNo = number;
  inv.series = series;
  inv.seq = seq;
  inv.fy = fy;
  inv.status = "issued";
  inv.issuedAt = new Date();
  inv.seller = sellerFromSettings(settings) as any;
  return inv;
}

invoiceRouter.use(authenticate);

/* -------- list -------- */
invoiceRouter.get(
  "/",
  isStaff,
  asyncHandler(async (req, res) => {
    const { from, to, status, type, paymentStatus, search, bookingId, b2b } = req.query as Record<string, string>;
    const { page, limit, skip } = paginate(req.query, 20, 200);
    const q: any = {};
    if (status) q.status = { $in: status.split(",") };
    if (type) q.type = { $in: type.split(",") };
    if (paymentStatus) q.paymentStatus = paymentStatus;
    if (bookingId) q.bookingId = bookingId;
    if (b2b === "1") q["party.gstin"] = { $nin: [null, ""] };
    if (b2b === "0") q["party.gstin"] = { $in: [null, ""] };
    if (from || to) {
      q.date = {};
      if (from) q.date.$gte = parseDay(from);
      if (to) q.date.$lte = new Date(parseDay(to).getTime() + 86399999);
    }
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      q.$or = [{ invoiceNo: rx }, { "party.name": rx }, { "party.company": rx }, { "party.phone": rx }, { "party.gstin": rx }, { bookingRef: rx }, { roomNumber: rx }];
    }
    const [invoices, total, agg] = await Promise.all([
      Invoice.find(q).sort({ date: -1, createdAt: -1 }).skip(skip).limit(limit),
      Invoice.countDocuments(q),
      Invoice.aggregate([
        { $match: status ? q : { ...q, status: { $ne: "cancelled" } } },
        { $group: { _id: null, grandTotal: { $sum: "$grandTotal" }, paid: { $sum: "$paidAmount" }, due: { $sum: "$balanceDue" }, taxable: { $sum: "$taxableTotal" }, tax: { $sum: "$taxTotal" } } },
      ]),
    ]);
    const t = agg[0] || {};
    res.json({
      invoices, total, page, pages: Math.ceil(total / limit),
      totals: { count: total, grandTotal: round2(t.grandTotal || 0), paid: round2(t.paid || 0), due: round2(t.due || 0), taxable: round2(t.taxable || 0), tax: round2(t.tax || 0) },
    });
  })
);

/* -------- headline numbers for the billing dashboard -------- */
invoiceRouter.get(
  "/stats",
  isStaff,
  asyncHandler(async (_req, res) => {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 3600_000);
    const startOfDay = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 5.5 * 3600_000);
    const startOfMonth = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 5.5 * 3600_000);
    const sum = async (match: any) => {
      const r = await Invoice.aggregate([
        { $match: { status: "issued", type: { $ne: "proforma" }, ...match } },
        { $group: { _id: null, count: { $sum: 1 }, total: { $sum: "$grandTotal" }, tax: { $sum: "$taxTotal" }, due: { $sum: "$balanceDue" } } },
      ]);
      const x = r[0] || {};
      return { count: x.count || 0, total: round2(x.total || 0), tax: round2(x.tax || 0), due: round2(x.due || 0) };
    };
    const [today, month, drafts, unpaid] = await Promise.all([
      sum({ date: { $gte: startOfDay } }),
      sum({ date: { $gte: startOfMonth } }),
      Invoice.countDocuments({ status: "draft" }),
      sum({ balanceDue: { $gt: 0.5 } }),
    ]);
    res.json({ today, month, drafts, outstanding: { count: unpaid.count, amount: unpaid.due } });
  })
);

/* -------- GSTR-1 style summary -------- */
invoiceRouter.get(
  "/gst-summary",
  isManager,
  validate(z.object({ from: day, to: day }), "query"),
  asyncHandler(async (req, res) => {
    const { from, to } = req.query as any;
    const match = { status: "issued", type: { $ne: "proforma" }, date: { $gte: parseDay(from), $lte: new Date(parseDay(to).getTime() + 86399999) } };
    const invoices = await Invoice.find(match).sort({ date: 1 });

    const rateMap = new Map<number, { rate: number; taxable: number; cgst: number; sgst: number; igst: number; invoices: number }>();
    let taxable = 0, cgst = 0, sgst = 0, igst = 0, grand = 0;
    const b2b: any[] = [];
    let b2cTaxable = 0, b2cTax = 0, b2cCount = 0;

    invoices.forEach((inv) => {
      const sign = inv.type === "credit_note" ? -1 : 1;
      taxable += sign * inv.taxableTotal;
      cgst += sign * inv.cgstTotal;
      sgst += sign * inv.sgstTotal;
      igst += sign * inv.igstTotal;
      grand += sign * inv.grandTotal;
      inv.lines.forEach((l) => {
        const cur = rateMap.get(l.taxRate) || { rate: l.taxRate, taxable: 0, cgst: 0, sgst: 0, igst: 0, invoices: 0 };
        cur.taxable = round2(cur.taxable + sign * l.taxableValue);
        cur.cgst = round2(cur.cgst + sign * l.cgst);
        cur.sgst = round2(cur.sgst + sign * l.sgst);
        cur.igst = round2(cur.igst + sign * l.igst);
        rateMap.set(l.taxRate, cur);
      });
      if (inv.party?.gstin) {
        b2b.push({
          invoiceNo: inv.invoiceNo, date: inv.date, type: inv.type, party: inv.party.company || inv.party.name, gstin: inv.party.gstin,
          placeOfSupply: `${inv.placeOfSupplyCode || ""} ${inv.placeOfSupply || ""}`.trim(), supplyType: inv.supplyType,
          taxable: round2(sign * inv.taxableTotal), cgst: round2(sign * inv.cgstTotal), sgst: round2(sign * inv.sgstTotal),
          igst: round2(sign * inv.igstTotal), total: round2(sign * inv.grandTotal),
        });
      } else {
        b2cCount++;
        b2cTaxable = round2(b2cTaxable + sign * inv.taxableTotal);
        b2cTax = round2(b2cTax + sign * inv.taxTotal);
      }
    });

    res.json({
      from, to, count: invoices.length,
      totals: { taxable: round2(taxable), cgst: round2(cgst), sgst: round2(sgst), igst: round2(igst), tax: round2(cgst + sgst + igst), grandTotal: round2(grand) },
      byRate: Array.from(rateMap.values()).sort((a, b) => a.rate - b.rate),
      b2b,
      b2c: { count: b2cCount, taxable: b2cTaxable, tax: b2cTax },
    });
  })
);

invoiceRouter.get(
  "/next-number",
  isStaff,
  asyncHandler(async (req, res) => {
    const s = await getSettings();
    const type = (req.query.type as IInvoice["type"]) || "tax_invoice";
    res.json({ next: await peekDocNumber(prefixFor(type, s), financialYear()) });
  })
);

/* -------- build a draft straight off a booking folio -------- */
invoiceRouter.post(
  "/from-booking/:bookingId",
  isStaff,
  asyncHandler(async (req: AuthRequest, res) => {
    const b = await Booking.findById(req.params.bookingId);
    if (!b) throw new ApiError(404, "Booking not found");
    if (b.isBlock) throw new ApiError(400, "A blocked date range cannot be billed");
    const s = await getSettings();
    const billing = (s.billing || {}) as ISettings["billing"];
    const pct = Math.round(b.gstRate * 100);
    const plan = s.mealPlans?.find((m) => m.code === b.mealPlan);

    const lines = [
      {
        name: `Room tariff — ${b.roomName || b.roomType}`,
        description: `${b.nights} night${b.nights === 1 ? "" : "s"} · Room ${b.roomNumber}`,
        hsnCode: "996311", unit: "night", qty: b.nights, rate: b.pricePerNight,
        taxRate: pct, taxMode: "inclusive" as const, discountPct: 0,
      },
      ...(b.mealAmount
        ? [{
            name: `Meal plan — ${plan?.label || b.mealPlan.toUpperCase()}`,
            description: `${b.adults} adult${b.adults === 1 ? "" : "s"}${b.children ? `, ${b.children} child${b.children === 1 ? "" : "ren"}` : ""} × ${b.nights} night${b.nights === 1 ? "" : "s"}`,
            hsnCode: "996331", unit: "service", qty: 1, rate: b.mealAmount,
            taxRate: pct, taxMode: "inclusive" as const, discountPct: 0,
          }]
        : []),
      ...b.extras.map((e) => ({
        name: e.description, hsnCode: "", unit: "service", qty: 1, rate: e.amount,
        taxRate: billing.defaultTaxRate ?? 5, taxMode: "inclusive" as const, discountPct: 0,
      })),
    ];

    const inv = new Invoice({ party: { name: b.guestName } });
    await hydrate(inv, invoiceBody.parse({
      type: "tax_invoice",
      party: { name: b.guestName, phone: b.guestPhone || "", email: b.guestEmail || "" },
      bookingId: String(b._id), bookingRef: b.bookingRef, roomNumber: b.roomNumber,
      lines, extraDiscount: b.discountAmount || 0,
      notes: b.promoCode ? `Promo code applied: ${b.promoCode}` : "",
      serviceChargeRate: 0, serviceChargeTaxRate: 0,
    }), s);
    inv.guestId = b.guestId as any;
    inv.createdBy = req.user!.id as any;
    // Carry the money already collected on the folio onto the bill.
    inv.payments = b.payments
      .filter((p) => p.amount > 0)
      .map((p) => ({ amount: p.amount, method: (p.method as any) || "cash", reference: p.reference, note: "From booking folio", at: p.at, receivedBy: p.receivedBy })) as any;
    recalcPayments(inv);
    // These charges are already on the folio, so block pushing them back onto it.
    inv.pushedToFolio = true;
    await inv.save();
    audit(req, "invoice.from-booking", "invoice", inv.id, { bookingRef: b.bookingRef });
    res.status(201).json(inv);
  })
);

/* -------- create -------- */
invoiceRouter.post(
  "/",
  isStaff,
  validate(invoiceBody.extend({ issue: z.boolean().default(false) })),
  asyncHandler(async (req: AuthRequest, res) => {
    const s = await getSettings();
    const inv = new Invoice({ party: { name: req.body.party.name } });
    await hydrate(inv, req.body, s);
    inv.createdBy = req.user!.id as any;
    if (req.body.issue) await issueInvoice(inv, s);
    await inv.save();
    audit(req, req.body.issue ? "invoice.issue" : "invoice.create", "invoice", inv.id, { invoiceNo: inv.invoiceNo, total: inv.grandTotal });
    res.status(201).json(inv);
  })
);

/* -------- read -------- */
invoiceRouter.get(
  "/:id",
  isStaff,
  asyncHandler(async (req, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    res.json(inv);
  })
);

/* -------- edit (drafts only) -------- */
invoiceRouter.put(
  "/:id",
  isStaff,
  validate(invoiceBody),
  asyncHandler(async (req: AuthRequest, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    if (inv.status !== "draft") throw new ApiError(400, "An issued bill can't be edited. Cancel it and raise a credit note instead.");
    const s = await getSettings();
    await hydrate(inv, req.body, s);
    await inv.save();
    audit(req, "invoice.update", "invoice", inv.id);
    res.json(inv);
  })
);

invoiceRouter.post(
  "/:id/issue",
  isStaff,
  asyncHandler(async (req: AuthRequest, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    if (inv.status === "cancelled") throw new ApiError(400, "This bill is cancelled");
    if (inv.status === "issued") return res.json(inv);
    const s = await getSettings();
    await issueInvoice(inv, s);
    await inv.save();
    audit(req, "invoice.issue", "invoice", inv.id, { invoiceNo: inv.invoiceNo, total: inv.grandTotal });
    res.json(inv);
  })
);

/* -------- payments -------- */
invoiceRouter.post(
  "/:id/payments",
  isStaff,
  validate(z.object({
    amount: z.coerce.number().refine((n) => n !== 0, "Amount cannot be zero"),
    method: z.enum(BILL_PAY_METHODS as [string, ...string[]]).default("cash"),
    reference: z.string().trim().max(80).optional().or(z.literal("")),
    note: z.string().trim().max(200).optional().or(z.literal("")),
  })),
  asyncHandler(async (req: AuthRequest, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    if (inv.status === "cancelled") throw new ApiError(400, "This bill is cancelled");
    if (inv.status === "draft") throw new ApiError(400, "Issue the bill before recording a payment against it");
    const amount = round2(req.body.amount);
    if (amount < 0 && !["manager", "admin"].includes(req.user!.role)) throw new ApiError(403, "Only a manager can record a refund");
    if (amount < 0 && inv.paidAmount + amount < -0.5) throw new ApiError(400, "That refund is more than has been received");
    if (amount > 0 && amount > inv.balanceDue + 0.5) throw new ApiError(400, `That is more than the balance due (Rs. ${inv.balanceDue})`);
    inv.payments.push({ amount, method: req.body.method, reference: blank(req.body.reference) as string, note: blank(req.body.note) as string, at: new Date(), receivedBy: req.user!.id as any });
    recalcPayments(inv);
    await inv.save();
    audit(req, amount > 0 ? "invoice.payment" : "invoice.refund", "invoice", inv.id, { amount, method: req.body.method });
    res.json(inv);
  })
);

invoiceRouter.delete(
  "/:id/payments/:pid",
  isManager,
  asyncHandler(async (req: AuthRequest, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    inv.payments = inv.payments.filter((p) => String(p._id) !== req.params.pid) as any;
    recalcPayments(inv);
    await inv.save();
    audit(req, "invoice.payment.remove", "invoice", inv.id);
    res.json(inv);
  })
);

/* -------- cancel / delete / duplicate / credit note -------- */
invoiceRouter.post(
  "/:id/cancel",
  isManager,
  validate(z.object({ reason: z.string().trim().max(300).optional().or(z.literal("")) })),
  asyncHandler(async (req: AuthRequest, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    if (inv.status === "cancelled") throw new ApiError(400, "Already cancelled");
    inv.status = "cancelled";
    inv.cancelledAt = new Date();
    inv.cancelReason = (blank(req.body.reason) as string) || "Cancelled by staff";
    await inv.save();
    audit(req, "invoice.cancel", "invoice", inv.id, { invoiceNo: inv.invoiceNo, reason: inv.cancelReason });
    res.json(inv);
  })
);

invoiceRouter.delete(
  "/:id",
  isManager,
  asyncHandler(async (req: AuthRequest, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    if (inv.status !== "draft") throw new ApiError(400, "An issued bill is part of your GST records and can only be cancelled, not deleted");
    await inv.deleteOne();
    audit(req, "invoice.delete", "invoice", req.params.id);
    res.json({ message: "Draft deleted" });
  })
);

invoiceRouter.post(
  "/:id/duplicate",
  isStaff,
  asyncHandler(async (req: AuthRequest, res) => {
    const src = await Invoice.findById(req.params.id);
    if (!src) throw new ApiError(404, "Bill not found");
    const copy = new Invoice({
      ...src.toObject(), _id: undefined, invoiceNo: undefined, series: undefined, seq: undefined, fy: undefined,
      status: "draft", paymentStatus: "unpaid", payments: [], paidAmount: 0, balanceDue: src.grandTotal,
      issuedAt: undefined, cancelledAt: undefined, cancelReason: undefined, date: new Date(),
      createdBy: req.user!.id, createdAt: undefined, updatedAt: undefined,
    });
    await copy.save();
    res.status(201).json(copy);
  })
);

invoiceRouter.post(
  "/:id/credit-note",
  isManager,
  validate(z.object({ reason: z.string().trim().max(300).optional().or(z.literal("")) })),
  asyncHandler(async (req: AuthRequest, res) => {
    const src = await Invoice.findById(req.params.id);
    if (!src) throw new ApiError(404, "Bill not found");
    if (src.status !== "issued" || src.type !== "tax_invoice") throw new ApiError(400, "A credit note can only be raised against an issued tax invoice");
    const s = await getSettings();
    const note = new Invoice({
      ...src.toObject(), _id: undefined, type: "credit_note", status: "draft", invoiceNo: undefined, series: undefined, seq: undefined, fy: undefined,
      payments: [], paidAmount: 0, paymentStatus: "unpaid", balanceDue: src.grandTotal, date: new Date(),
      againstInvoiceNo: src.invoiceNo, notes: (blank(req.body.reason) as string) || `Credit note against ${src.invoiceNo}`,
      issuedAt: undefined, cancelledAt: undefined, cancelReason: undefined, createdBy: req.user!.id, createdAt: undefined, updatedAt: undefined,
    });
    note.seller = sellerFromSettings(s) as any;
    await note.save();
    audit(req, "invoice.credit-note", "invoice", note.id, { against: src.invoiceNo });
    res.status(201).json(note);
  })
);

/** Push the bill total onto the linked booking folio so one check-out settles everything. */
invoiceRouter.post(
  "/:id/push-to-folio",
  isStaff,
  asyncHandler(async (req: AuthRequest, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    if (!inv.bookingId) throw new ApiError(400, "This bill isn't linked to a booking");
    if (inv.pushedToFolio) throw new ApiError(400, "Already added to the booking folio");
    if (inv.status !== "issued") throw new ApiError(400, "Issue the bill first");
    const b = await Booking.findById(inv.bookingId);
    if (!b) throw new ApiError(404, "Linked booking not found");
    if (["cancelled", "no_show", "checked_out"].includes(b.status)) throw new ApiError(400, `Cannot add charges to a ${b.status.replace("_", " ")} booking`);
    b.extras.push({ description: `Bill ${inv.invoiceNo}`, amount: inv.grandTotal, addedAt: new Date(), source: "billing" } as any);
    b.recalc();
    await b.save();
    inv.pushedToFolio = true;
    await inv.save();
    emit.bookingUpdate(b.toObject());
    audit(req, "invoice.push-folio", "invoice", inv.id, { bookingRef: b.bookingRef, amount: inv.grandTotal });
    res.json(inv);
  })
);

/* -------- PDF + email -------- */
invoiceRouter.get(
  "/:id/pdf",
  asyncHandler(async (req: AuthRequest, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    const staff = ["staff", "manager", "admin"].includes(req.user!.role);
    const mine = inv.party?.email && inv.party.email === req.user!.email;
    if (!staff && !mine) throw new ApiError(403, "You don't have access to this bill");
    const doc = await buildInvoicePdf(inv);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${req.query.download === "1" ? "attachment" : "inline"}; filename="${invoiceFileName(inv)}"`);
    doc.pipe(res);
    doc.end();
  })
);

invoiceRouter.post(
  "/:id/email",
  isStaff,
  validate(z.object({ to: z.string().trim().toLowerCase().email("Enter a valid email").optional() })),
  asyncHandler(async (req: AuthRequest, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw new ApiError(404, "Bill not found");
    const to = req.body.to || inv.party?.email;
    if (!to) throw new ApiError(400, "No email address on this bill — add one or type where to send it");
    const pdf = await docToBuffer(await buildInvoicePdf(inv));
    const sent = await emailInvoice(inv, to, pdf, invoiceFileName(inv));
    audit(req, "invoice.email", "invoice", inv.id, { to, sent });
    res.json({ sent, message: sent ? `Bill emailed to ${to}` : "Email is not configured on the server, so nothing was sent" });
  })
);

/* ======================================================================== *
 * VOUCHERS  ·  /api/vouchers
 * ======================================================================== */
export const voucherRouter = Router();
voucherRouter.use(authenticate);

const voucherBody = z.object({
  bookingId: objectId,
  guest: partyBody.partial().optional(),
  inclusions: z.array(z.string().max(160)).max(25).optional(),
  exclusions: z.array(z.string().max(160)).max(25).optional(),
  terms: z.array(z.string().max(300)).max(25).optional(),
  paymentTerms: z.string().trim().max(400).optional().or(z.literal("")),
  notes: z.string().trim().max(600).optional().or(z.literal("")),
  pickup: z.object({
    required: z.boolean().default(false),
    point: z.string().trim().max(160).optional().or(z.literal("")),
    time: z.string().trim().max(20).optional().or(z.literal("")),
    vehicle: z.string().trim().max(80).optional().or(z.literal("")),
    charge: z.coerce.number().min(0).default(0),
  }).optional(),
  agent: z.object({
    name: z.string().trim().max(120).optional().or(z.literal("")),
    company: z.string().trim().max(160).optional().or(z.literal("")),
    phone: z.string().trim().max(20).optional().or(z.literal("")),
    email: z.string().trim().max(140).optional().or(z.literal("")),
  }).optional(),
});

voucherRouter.get(
  "/",
  isStaff,
  asyncHandler(async (req, res) => {
    const { search, bookingId, status } = req.query as Record<string, string>;
    const { page, limit, skip } = paginate(req.query, 20, 200);
    const q: any = {};
    if (bookingId) q.bookingId = bookingId;
    if (status) q.status = status;
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      q.$or = [{ voucherNo: rx }, { bookingRef: rx }, { "guest.name": rx }, { "guest.phone": rx }, { "guest.company": rx }];
    }
    const [vouchers, total] = await Promise.all([
      Voucher.find(q).sort({ createdAt: -1 }).skip(skip).limit(limit),
      Voucher.countDocuments(q),
    ]);
    res.json({ vouchers, total, page, pages: Math.ceil(total / limit) });
  })
);

voucherRouter.get(
  "/:id",
  isStaff,
  asyncHandler(async (req, res) => {
    const v = await Voucher.findById(req.params.id);
    if (!v) throw new ApiError(404, "Voucher not found");
    res.json(v);
  })
);

voucherRouter.post(
  "/",
  isStaff,
  validate(voucherBody),
  asyncHandler(async (req: AuthRequest, res) => {
    const b = await Booking.findById(req.body.bookingId);
    if (!b) throw new ApiError(404, "Booking not found");
    if (b.isBlock) throw new ApiError(400, "A blocked date range has no voucher");
    if (b.status === "cancelled") throw new ApiError(400, "This booking is cancelled");
    const s = await getSettings();
    const billing = (s.billing || {}) as ISettings["billing"];
    const plan = s.mealPlans?.find((m) => m.code === b.mealPlan);
    const fy = financialYear();
    const { number } = await nextDocNumber(billing.voucherPrefix || "BV", fy);
    const g = req.body.guest || {};

    const v = await Voucher.create({
      voucherNo: number,
      bookingId: b._id,
      bookingRef: b.bookingRef,
      date: new Date(),
      guest: {
        name: blank(g.name) || b.guestName,
        company: blank(g.company),
        gstin: blank(g.gstin),
        phone: blank(g.phone) || b.guestPhone,
        email: blank(g.email) || b.guestEmail,
        address: blank(g.address),
        stateName: blank(g.stateName),
        stateCode: blank(g.stateCode),
      },
      stay: {
        roomNumber: b.roomNumber, roomName: b.roomName, roomType: b.roomType,
        checkIn: b.checkIn, checkOut: b.checkOut, nights: b.nights, adults: b.adults, children: b.children,
        mealPlan: b.mealPlan, mealPlanLabel: plan?.label || "", checkInTime: s.checkInTime, checkOutTime: s.checkOutTime,
      },
      tariff: {
        pricePerNight: b.pricePerNight, roomAmount: b.roomAmount, mealAmount: b.mealAmount,
        discountAmount: b.discountAmount, extrasTotal: b.extrasTotal, totalAmount: b.totalAmount,
        paidAmount: b.paidAmount, balanceDue: b.balanceDue, gstRate: b.gstRate,
      },
      inclusions: req.body.inclusions ?? billing.voucherInclusions ?? [],
      exclusions: req.body.exclusions ?? billing.voucherExclusions ?? [],
      terms: req.body.terms ?? billing.voucherTerms ?? [],
      paymentTerms: blank(req.body.paymentTerms) || `Free cancellation up to ${s.cancellationHours} hours before check-in. Balance payable at check-in.`,
      notes: blank(req.body.notes),
      pickup: req.body.pickup,
      agent: req.body.agent,
      seller: sellerFromSettings(s),
      createdBy: req.user!.id,
    });
    audit(req, "voucher.create", "voucher", v.id, { voucherNo: v.voucherNo, bookingRef: b.bookingRef });
    res.status(201).json(v);
  })
);

voucherRouter.put(
  "/:id",
  isStaff,
  validate(voucherBody.omit({ bookingId: true }).partial()),
  asyncHandler(async (req: AuthRequest, res) => {
    const v = await Voucher.findById(req.params.id);
    if (!v) throw new ApiError(404, "Voucher not found");
    if (v.status === "cancelled") throw new ApiError(400, "This voucher is cancelled");
    const b = req.body;
    if (b.inclusions) v.inclusions = b.inclusions;
    if (b.exclusions) v.exclusions = b.exclusions;
    if (b.terms) v.terms = b.terms;
    if (b.paymentTerms !== undefined) v.paymentTerms = blank(b.paymentTerms) as string;
    if (b.notes !== undefined) v.notes = blank(b.notes) as string;
    if (b.pickup) v.pickup = b.pickup;
    if (b.agent) v.agent = b.agent;
    if (b.guest) {
      const g = b.guest as Record<string, string | undefined>;
      (["name", "company", "gstin", "phone", "email", "address", "stateName", "stateCode"] as const).forEach((k) => {
        if (g[k] !== undefined) (v.guest as unknown as Record<string, unknown>)[k] = blank(g[k]);
      });
      if (!v.guest.name) v.guest.name = g.name || "Guest";
    }
    await v.save();
    audit(req, "voucher.update", "voucher", v.id);
    res.json(v);
  })
);

/** Pull the latest tariff and stay details off the booking onto the voucher. */
voucherRouter.post(
  "/:id/refresh",
  isStaff,
  asyncHandler(async (req: AuthRequest, res) => {
    const v = await Voucher.findById(req.params.id);
    if (!v) throw new ApiError(404, "Voucher not found");
    const b = await Booking.findById(v.bookingId);
    if (!b) throw new ApiError(404, "Linked booking not found");
    const s = await getSettings();
    const plan = s.mealPlans?.find((m) => m.code === b.mealPlan);
    v.stay = {
      roomNumber: b.roomNumber, roomName: b.roomName, roomType: b.roomType, checkIn: b.checkIn, checkOut: b.checkOut,
      nights: b.nights, adults: b.adults, children: b.children, mealPlan: b.mealPlan,
      mealPlanLabel: plan?.label || "", checkInTime: s.checkInTime, checkOutTime: s.checkOutTime,
    };
    v.tariff = {
      pricePerNight: b.pricePerNight, roomAmount: b.roomAmount, mealAmount: b.mealAmount, discountAmount: b.discountAmount,
      extrasTotal: b.extrasTotal, totalAmount: b.totalAmount, paidAmount: b.paidAmount, balanceDue: b.balanceDue, gstRate: b.gstRate,
    };
    await v.save();
    res.json(v);
  })
);

voucherRouter.post(
  "/:id/cancel",
  isManager,
  asyncHandler(async (req: AuthRequest, res) => {
    const v = await Voucher.findById(req.params.id);
    if (!v) throw new ApiError(404, "Voucher not found");
    v.status = "cancelled";
    v.cancelledAt = new Date();
    await v.save();
    audit(req, "voucher.cancel", "voucher", v.id);
    res.json(v);
  })
);

voucherRouter.delete(
  "/:id",
  isManager,
  asyncHandler(async (req: AuthRequest, res) => {
    await Voucher.findByIdAndDelete(req.params.id);
    audit(req, "voucher.delete", "voucher", req.params.id);
    res.json({ message: "Voucher deleted" });
  })
);

voucherRouter.get(
  "/:id/pdf",
  asyncHandler(async (req: AuthRequest, res) => {
    const v = await Voucher.findById(req.params.id);
    if (!v) throw new ApiError(404, "Voucher not found");
    const staff = ["staff", "manager", "admin"].includes(req.user!.role);
    if (!staff && v.guest?.email !== req.user!.email) throw new ApiError(403, "You don't have access to this voucher");
    const doc = await buildVoucherPdf(v);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${req.query.download === "1" ? "attachment" : "inline"}; filename="${voucherFileName(v)}"`);
    doc.pipe(res);
    doc.end();
  })
);

voucherRouter.post(
  "/:id/email",
  isStaff,
  validate(z.object({ to: z.string().trim().toLowerCase().email("Enter a valid email").optional() })),
  asyncHandler(async (req: AuthRequest, res) => {
    const v = await Voucher.findById(req.params.id);
    if (!v) throw new ApiError(404, "Voucher not found");
    const to = req.body.to || v.guest?.email;
    if (!to) throw new ApiError(400, "No email address on this voucher — add one or type where to send it");
    const pdf = await docToBuffer(await buildVoucherPdf(v));
    const sent = await emailVoucher(v, to, pdf, voucherFileName(v));
    audit(req, "voucher.email", "voucher", v.id, { to, sent });
    res.json({ sent, message: sent ? `Voucher emailed to ${to}` : "Email is not configured on the server, so nothing was sent" });
  })
);

void mongoose;
