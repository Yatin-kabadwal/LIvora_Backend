import { Settings, ISettings } from "../models/Misc";
import { env } from "../config/env";

export const DEFAULT_SETTINGS = {
  key: "main",
  resortName: env.RESORT_NAME,
  tagline: "A forest sanctuary at the edge of Jim Corbett",
  phone: "+91 95288 27446",
phoneSecondary: "+91 97582 00231",
whatsapp: "919758200231",
  email: "Livorahospitality06@gmail.com",
  address: "Corbett The Vedant By Livora, Jim Corbett National Park belt, Uttarakhand, India",
  mapsUrl: "https://maps.app.goo.gl/cEp1Z3fmkQMXzEau8",
  mapsEmbedUrl: "",
  checkInTime: "14:00",
  checkOutTime: "11:00",
  cancellationHours: 48,
  gstNumber: env.RESORT_GST_NUMBER,
  mealPlans: [
    { code: "ep", label: "Room Only", adultPrice: 0, childPrice: 0, description: "Stay only. Dine à la carte at Vedant Kitchen." },
    { code: "cp", label: "Breakfast Included", adultPrice: 600, childPrice: 300, description: "Daily breakfast for every guest." },
    { code: "map", label: "Breakfast + Dinner", adultPrice: 1400, childPrice: 700, description: "Breakfast and dinner, fixed menu." },
    { code: "ap", label: "All Meals", adultPrice: 2000, childPrice: 1000, description: "Breakfast, lunch and dinner." },
  ],
  social: { instagram: "", facebook: "", youtube: "" },
  bookingsOpen: true,
  announcement: "",
  billing: {
    legalName: env.RESORT_NAME,
    panNumber: "",
    stateName: "Uttarakhand",
    stateCode: "05",
    logoUrl: "",
    signatureUrl: "",
    signatoryName: "",
    invoicePrefix: "INV",
    proformaPrefix: "PI",
    creditNotePrefix: "CN",
    voucherPrefix: "BV",
    bankName: "",
    bankAccountName: "",
    bankAccountNumber: "",
    bankIfsc: "",
    bankBranch: "",
    upiId: "",
    defaultTaxRate: 5,
    defaultTaxMode: "inclusive" as const,
    serviceChargeRate: 0,
    serviceChargeTaxRate: 5,
    roundOff: true,
    showHsn: true,
    showBankDetails: true,
    declaration:
      "We declare that this invoice shows the actual price of the goods and services described and that all particulars are true and correct.",
    invoiceNotes: "",
    invoiceTerms: [
      "Payment is due on presentation of this invoice unless agreed otherwise in writing.",
      "Please quote the invoice number for every payment or query.",
      "Subject to Nainital jurisdiction.",
    ],
    voucherTerms: [
      "Please carry a valid government photo ID for every adult guest at check-in.",
      "Check-in and check-out times are fixed; early check-in and late check-out are subject to availability and may be chargeable.",
      "This voucher is valid only for the dates, room and guest names printed on it and is not transferable.",
      "Tariff covers the inclusions listed above. Anything else is billed on consumption at check-out.",
    ],
    voucherInclusions: ["Accommodation as per the plan printed above", "All applicable taxes as shown", "Complimentary Wi-Fi", "Parking"],
    voucherExclusions: ["Safari permits, guide and vehicle charges", "Laundry, telephone and minibar", "Any meal or service not listed under inclusions"],
    initialised: true,
  },
};

let cache: { at: number; doc: any } | null = null;

export async function getSettings(): Promise<ISettings> {
  if (cache && Date.now() - cache.at < 30_000) return cache.doc;
  let doc = await Settings.findOne({ key: "main" });
  if (!doc) doc = await Settings.create(DEFAULT_SETTINGS);
  else await backfillBilling(doc);
  cache = { at: Date.now(), doc };
  return doc;
}

/**
 * A resort that was running before the billing module existed has a settings
 * document with no billing block. Fill in the starter terms and declaration
 * once, then set `initialised` so anything the user later clears stays cleared.
 */
async function backfillBilling(doc: ISettings) {
  if (doc.billing?.initialised) return;
  const d = DEFAULT_SETTINGS.billing;
  if (!doc.billing) doc.set("billing", { ...d });
  const b = doc.billing;
  if (!b.legalName) b.legalName = doc.resortName || d.legalName;
  if (!b.declaration) b.declaration = d.declaration;
  (["invoiceTerms", "voucherTerms", "voucherInclusions", "voucherExclusions"] as const).forEach((k) => {
    if (!b[k]?.length) b[k] = [...d[k]];
  });
  b.initialised = true;
  await doc.save().catch(() => undefined);
}

export function clearSettingsCache() {
  cache = null;
}
