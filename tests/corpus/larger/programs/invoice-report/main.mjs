import assert from "node:assert/strict";
import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { z } from "zod";

const decimal = z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/);
const invoice = z.object({
  company: z.string().min(1),
  description: z.string().min(1),
  issued: z.iso.date(),
  quantity: z.number().int().positive(),
  unitPrice: decimal,
  taxRate: decimal,
  paid: z.boolean(),
}).strict();

const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const dateLabel = new Intl.DateTimeFormat("en-GB", {
  weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
});
const periodLabel = new Intl.DateTimeFormat("en-GB", {
  month: "long", year: "numeric", timeZone: "UTC",
});

function pounds(amount) {
  return money.format(amount.toFixed(2));
}

function parseInvoice(value) {
  const result = invoice.safeParse(value);
  if (!result.success) return { error: "invalid " + result.error.issues[0].path[0] };
  const row = result.data;
  const issued = DateTime.fromISO(row.issued, { zone: "utc", locale: "en-GB" });
  if (!issued.isValid) return { error: "invalid issued" };
  const taxRate = new Decimal(row.taxRate);
  if (taxRate.gt(100)) return { error: "tax rate above 100%" };
  const subtotal = new Decimal(row.unitPrice).times(row.quantity);
  const vat = subtotal.times(taxRate).dividedBy(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const amount = subtotal.plus(vat);
  const due = issued.plus({ days: 30 });
  return { ...row, issued, due, subtotal, vat, amount };
}

function summarize(rows) {
  return rows.reduce((total, row) => ({
    net: total.net.plus(row.subtotal),
    tax: total.tax.plus(row.vat),
    gross: total.gross.plus(row.amount),
    outstanding: row.paid ? total.outstanding : total.outstanding.plus(row.amount),
  }), { net: new Decimal(0), tax: new Decimal(0), gross: new Decimal(0), outstanding: new Decimal(0) });
}

function collect(inputs, asOf) {
  const report = new Map();
  const rejected = [];
  for (const [index, raw] of inputs.entries()) {
    const row = parseInvoice(raw);
    if (row.error) {
      rejected.push({ row: index + 1, reason: row.error });
      continue;
    }
    const key = row.issued.toFormat("yyyy-MM");
    const group = report.get(key) ?? [];
    group.push({
      ...row,
      status: row.paid ? "paid" : row.due < asOf ? "overdue" : "open",
    });
    report.set(key, group);
  }
  return { report, rejected };
}

function showGroup(rows) {
  const sorted = rows.toSorted((a, b) => a.issued - b.issued || a.company.localeCompare(b.company, "en-GB"));
  console.log(periodLabel.format(sorted[0].issued.toJSDate()));
  for (const row of sorted) {
    console.log(row.company + " / " + row.description);
    console.log(`issued ${dateLabel.format(row.issued.toJSDate())}, due ${dateLabel.format(row.due.toJSDate())}`);
    console.log(`net ${pounds(row.subtotal)}, VAT ${pounds(row.vat)}, total ${pounds(row.amount)}`);
    console.log("payment", row.status);
  }
  const total = summarize(rows);
  console.log("month net", pounds(total.net));
  console.log("month VAT", pounds(total.tax));
  console.log("month gross", pounds(total.gross));
  console.log("month outstanding", pounds(total.outstanding));
}

const reportDate = DateTime.fromISO("2028-04-10", { zone: "utc" });
const inputs = [
  {
    company: "Mayfly Books",
    description: "Book binding",
    issued: "2028-02-29",
    quantity: 3,
    unitPrice: "18.25",
    taxRate: "20",
    paid: false,
  },
  {
    company: "Pine School",
    description: "Desk pads",
    issued: "2028-03-26",
    quantity: 9,
    unitPrice: "10.10",
    taxRate: "5",
    paid: false,
  },
  {
    company: "Stone Studio",
    description: "Stone samples",
    issued: "2028-03-26",
    quantity: 2,
    unitPrice: "560.49",
    taxRate: "20",
    paid: true,
  },
  {
    company: "Rock Pool",
    description: "Glass slide",
    issued: "2028-03-02",
    quantity: 1,
    unitPrice: "1.25",
    taxRate: "10",
    paid: true,
  },
  {
    company: "Willow Press",
    description: "Paper stock",
    issued: "2028-02-30",
    quantity: 2,
    unitPrice: "90.00",
    taxRate: "5",
    paid: false,
  },
  {
    company: "Lantern Works",
    description: "Label printing",
    issued: "2028-03-05",
    quantity: 1,
    unitPrice: "4.00",
    taxRate: "101",
    paid: false,
  },
];

const { report, rejected } = collect(inputs, reportDate);
assert.deepEqual(rejected, [{ row: 5, reason: "invalid issued" }, { row: 6, reason: "tax rate above 100%" }]);
assert.equal(report.get("2028-02")[0].status, "overdue");
assert.equal(report.get("2028-03")[0].status, "open");
assert.equal(pounds(report.get("2028-03")[2].vat), "£0.13");
console.log("Receivables", dateLabel.format(reportDate.toJSDate()));
for (const { row, reason } of rejected) console.log("rejected row", row, reason);
for (const [, rows] of [...report].sort()) showGroup(rows);
const total = summarize([...report.values()].flat());
assert.equal(pounds(total.outstanding), "£161.15");
console.log("report total", pounds(total.gross));
console.log("total outstanding", pounds(total.outstanding));
