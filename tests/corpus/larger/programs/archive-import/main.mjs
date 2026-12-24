import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { z } from "zod";

const manifest = z.object({
  title: z.string().min(1),
  documents: z.array(z.object({
    name: z.string().min(1),
    words: z.number().int().nonnegative(),
  })).min(1),
}).strict();

const maxDocumentBytes = 1024;
const maximumEntries = 8;
const allowedDocument = /^notes\/[a-z][a-z-]+\.md$/;

function bundle(title, documents, extras = {}) {
  const records = [];
  const files = Object.create(null);
  for (const [name, text] of Object.entries(documents)) {
    files[name] = strToU8(text);
    records.push({ name, words: words(text) });
  }
  files["index.json"] = strToU8(JSON.stringify({ title, documents: records }));
  for (const [name, text] of Object.entries(extras)) files[name] = strToU8(text);
  return zipSync(files, { level: 6, mtime: new Date("2030-01-01T12:00:00Z") });
}

function words(text) {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

function readArchive(bytes) {
  const seen = new Set();
  const files = unzipSync(bytes, {
    filter(entry) {
      if (seen.has(entry.name)) throw new Error("duplicate archive member");
      seen.add(entry.name);
      if (seen.size > maximumEntries) throw new Error("too many archive members");
      if (entry.name !== "index.json" && !allowedDocument.test(entry.name)) {
        throw new Error("invalid document path");
      }
      if (entry.originalSize > maxDocumentBytes) throw new Error("document exceeds import limit");
      return true;
    },
  });
  if (!Object.hasOwn(files, "index.json")) throw new Error("index missing");
  const result = manifest.safeParse(JSON.parse(strFromU8(files["index.json"])));
  if (!result.success) throw new Error("invalid index");
  const documents = new Map();
  for (const row of result.data.documents) {
    if (!allowedDocument.test(row.name)) throw new Error("invalid document path");
    if (documents.has(row.name)) throw new Error("duplicate index entry");
    if (!Object.hasOwn(files, row.name)) throw new Error("listed document missing");
    const text = strFromU8(files[row.name]);
    if (words(text) !== row.words) throw new Error("word count mismatch");
    documents.set(row.name, text);
  }
  if (documents.size + 1 !== Object.keys(files).length) throw new Error("document absent from index");
  return { title: result.data.title, documents };
}

async function install(bytes, root, slug) {
  const archive = readArchive(bytes);
  const staging = await mkdtemp(join(root, "import-"));
  const destination = join(root, slug);
  try {
    for (const [name, text] of archive.documents) {
      const file = join(staging, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, text, { flag: "wx" });
    }
    await writeFile(join(staging, "title.txt"), archive.title + "\n");
    await rename(staging, destination);
    return { title: archive.title, names: [...archive.documents.keys()] };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function list(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

async function reject(bytes, root, reason) {
  const before = await list(root);
  await assert.rejects(install(bytes, root, "staging"), (error) => error.message === reason);
  assert.deepEqual(await list(root), before);
  console.log("rejected", reason);
  console.log("previous collection intact");
}

const fixtures = {
  "notes/harbor.md": "# Harbor\n\nCheck the west stairs.",
  "notes/tide.md": "# Tide\n\nBring a lamp.",
};

const root = await mkdtemp(join(tmpdir(), "field-archive-"));
try {
  const newspaper = bundle("Harbor visits", fixtures);
  const report = await install(newspaper, root, "harbor");
  assert.deepEqual(report, { title: "Harbor visits", names: ["notes/harbor.md", "notes/tide.md"] });
  console.log("installed", report.title);
  for (const name of report.names) {
    const actual = await readFile(join(root, "harbor", name), "utf8");
    assert.equal(actual, fixtures[name]);
    console.log("document", basename(name), words(actual), "words");
    for (const line of actual.split("\n").filter(Boolean)) console.log(line);
  }
  await reject(bundle("Absent", fixtures, { "../other.txt": "unexpected" }), root, "invalid document path");
  await reject(bundle("Large", { "notes/large.md": "paper ".repeat(200) }), root, "document exceeds import limit");
  await reject(bundle("Extra", fixtures, { "notes/extra.md": "unlisted" }), root, "document absent from index");
  await reject(bundle("Missing", fixtures, {
    "index.json": JSON.stringify({ title: "Missing", documents: [{ name: "notes/absent.md", words: 1 }] }),
  }), root, "listed document missing");
  await reject(bundle("Count", fixtures, {
    "index.json": JSON.stringify({ title: "Count", documents: [{ name: "notes/harbor.md", words: 19 }] }),
  }), root, "word count mismatch");
  const absentIndex = zipSync({ "notes/harbor.md": strToU8("Placeholder") });
  await reject(absentIndex, root, "index missing");
  const tooMany = Object.fromEntries(
    ["oak", "lime", "birch", "maple", "holly", "yew", "ash", "alder"]
      .map((name) => [`notes/${name}.md`, "Field note"]),
  );
  await reject(bundle("Too many", tooMany), root, "too many archive members");
  const title = await readFile(join(root, "harbor", "title.txt"), "utf8");
  assert.equal(title.trim(), report.title);
  console.log("verified installed title", title.trim());
  const spring = await install(bundle("Spring visit", { "notes/walk.md": "Start at the pier." }), root, "spring");
  assert.deepEqual(spring.names, ["notes/walk.md"]);
  console.log("installed", spring.title);
  const final = await list(root);
  assert.deepEqual(final, [
    "harbor/notes/harbor.md",
    "harbor/notes/tide.md",
    "harbor/title.txt",
    "spring/notes/walk.md",
    "spring/title.txt",
  ]);
  console.log("collections", (await readdir(root)).sort().join(","));
  console.log("documents and titles", final.length);
} finally {
  await rm(root, { force: true, recursive: true });
}
