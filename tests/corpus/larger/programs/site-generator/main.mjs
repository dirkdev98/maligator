import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import MarkdownIt from "markdown-it";
import { parse } from "yaml";
import { z } from "zod";

const markdown = new MarkdownIt({ html: false, linkify: true });
const header = z.object({
  title: z.string().min(1),
  slug: z.string().regex(/^[a-z]+(?:-[a-z]+)*$/),
  section: z.enum(["guides", "news"]),
  draft: z.boolean().default(false),
}).strict();

function sourceDocument(source) {
  const opening = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!opening) throw new Error("front matter required");
  const metadata = header.safeParse(parse(opening[1]));
  if (!metadata.success) throw new Error("invalid front matter");
  const content = source.slice(opening[0].length).trim();
  if (!content) throw new Error("page has no content");
  return { ...metadata.data, content };
}

function anchor(text) {
  return markdown.utils.escapeHtml(text);
}

function layout(title, main) {
  return [
    "<!doctype html>",
    '<html lang="en">',
    '<meta charset="utf-8">',
    "<title>" + anchor(title) + "</title>",
    '<nav><a href="/index.html">Field Notes</a></nav>',
    "<main>",
    main.trim(),
    "</main>",
    "</html>",
    "",
  ].join("\n");
}

function pageHtml(page) {
  const heading = "<h1>" + anchor(page.title) + "</h1>";
  return layout(page.title, heading + "\n" + markdown.render(page.content));
}

function indexHtml(pages) {
  const sections = new Map();
  for (const page of pages) {
    const entries = sections.get(page.section) ?? [];
    entries.push(page);
    sections.set(page.section, entries);
  }
  const main = ["<h1>Field Notes</h1>"];
  for (const [section, entries] of sections) {
    main.push("<h2>" + anchor(section) + "</h2>", "<ul>");
    for (const entry of entries) {
      main.push(`<li><a href="/${entry.slug}.html">${anchor(entry.title)}</a></li>`);
    }
    main.push("</ul>");
  }
  return layout("Field Notes", main.join("\n"));
}

async function generate(source, destination) {
  const pages = [];
  const problems = [];
  const names = new Set(["index"]);
  const files = (await readdir(source)).filter((file) => file.endsWith(".md")).sort();
  for (const filename of files) {
    try {
      const page = sourceDocument(await readFile(join(source, filename), "utf8"));
      if (page.draft) {
        console.log("draft omitted", filename);
        continue;
      }
      if (names.has(page.slug)) throw new Error("duplicate or reserved slug");
      names.add(page.slug);
      pages.push(page);
    } catch (error) {
      problems.push({ filename, reason: error.message });
    }
  }
  if (problems.length) return problems;
  await mkdir(destination, { recursive: true });
  for (const page of pages) {
    await writeFile(join(destination, page.slug + ".html"), pageHtml(page));
  }
  await writeFile(join(destination, "index.html"), indexHtml(pages));
  for (const name of await readdir(destination)) {
    if (name.endsWith(".html") && !names.has(name.slice(0, -5))) {
      await rm(join(destination, name));
      console.log("stale page removed", name);
    }
  }
  return [];
}

async function stage(source, filename, values, content) {
  const fields = Object.entries(values).map(([field, value]) => field + ": " + JSON.stringify(value));
  await writeFile(join(source, filename), ["---", ...fields, "---", content, ""].join("\n"));
}

async function inspect(destination, filename, snippets) {
  console.log("page", filename);
  const html = await readFile(join(destination, filename), "utf8");
  for (const snippet of snippets) {
    assert(html.includes(snippet), snippet);
    console.log(snippet.replace(/ href="[^"]+"/g, ""));
  }
  return html;
}

const directory = await mkdtemp(join(tmpdir(), "field-notes-"));
try {
  const source = join(directory, "notes");
  const destination = join(directory, "public");
  await mkdir(source);
  const guides = { title: "Trail & Tide", slug: "trail-and-tide", section: "guides" };
  const news = { title: "Workshop News", slug: "workshop-news", section: "news" };
  await stage(source, "guide.md", guides, "Use the **ridge** route.\n\n1. Pack water.\n2. Check the map.");
  await stage(source, "news.md", news, "See [the guide](/trail-and-tide.html).\n\n<em>Untrusted markup</em>");
  await stage(source, "preview.md", { ...news, title: "Preview", draft: true }, "Unpublished.");
  await stage(source, "incomplete.md", { title: "Incomplete" }, "Needs metadata.");
  assert.deepEqual(await generate(source, destination), [
    { filename: "incomplete.md", reason: "invalid front matter" },
  ]);
  console.log("incomplete.md rejected", "invalid front matter");
  await assert.rejects(readdir(destination), { code: "ENOENT" });
  console.log("no partial output");
  await rm(join(source, "incomplete.md"));
  assert.deepEqual(await generate(source, destination), []);
  const initial = (await readdir(destination)).sort();
  assert.deepEqual(initial, ["index.html", "trail-and-tide.html", "workshop-news.html"]);
  console.log("generated", initial.join(","));
  await inspect(destination, "index.html", [
    "<h2>guides</h2>",
    '<li><a href="/trail-and-tide.html">Trail &amp; Tide</a></li>',
    "<h2>news</h2>",
    '<li><a href="/workshop-news.html">Workshop News</a></li>',
  ]);
  await inspect(destination, "trail-and-tide.html", [
    "<h1>Trail &amp; Tide</h1>",
    "<p>Use the <strong>ridge</strong> route.</p>",
    "<li>Check the map.</li>",
  ]);
  await inspect(destination, "workshop-news.html", [
    '<p>See <a href="/trail-and-tide.html">the guide</a>.</p>',
    "<p>&lt;em&gt;Untrusted markup&lt;/em&gt;</p>",
  ]);
  await rm(join(source, "news.md"));
  assert.deepEqual(await generate(source, destination), []);
  const index = await readFile(join(destination, "index.html"), "utf8");
  assert(!index.includes("Workshop News"));
  console.log("index rebuilt with guides only");
  console.log("remaining", (await readdir(destination)).sort().join(","));
} finally {
  await rm(directory, { recursive: true, force: true });
}
