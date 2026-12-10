import mongoose from "mongoose";
import { ISettings } from "../models/Misc";
import { IInvoice, IInvoiceLine, SellerSnapshot, SupplyType, TaxMode } from "../models/Billing";
import { getSettings } from "./settings";
import { amountInWords } from "../utils/words";

export const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/* ------------------------------------------------------------------ *
 * Seller block. Snapshotted onto every invoice at issue time so that
 * editing Settings later never rewrites a bill the guest already has.
 * ------------------------------------------------------------------ */
export function sellerFromSettings(s: ISettings): SellerSnapshot {
  const b = s.billing || ({} as ISettings["billing"]);
  return {
    legalName: b.legalName || s.resortName || "",
    tradeName: s.resortName || "",
    address: s.address || "",
    phone: [s.phone, s.phoneSecondary].filter(Boolean).join(" · "),
    email: s.email || "",
    gstin: s.gstNumber || "",
    pan: b.panNumber || "",
    stateName: b.stateName || "",
    stateCode: b.stateCode || "",
    logoUrl: b.logoUrl || "",
    signatureUrl: b.signatureUrl || "",
    signatoryName: b.signatoryName || "",
    bankName: b.showBankDetails === false ? "" : b.bankName || "",
    bankAccountName: b.showBankDetails === false ? "" : b.bankAccountName || "",
    bankAccountNumber: b.showBankDetails === false ? "" : b.bankAccountNumber || "",
    bankIfsc: b.showBankDetails === false ? "" : b.bankIfsc || "",
    bankBranch: b.showBankDetails === false ? "" : b.bankBranch || "",
    upiId: b.showBankDetails === false ? "" : b.upiId || "",
    declaration: b.declaration || "",
  };
}

/* ------------------------------------------------------------------ *
 * Numbering. Indian financial year (1 Apr – 31 Mar), one counter per
 * prefix per year, assigned only when a bill is issued so cancelled
 * drafts never leave a gap in the series.
 * ------------------------------------------------------------------ */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function financialYear(d: Date = new Date()): string {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const startYear = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
}

