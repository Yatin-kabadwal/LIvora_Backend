import mongoose, { Document, Schema } from "mongoose";

/* ============================================================================
 * BillItem — the items master ("rate list").
 * Staff add an item once; after that a click on the item drops the name, rate,
 * unit, HSN/SAC and GST rate straight into a bill line.
 * ==========================================================================*/

export const ITEM_UNITS = ["pcs", "plate", "person", "night", "hour", "day", "kg", "litre", "service", "km"] as const;
export type ItemUnit = (typeof ITEM_UNITS)[number];
export type TaxMode = "inclusive" | "exclusive";

export interface IBillItem extends Document {
  name: string;
  code?: string;
  category: string;
  description?: string;
  rate: number;
  unit: ItemUnit;
  hsnCode?: string;
  taxRate: number; // percent, e.g. 5 / 12 / 18
  taxMode: TaxMode;
  isActive: boolean;
  isFavourite: boolean;
  sortOrder: number;
  menuItemId?: mongoose.Types.ObjectId;
  timesBilled: number;
  createdBy?: mongoose.Types.ObjectId;
}

const billItemSchema = new Schema<IBillItem>(
  {
    name: { type: String, required: true, trim: true, maxlength: 140 },
    code: { type: String, trim: true, uppercase: true, maxlength: 30 },
    category: { type: String, required: true, trim: true, maxlength: 60, default: "General" },
    description: { type: String, maxlength: 400 },
    rate: { type: Number, required: true, min: 0 },
    unit: { type: String, enum: ITEM_UNITS, default: "pcs" },
    hsnCode: { type: String, trim: true, maxlength: 12 },
    taxRate: { type: Number, default: 5, min: 0, max: 40 },
    taxMode: { type: String, enum: ["inclusive", "exclusive"], default: "inclusive" },
    isActive: { type: Boolean, default: true },
    isFavourite: { type: Boolean, default: false },
    sortOrder: { type: Number, default: 0 },
    menuItemId: { type: Schema.Types.ObjectId, ref: "MenuItem" },
    timesBilled: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);
billItemSchema.index({ isActive: 1, category: 1, sortOrder: 1, name: 1 });
billItemSchema.index({ name: "text", code: "text", category: "text" });
billItemSchema.index({ code: 1 }, { unique: true, sparse: true, partialFilterExpression: { code: { $type: "string" } } });
export const BillItem = mongoose.model<IBillItem>("BillItem", billItemSchema);

/* ============================================================================
 * Shared sub-shapes
 * ==========================================================================*/

export interface SellerSnapshot {
  legalName: string;
  tradeName: string;
  address: string;
  phone: string;
  email: string;
  gstin: string;
  pan: string;
  stateName: string;
  stateCode: string;
  logoUrl: string;
  signatureUrl: string;
  signatoryName: string;
  bankName: string;
  bankAccountName: string;
  bankAccountNumber: string;
  bankIfsc: string;
  bankBranch: string;
  upiId: string;
  declaration: string;
}

const sellerSchema = new Schema<SellerSnapshot>(
  {
    legalName: { type: String, default: "" },
    tradeName: { type: String, default: "" },
    address: { type: String, default: "" },
    phone: { type: String, default: "" },
    email: { type: String, default: "" },
    gstin: { type: String, default: "" },
    pan: { type: String, default: "" },
    stateName: { type: String, default: "" },
    stateCode: { type: String, default: "" },
    logoUrl: { type: String, default: "" },
    signatureUrl: { type: String, default: "" },
    signatoryName: { type: String, default: "" },
    bankName: { type: String, default: "" },
    bankAccountName: { type: String, default: "" },
    bankAccountNumber: { type: String, default: "" },
    bankIfsc: { type: String, default: "" },
    bankBranch: { type: String, default: "" },
    upiId: { type: String, default: "" },
    declaration: { type: String, default: "" },
  },
  { _id: false }
);

export interface BillParty {
  name: string;
  company?: string;
  gstin?: string;
  phone?: string;
  email?: string;
  address?: string;
  stateName?: string;
  stateCode?: string;
}

const partySchema = new Schema<BillParty>(
  {
    name: { type: String, required: true, trim: true, maxlength: 140 },
    company: { type: String, trim: true, maxlength: 160 },
    gstin: { type: String, trim: true, uppercase: true, maxlength: 15 },
    phone: { type: String, trim: true, maxlength: 20 },
    email: { type: String, trim: true, lowercase: true, maxlength: 140 },
    address: { type: String, trim: true, maxlength: 400 },
    stateName: { type: String, trim: true, maxlength: 60 },
    stateCode: { type: String, trim: true, maxlength: 2 },
  },
  { _id: false }
);

export type BillPayMethod = "cash" | "upi" | "card" | "bank_transfer" | "room_charge" | "cheque" | "other";
export const BILL_PAY_METHODS: BillPayMethod[] = ["cash", "upi", "card", "bank_transfer", "room_charge", "cheque", "other"];

export interface IBillPayment {
  _id?: mongoose.Types.ObjectId;
  amount: number; // negative = refund
  method: BillPayMethod;
  reference?: string;
  note?: string;
  at: Date;
  receivedBy?: mongoose.Types.ObjectId;
}

const billPaymentSchema = new Schema<IBillPayment>(
  {
    amount: { type: Number, required: true },
    method: { type: String, enum: BILL_PAY_METHODS, default: "cash" },
    reference: { type: String, maxlength: 80 },
    note: { type: String, maxlength: 200 },
    at: { type: Date, default: Date.now },
    receivedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { _id: true }
);

/* ============================================================================
 * Invoice — one bill. Lines carry their own GST so a bill can mix a 5% thali
 * with an 18% room charge, which is exactly what a resort front desk does.
 * ==========================================================================*/

export interface IInvoiceLine {
  _id?: mongoose.Types.ObjectId;
  itemId?: mongoose.Types.ObjectId;
  name: string;
  description?: string;
  hsnCode?: string;
  unit?: string;
  qty: number;
  rate: number;
  taxRate: number;
  taxMode: TaxMode;
  discountPct: number;
  /** All figures below are computed server-side by services/billing.ts */
  grossAmount: number;
  discountAmount: number;
  taxableValue: number;
  cgst: number;
  sgst: number;
  igst: number;
  taxAmount: number;
  lineTotal: number;
}

const invoiceLineSchema = new Schema<IInvoiceLine>(
  {
    itemId: { type: Schema.Types.ObjectId, ref: "BillItem" },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, maxlength: 300 },
    hsnCode: { type: String, maxlength: 12 },
    unit: { type: String, maxlength: 16 },
    qty: { type: Number, required: true, min: 0 },
    rate: { type: Number, required: true, min: 0 },
    taxRate: { type: Number, default: 0, min: 0, max: 40 },
    taxMode: { type: String, enum: ["inclusive", "exclusive"], default: "inclusive" },
    discountPct: { type: Number, default: 0, min: 0, max: 100 },
    grossAmount: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    taxableValue: { type: Number, default: 0 },
    cgst: { type: Number, default: 0 },
    sgst: { type: Number, default: 0 },
    igst: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    lineTotal: { type: Number, default: 0 },
  },
  { _id: true }
);

export type InvoiceType = "tax_invoice" | "proforma" | "credit_note";
export type InvoiceStatus = "draft" | "issued" | "cancelled";
export type SupplyType = "intra" | "inter";

export interface IInvoice extends Document {
  invoiceNo?: string;
  series?: string;
  seq?: number;
  fy?: string;
  type: InvoiceType;
  status: InvoiceStatus;
  paymentStatus: "unpaid" | "partial" | "paid";
  date: Date;
  dueDate?: Date;
  supplyType: SupplyType;
  placeOfSupply: string;
  placeOfSupplyCode: string;
  reverseCharge: boolean;
  party: BillParty;
  bookingId?: mongoose.Types.ObjectId;
  bookingRef?: string;
  roomNumber?: string;
  guestId?: mongoose.Types.ObjectId;
  lines: IInvoiceLine[];
  serviceChargeRate: number;
  serviceChargeTaxRate: number;
  serviceChargeAmount: number;
  serviceChargeTax: number;
  extraDiscount: number;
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
  payments: IBillPayment[];
  paidAmount: number;
  balanceDue: number;
  notes?: string;
  terms: string[];
  seller: SellerSnapshot;
  againstInvoiceNo?: string;
  pushedToFolio: boolean;
  createdBy?: mongoose.Types.ObjectId;
  issuedAt?: Date;
  cancelledAt?: Date;
  cancelReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const invoiceSchema = new Schema<IInvoice>(
  {
    invoiceNo: { type: String, trim: true },
    series: { type: String, trim: true },
    seq: { type: Number },
    fy: { type: String, trim: true },
    type: { type: String, enum: ["tax_invoice", "proforma", "credit_note"], default: "tax_invoice" },
    status: { type: String, enum: ["draft", "issued", "cancelled"], default: "draft" },
    paymentStatus: { type: String, enum: ["unpaid", "partial", "paid"], default: "unpaid" },
    date: { type: Date, required: true, default: Date.now },
    dueDate: Date,
    supplyType: { type: String, enum: ["intra", "inter"], default: "intra" },
    placeOfSupply: { type: String, default: "" },
    placeOfSupplyCode: { type: String, default: "" },
    reverseCharge: { type: Boolean, default: false },
    party: { type: partySchema, required: true },
    bookingId: { type: Schema.Types.ObjectId, ref: "Booking" },
    bookingRef: { type: String, trim: true, uppercase: true },
    roomNumber: { type: String, trim: true },
    guestId: { type: Schema.Types.ObjectId, ref: "User" },
    lines: { type: [invoiceLineSchema], default: [] },
    serviceChargeRate: { type: Number, default: 0, min: 0, max: 25 },
    serviceChargeTaxRate: { type: Number, default: 0, min: 0, max: 40 },
    serviceChargeAmount: { type: Number, default: 0 },
    serviceChargeTax: { type: Number, default: 0 },
    extraDiscount: { type: Number, default: 0, min: 0 },
    subTotal: { type: Number, default: 0 },
    discountTotal: { type: Number, default: 0 },
    taxableTotal: { type: Number, default: 0 },
    cgstTotal: { type: Number, default: 0 },
    sgstTotal: { type: Number, default: 0 },
    igstTotal: { type: Number, default: 0 },
    taxTotal: { type: Number, default: 0 },
    roundOff: { type: Number, default: 0 },
    grandTotal: { type: Number, default: 0 },
    amountInWords: { type: String, default: "" },
    payments: { type: [billPaymentSchema], default: [] },
    paidAmount: { type: Number, default: 0 },
    balanceDue: { type: Number, default: 0 },
    notes: { type: String, maxlength: 600 },
    terms: { type: [String], default: [] },
    seller: { type: sellerSchema, default: () => ({}) },
    againstInvoiceNo: { type: String, trim: true },
    pushedToFolio: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    issuedAt: Date,
    cancelledAt: Date,
    cancelReason: { type: String, maxlength: 300 },
  },
  { timestamps: true }
);
invoiceSchema.index({ invoiceNo: 1 }, { unique: true, sparse: true, partialFilterExpression: { invoiceNo: { $type: "string" } } });
invoiceSchema.index({ date: -1 });
invoiceSchema.index({ status: 1, date: -1 });
invoiceSchema.index({ bookingId: 1 });
invoiceSchema.index({ "party.gstin": 1 });
invoiceSchema.index({ "party.phone": 1 });
export const Invoice = mongoose.model<IInvoice>("Invoice", invoiceSchema);

/* ============================================================================
 * Voucher — booking confirmation voucher handed to a guest or travel agent.
 * It snapshots the stay so a later tariff change never rewrites history.
 * ==========================================================================*/

export interface IVoucher extends Document {
  voucherNo: string;
  bookingId: mongoose.Types.ObjectId;
  bookingRef: string;
  status: "active" | "cancelled";
  date: Date;
  guest: BillParty;
  stay: {
    roomNumber: string;
    roomName: string;
    roomType: string;
    checkIn: Date;
    checkOut: Date;
    nights: number;
    adults: number;
    children: number;
    mealPlan: string;
    mealPlanLabel: string;
    checkInTime: string;
    checkOutTime: string;
  };
  tariff: {
    pricePerNight: number;
    roomAmount: number;
    mealAmount: number;
    discountAmount: number;
    extrasTotal: number;
    totalAmount: number;
    paidAmount: number;
    balanceDue: number;
    gstRate: number;
  };
  inclusions: string[];
  exclusions: string[];
  terms: string[];
  paymentTerms?: string;
  notes?: string;
  pickup?: { required: boolean; point?: string; time?: string; vehicle?: string; charge?: number };
  agent?: { name?: string; company?: string; phone?: string; email?: string };
  seller: SellerSnapshot;
  createdBy?: mongoose.Types.ObjectId;
  cancelledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const voucherSchema = new Schema<IVoucher>(
  {
    voucherNo: { type: String, required: true, trim: true },
    bookingId: { type: Schema.Types.ObjectId, ref: "Booking", required: true },
    bookingRef: { type: String, required: true, trim: true, uppercase: true },
    status: { type: String, enum: ["active", "cancelled"], default: "active" },
    date: { type: Date, default: Date.now },
    guest: { type: partySchema, required: true },
    stay: {
      roomNumber: { type: String, default: "" },
      roomName: { type: String, default: "" },
      roomType: { type: String, default: "" },
      checkIn: { type: Date, required: true },
      checkOut: { type: Date, required: true },
      nights: { type: Number, default: 1 },
      adults: { type: Number, default: 1 },
      children: { type: Number, default: 0 },
      mealPlan: { type: String, default: "ep" },
      mealPlanLabel: { type: String, default: "" },
      checkInTime: { type: String, default: "14:00" },
      checkOutTime: { type: String, default: "11:00" },
    },
    tariff: {
      pricePerNight: { type: Number, default: 0 },
      roomAmount: { type: Number, default: 0 },
      mealAmount: { type: Number, default: 0 },
      discountAmount: { type: Number, default: 0 },
      extrasTotal: { type: Number, default: 0 },
      totalAmount: { type: Number, default: 0 },
      paidAmount: { type: Number, default: 0 },
      balanceDue: { type: Number, default: 0 },
      gstRate: { type: Number, default: 0 },
    },
    inclusions: { type: [String], default: [] },
    exclusions: { type: [String], default: [] },
    terms: { type: [String], default: [] },
    paymentTerms: { type: String, maxlength: 400 },
    notes: { type: String, maxlength: 600 },
    pickup: {
      required: { type: Boolean, default: false },
      point: { type: String, maxlength: 160 },
      time: { type: String, maxlength: 20 },
      vehicle: { type: String, maxlength: 80 },
      charge: { type: Number, default: 0 },
    },
    agent: {
      name: { type: String, maxlength: 120 },
      company: { type: String, maxlength: 160 },
      phone: { type: String, maxlength: 20 },
      email: { type: String, maxlength: 140 },
    },
    seller: { type: sellerSchema, default: () => ({}) },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    cancelledAt: Date,
  },
  { timestamps: true }
);
voucherSchema.index({ voucherNo: 1 }, { unique: true });
voucherSchema.index({ bookingId: 1, createdAt: -1 });
voucherSchema.index({ createdAt: -1 });
export const Voucher = mongoose.model<IVoucher>("Voucher", voucherSchema);
