const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const Handlebars = require("handlebars");
const nodemailer = require("nodemailer");
const sanitize = require("sanitize-html");
const { z } = require("zod");

const submission = z.object({
  email: z.email(),
  customer: z.string().trim().min(1),
  method: z.enum(["delivery", "pickup"]),
  note: z.string().max(200).default(""),
  items: z.array(z.object({
    label: z.string().min(1),
    quantity: z.number().int().positive(),
    unitCents: z.number().int().nonnegative(),
  })).min(1),
}).strict();

const fixedDate = new Date("2031-02-14T12:00:00Z");
const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const subject = {
  pickup: "Your workshop order is ready",
  delivery: "Your workshop order has shipped",
};

async function templates() {
  const renderer = Handlebars.create();
  const names = ["receipt.txt", "receipt.html", "items.html"];
  const sources = await Promise.all(names.map((name) => readFile(join(__dirname, "templates", name), "utf8")));
  renderer.registerPartial("items", sources[2]);
  return {
    text: renderer.compile(sources[0], { noEscape: true, strict: true }),
    html: renderer.compile(sources[1], { strict: true }),
  };
}

function mailView(order) {
  const items = order.items.map((item) => ({
    ...item,
    total: money.format(item.quantity * item.unitCents / 100),
  }));
  const total = order.items.reduce((sum, item) => sum + item.quantity * item.unitCents, 0);
  const htmlNote = sanitize(order.note, {
    allowedTags: ["strong", "em"],
    allowedAttributes: {},
  });
  const textNote = sanitize(order.note, { allowedTags: [], allowedAttributes: {} });
  return {
    customer: order.customer,
    items,
    heading: subject[order.method],
    pickup: order.method === "pickup",
    textNote,
    htmlNote,
    total: money.format(total / 100),
  };
}

async function makeMailer() {
  const render = await templates();
  const transport = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: "unix",
  });
  return async function send(input) {
    const result = submission.safeParse(input);
    if (!result.success) {
      return { error: "invalid " + result.error.issues[0].path[0] };
    }
    const order = result.data;
    const view = mailView(order);
    const text = render.text(view).trim();
    const html = render.html(view).trim();
    const preview = await transport.sendMail({
      from: { name: "Hill Workshop", address: "orders@workshop.example" },
      to: { name: order.customer, address: order.email },
      subject: view.heading,
      text,
      html,
      date: fixedDate,
      messageId: "<preview@workshop.example>",
      textEncoding: "base64",
    });
    return { text, html, mime: preview.message.toString(), envelope: preview.envelope };
  };
}

function inspect(label, rendered, { delivery, total, note }) {
  assert.deepEqual(rendered.envelope, {
    from: "orders@workshop.example",
    to: [delivery],
  });
  assert.match(rendered.mime, /Content-Type: multipart\/alternative/);
  assert.match(rendered.mime, /Content-Type: text\/plain; charset=utf-8/);
  assert.match(rendered.mime, /Content-Type: text\/html; charset=utf-8/);
  assert(rendered.text.includes("Total: " + total));
  assert(rendered.html.includes("<strong>" + total + "</strong>"));
  if (note) assert(rendered.html.includes(note));
  console.log("preview", label);
  console.log("recipient", rendered.envelope.to.join(","));
  console.log("format", "multipart/alternative");
  for (const line of rendered.text.split("\n").filter(Boolean)) console.log("text", line);
  for (const line of rendered.html.split("\n").filter(Boolean)) console.log("html", line.trim());
}

async function main() {
  const send = await makeMailer();
  const order = {
    email: "rory@example.invalid",
    customer: "Rory & Sam",
    method: "pickup",
    note: "<strong>Bring this note</strong><script>hidden</script>",
    items: [
      { label: "Handle <short>", quantity: 2, unitCents: 375 },
      { label: "Cup washer", quantity: 3, unitCents: 40 },
    ],
  };

  const invalid = await send({ ...order, email: "rory at the workshop" });
  assert.deepEqual(invalid, { error: "invalid email" });
  console.log("preview rejected", invalid.error);
  const empty = await send({ ...order, items: [] });
  assert.deepEqual(empty, { error: "invalid items" });
  console.log("preview rejected", empty.error);
  const pickup = await send(order);
  assert(pickup.html.includes("Rory &amp; Sam"));
  assert(pickup.html.includes("Handle &lt;short&gt;"));
  assert(!pickup.html.includes("<script>"));
  assert(!pickup.text.includes("hidden"));
  inspect("pickup", pickup, {
    delivery: order.email,
    total: "£8.70",
    note: "<strong>Bring this note</strong>",
  });
  const parcel = await send({
    ...order,
    email: "tess@example.invalid",
    customer: "Tess",
    method: "delivery",
    note: "",
    items: [{ label: "Shelf support", quantity: 1, unitCents: 4200 }],
  });
  assert(!parcel.text.includes("Bring this note"));
  inspect("delivery", parcel, {
    delivery: "tess@example.invalid",
    total: "£42.00",
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