async function bumpCounter(key: string): Promise<number> {
  const res = await mongoose.connection
    .collection("counters")
    .findOneAndUpdate({ _id: key as any }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after" });
  return (res as any)?.seq ?? (res as any)?.value?.seq ?? Math.floor(Date.now() / 1000) % 100000;
}

export async function nextDocNumber(prefix: string, fy: string, pad = 4) {
  const series = `${prefix}/${fy}`;
  const seq = await bumpCounter(`bill-${series}`);
  return { series, seq, number: `${series}/${String(seq).padStart(pad, "0")}` };
}

/** Read-only peek at what the next number would be — for the "next bill" hint in the UI. */
export async function peekDocNumber(prefix: string, fy: string, pad = 4) {
  const doc = await mongoose.connection.collection("counters").findOne({ _id: `bill-${prefix}/${fy}` as any });
  const seq = ((doc as any)?.seq || 0) + 1;
  return `${prefix}/${fy}/${String(seq).padStart(pad, "0")}`;
}

export function prefixFor(type: IInvoice["type"], s: ISettings): string {
  const b = s.billing || ({} as ISettings["billing"]);
  if (type === "proforma") return b.proformaPrefix || "PI";
  if (type === "credit_note") return b.creditNotePrefix || "CN";
  return b.invoicePrefix || "INV";
}

/* ------------------------------------------------------------------ *
 * The money engine. Everything the client sends is treated as input
 * only; every rupee below is recomputed here.
 * ------------------------------------------------------------------ */
export interface LineInput {
  itemId?: string;
  name: string;
  description?: string;
  hsnCode?: string;
  unit?: string;
  qty: number;
  rate: number;
  taxRate: number;
  taxMode: TaxMode;
  discountPct?: number;
}

export interface TotalsInput {
  lines: LineInput[];
  supplyType: SupplyType;
  serviceChargeRate?: number;
  serviceChargeTaxRate?: number;
  extraDiscount?: number;
  roundOff?: boolean;
}

export interface ComputedBill {
  lines: IInvoiceLine[];
  serviceChargeAmount: number;
  serviceChargeTax: number;
  subTotal: number;
  discountTotal: number;
  taxableTotal: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  taxTotal: number;
  roundOff: number;
  grandTotal: number;
  amountInWords: string;
  taxBreakup: { rate: number; taxable: number; cgst: number; sgst: number; igst: number; total: number }[];
}

/** Split a tax amount into CGST/SGST (same state) or IGST (other state). */
function splitTax(tax: number, supplyType: SupplyType) {
  if (supplyType === "inter") return { cgst: 0, sgst: 0, igst: round2(tax) };
  const half = round2(tax / 2);
  // Give any stray paisa to CGST so cgst + sgst always equals tax exactly.
  return { cgst: round2(tax - half), sgst: half, igst: 0 };
}

export function computeBill(input: TotalsInput): ComputedBill {
  const supplyType: SupplyType = input.supplyType === "inter" ? "inter" : "intra";
  const raw = (input.lines || []).filter((l) => l && l.name && Number(l.qty) > 0);

  // Pass 1 — gross and line-level discount.
  const stage1 = raw.map((l) => {
    const qty = Math.max(0, Number(l.qty) || 0);
    const rate = Math.max(0, Number(l.rate) || 0);
    const taxRate = Math.max(0, Number(l.taxRate) || 0);
    const taxMode: TaxMode = l.taxMode === "exclusive" ? "exclusive" : "inclusive";
    const discountPct = Math.min(100, Math.max(0, Number(l.discountPct) || 0));
    const gross = round2(qty * rate);
    const lineDiscount = round2((gross * discountPct) / 100);
    return { l, qty, rate, taxRate, taxMode, discountPct, gross, lineDiscount, net: round2(gross - lineDiscount) };
  });

  // Pass 2 — a flat bill-level discount is spread across lines in proportion
  // to their value, so the GST on each slab stays correct.
  const netSum = round2(stage1.reduce((s, x) => s + x.net, 0));
  const extraDiscount = Math.min(Math.max(0, round2(input.extraDiscount || 0)), netSum);
  const factor = netSum > 0 ? (netSum - extraDiscount) / netSum : 1;

  const lines: IInvoiceLine[] = stage1.map((x) => {
    const netAfter = round2(x.net * factor);
    const taxable = x.taxMode === "inclusive" ? round2(netAfter / (1 + x.taxRate / 100)) : netAfter;
    const tax = round2(x.taxMode === "inclusive" ? netAfter - taxable : (taxable * x.taxRate) / 100);
    const { cgst, sgst, igst } = splitTax(tax, supplyType);
    return {
      itemId: x.l.itemId ? (new mongoose.Types.ObjectId(x.l.itemId) as any) : undefined,
      name: x.l.name.trim(),
      description: x.l.description?.trim() || undefined,
      hsnCode: x.l.hsnCode?.trim() || undefined,
      unit: x.l.unit || "pcs",
      qty: x.qty,
      rate: x.rate,
      taxRate: x.taxRate,
      taxMode: x.taxMode,
      discountPct: x.discountPct,
      grossAmount: x.gross,
      discountAmount: round2(x.gross - netAfter),
      taxableValue: taxable,
      cgst,
      sgst,
      igst,
      taxAmount: tax,
      lineTotal: round2(taxable + tax),
    };
  });

  // Service charge sits on the taxable value of the bill and carries its own GST.
  const scRate = Math.min(25, Math.max(0, Number(input.serviceChargeRate) || 0));
  const scTaxRate = Math.min(40, Math.max(0, Number(input.serviceChargeTaxRate) || 0));
  const lineTaxable = round2(lines.reduce((s, l) => s + l.taxableValue, 0));
  const serviceChargeAmount = round2((lineTaxable * scRate) / 100);
  const serviceChargeTax = round2((serviceChargeAmount * scTaxRate) / 100);
  const scSplit = splitTax(serviceChargeTax, supplyType);

  const subTotal = round2(stage1.reduce((s, x) => s + x.gross, 0));
  const discountTotal = round2(lines.reduce((s, l) => s + l.discountAmount, 0));
  const taxableTotal = round2(lineTaxable + serviceChargeAmount);
  const cgstTotal = round2(lines.reduce((s, l) => s + l.cgst, 0) + scSplit.cgst);
  const sgstTotal = round2(lines.reduce((s, l) => s + l.sgst, 0) + scSplit.sgst);
  const igstTotal = round2(lines.reduce((s, l) => s + l.igst, 0) + scSplit.igst);
  const taxTotal = round2(cgstTotal + sgstTotal + igstTotal);
  const preRound = round2(taxableTotal + taxTotal);
  const roundOff = input.roundOff === false ? 0 : round2(Math.round(preRound) - preRound);
  const grandTotal = round2(preRound + roundOff);

  // HSN-rate summary table printed at the foot of a GST invoice.
  const bucket = new Map<number, { rate: number; taxable: number; cgst: number; sgst: number; igst: number; total: number }>();
  const push = (rate: number, taxable: number, cgst: number, sgst: number, igst: number) => {
    if (!taxable && !cgst && !sgst && !igst) return;
    const cur = bucket.get(rate) || { rate, taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 };
    cur.taxable = round2(cur.taxable + taxable);
    cur.cgst = round2(cur.cgst + cgst);
    cur.sgst = round2(cur.sgst + sgst);
    cur.igst = round2(cur.igst + igst);
    cur.total = round2(cur.taxable + cur.cgst + cur.sgst + cur.igst);
    bucket.set(rate, cur);
  };
  lines.forEach((l) => push(l.taxRate, l.taxableValue, l.cgst, l.sgst, l.igst));
  if (serviceChargeAmount) push(scTaxRate, serviceChargeAmount, scSplit.cgst, scSplit.sgst, scSplit.igst);

  return {
    lines,
    serviceChargeAmount,
    serviceChargeTax,
    subTotal,
    discountTotal,
    taxableTotal,
    cgstTotal,
    sgstTotal,
    igstTotal,
    taxTotal,
    roundOff,
    grandTotal,
    amountInWords: amountInWords(grandTotal),
    taxBreakup: Array.from(bucket.values()).sort((a, b) => a.rate - b.rate),
  };
}

/** Apply a freshly computed bill onto an invoice document and refresh payment state. */
export function applyBill(inv: IInvoice, c: ComputedBill) {
  inv.lines = c.lines as any;
  inv.serviceChargeAmount = c.serviceChargeAmount;
  inv.serviceChargeTax = c.serviceChargeTax;
  inv.subTotal = c.subTotal;
  inv.discountTotal = c.discountTotal;
  inv.taxableTotal = c.taxableTotal;
  inv.cgstTotal = c.cgstTotal;
  inv.sgstTotal = c.sgstTotal;
  inv.igstTotal = c.igstTotal;
  inv.taxTotal = c.taxTotal;
  inv.roundOff = c.roundOff;
  inv.grandTotal = c.grandTotal;
  inv.amountInWords = c.amountInWords;
  recalcPayments(inv);
}

export function recalcPayments(inv: IInvoice) {
  inv.paidAmount = round2((inv.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0));
  inv.balanceDue = round2(Math.max(0, inv.grandTotal - inv.paidAmount));
  inv.paymentStatus = inv.paidAmount <= 0 ? "unpaid" : inv.balanceDue <= 0.5 ? "paid" : "partial";
}

/** Same-state supply unless the buyer's GST state differs from ours. */
export function inferSupplyType(partyStateCode: string | undefined, sellerStateCode: string | undefined): SupplyType {
  const p = (partyStateCode || "").trim();
  const s = (sellerStateCode || "").trim();
  if (!p || !s) return "intra";
  return p === s ? "intra" : "inter";
}

export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
export const isGstin = (v: string | undefined) => !!v && GSTIN_RE.test(v.trim().toUpperCase());

export async function defaultTerms(kind: "invoice" | "voucher"): Promise<string[]> {
  const s = await getSettings();
  const b = s.billing || ({} as ISettings["billing"]);
  return (kind === "invoice" ? b.invoiceTerms : b.voucherTerms) || [];
}
