const assert = require("node:assert/strict");
const { Readable, Transform, Writable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { parse } = require("csv-parse");
const { stringify } = require("csv-stringify");
const { z } = require("zod");

const columns = ["sku", "warehouse", "units", "notes"];
const values = z.object({
  sku: z.string().regex(/^[A-Z]+-\d+$/),
  warehouse: z.enum(["north", "south"]),
  units: z.string().regex(/^\d{1,4}$/).transform(Number).pipe(z.number().positive()),
  notes: z.string().max(80),
});

class ImportRows extends Transform {
  #seen = new Set();
  #errors = [];
  #units = 0;
  #accepted = 0;

  constructor(warehouse) {
    super({ objectMode: true });
    this.warehouse = warehouse;
  }

  _transform(row, encoding, done) {
    const { record, info } = row;
    const result = values.safeParse(record);
    if (!result.success) {
      this.#errors.push({
        line: info.lines,
        reason: "invalid " + result.error.issues[0].path[0],
      });
      return done();
    }
    const { sku, warehouse, units, notes } = result.data;
    if (warehouse !== this.warehouse) {
      this.#errors.push({ line: info.lines, reason: "wrong warehouse" });
      return done();
    }
    if (this.#seen.has(sku)) {
      this.#errors.push({ line: info.lines, reason: "duplicate sku" });
      return done();
    }
    this.#seen.add(sku);
    this.#units += units;
    this.#accepted++;
    done(null, { sku, units, notes: notes.trim() });
  }

  stats() {
    return {
      accepted: this.#accepted,
      rejected: this.#errors.length,
      units: this.#units,
      problems: this.#errors,
    };
  }
}

function parseHeader(actual) {
  const normalized = actual.map((name) => name.trim().toLowerCase());
  if (normalized.length !== columns.length || columns.some((column) => !normalized.includes(column))) {
    throw new Error("unexpected stock columns");
  }
  return normalized;
}

async function ingest(text, warehouse) {
  const chunks = [];
  const bytes = Buffer.from(text);
  for (let offset = 0; offset < bytes.length; offset += 7) {
    chunks.push(bytes.subarray(offset, offset + 7));
  }

  const filter = new ImportRows(warehouse);
  const output = [];
  await pipeline(
    Readable.from(chunks),
    parse({
      bom: true,
      columns: parseHeader,
      info: true,
      max_record_size: 1024,
      skip_empty_lines: true,
      trim: true,
    }),
    filter,
    stringify({
      header: true,
      columns: ["sku", "units", "notes"],
      escape_formulas: true,
    }),
    new Writable({
      write(bytes, encoding, done) {
        output.push(bytes);
        done();
      },
    }),
  );
  return { ...filter.stats(), output: Buffer.concat(output).toString() };
}

function printImport(name, report) {
  const { output, problems, ...counts } = report;
  console.log("shipment", name);
  console.log("accepted", counts.accepted);
  console.log("rejected", counts.rejected);
  console.log("units", counts.units);
  for (const { line, reason } of problems) console.log("row rejected", line, reason);
  for (const line of output.trimEnd().split("\n")) console.log("export", line);
}

async function assertFailure(name, input, pattern) {
  let message;
  await assert.rejects(ingest(input, "north"), (error) => {
    message = error.code ?? error.message;
    return pattern.test(message);
  });
  console.log("shipment rejected", name, message);
}

async function main() {
  const intake = [
    "\ufeffSKU,Warehouse,Units,Notes",
    'AX-110,north,10,"kit, spare"',
    'AX-121,north,2,"café"',
    "AX-110,north,3,duplicate",
    "BX-010,south,2,wrong depot",
    "AB-140,north,0,empty crate",
    "invalid,north,4,bad sku",
    "CX-711,north,9,=1+1",
  ].join("\r\n");
  const report = await ingest(intake, "north");
  assert.deepEqual(report, {
    accepted: 3, rejected: 4, units: 21,
    problems: [
      { line: 4, reason: "duplicate sku" },
      { line: 5, reason: "wrong warehouse" },
      { line: 6, reason: "invalid units" },
      { line: 7, reason: "invalid sku" },
    ],
    output: 'sku,units,notes\nAX-110,10,"kit, spare"\nAX-121,2,café\nCX-711,9,\'=1+1\n',
  });
  printImport("morning", report);
  const second = await ingest("notes,units,warehouse,sku\nspares,2,south,AB-143\n", "south");
  assert.equal(second.output, "sku,units,notes\nAB-143,2,spares\n");
  printImport("afternoon", second);
  await assertFailure("extra column", "sku,warehouse,units,notes,unexpected\n", /unexpected stock columns/);
  await assertFailure("unclosed quote", 'sku,warehouse,units,notes\nAB-143,north,1,"unfinished', /CSV_QUOTE_NOT_CLOSED/);
  const empty = await ingest("sku,warehouse,units,notes\n", "north");
  assert.equal(empty.accepted, 0);
  assert.equal(empty.output, "sku,units,notes\n");
  console.log("empty shipment accepted with header");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
