import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import sanitize from "sanitize-html";
import { z } from "zod";

const parser = new XMLParser({
  trimValues: true,
  parseTagValue: false,
  isArray: (name, path) => path === "rss.channel.item",
});
const item = z.object({
  title: z.string().min(1),
  link: z.string().url(),
  pubDate: z.string().min(1),
  description: z.string().default(""),
});

function fixtureItem(title, slug, day, description) {
  return `<item><title>${title}</title><link>https://field.example/${slug}</link>
    <pubDate>2034-02-${day}T08:00:00Z</pubDate><description><![CDATA[${description}]]></description></item>`;
}

function fixtureFeed(source, items) {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>${source}</title>${items.join("")}</channel></rss>`;
}

const responses = new Map([
  ["/parks", fixtureFeed("Park Desk", [
    fixtureItem("Pond reopened", "pond-reopened", "09", "The <strong>east entrance</strong> is open."),
    fixtureItem("New ridge signs", "ridge-signs", "07", "Follow the blue marks."),
    "<item><title>Incomplete entry</title></item>",
  ])],
  ["/water", fixtureFeed("Water Desk", [
    fixtureItem("Boat checks", "boat-checks", "10", "<script>discard this</script>Wear a vest."),
    fixtureItem("Pond reopened", "pond-reopened", "09", "Cross-posted."),
    fixtureItem("Old notice", "old-notice", "02", "Archive only."),
  ])],
  ["/broken", "<rss><channel>"],
  ["/weather", fixtureFeed("Weather Desk", [])],
  ["/unnamed", "<rss><channel><item><title>A bulletin</title></item></channel></rss>"],
]);

async function readFeed(address, source) {
  const response = await fetch(new URL(source, address), {
    headers: { accept: "application/rss+xml" },
  });
  if (!response.ok) return { source, error: "HTTP " + response.status };
  const xml = await response.text();
  if (XMLValidator.validate(xml) !== true) return { source, error: "malformed XML" };
  const channel = parser.parse(xml).rss?.channel;
  if (!channel || typeof channel.title !== "string") return { source, error: "channel metadata missing" };
  const articles = [];
  let rejected = 0;
  for (const raw of channel.item ?? []) {
    const result = item.safeParse(raw);
    if (!result.success) {
      rejected++;
      continue;
    }
    const value = result.data;
    const published = Date.parse(value.pubDate);
    if (Number.isNaN(published) || new URL(value.link).protocol !== "https:") {
      rejected++;
      continue;
    }
    const summary = sanitize(value.description, { allowedTags: [], allowedAttributes: {} }).trim();
    articles.push({ title: value.title, link: value.link, published, summary, feed: channel.title });
  }
  return { source, feed: channel.title, articles, rejected };
}

async function digest(origin, paths, cutoff) {
  const sources = await Promise.all(paths.map((path) => readFeed(origin, path)));
  const seen = new Set();
  const digest = [];
  for (const report of sources) {
    if (report.error) {
      console.log("feed refused", report.source.slice(1), report.error);
      continue;
    }
    console.log("feed", report.feed, "accepted", report.articles.length);
    console.log("feed", report.feed, "invalid items", report.rejected);
    for (const article of report.articles) {
      if (article.published < cutoff) {
        console.log("archived", article.title);
        continue;
      }
      if (seen.has(article.link)) {
        console.log("duplicate ignored", article.title);
        continue;
      }
      seen.add(article.link);
      digest.push(article);
    }
  }
  return digest.sort((a, b) => b.published - a.published || a.title.localeCompare(b.title, "en"));
}

async function start() {
  const server = createServer((request, response) => {
    const feed = responses.get(request.url);
    if (!feed) return response.writeHead(404).end();
    if (request.headers.accept !== "application/rss+xml") return response.writeHead(406).end();
    response.writeHead(200, { "content-type": "application/rss+xml" }).end(feed);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function print(articles) {
  const dates = new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "long", timeZone: "UTC",
  });
  console.log("Field bulletin", articles.length, "stories");
  for (const article of articles) {
    console.log("headline", article.title);
    console.log("published", dates.format(article.published));
    console.log("source", article.feed);
    console.log("summary", article.summary);
  }
}

const server = await start();
try {
  const articles = await digest(server.origin, ["/parks", "/water", "/missing", "/broken"], Date.parse("2034-02-06T00:00:00Z"));
  assert.deepEqual(articles.map(({ title }) => title), ["Boat checks", "Pond reopened", "New ridge signs"]);
  assert.equal(articles[0].summary, "Wear a vest.");
  assert.equal(articles[1].summary, "The east entrance is open.");
  print(articles);
  const empty = await digest(
    server.origin,
    ["/weather", "/missing", "/unnamed"],
    Date.parse("2034-02-11T00:00:00Z"),
  );
  assert.deepEqual(empty, []);
  console.log("no stories for second bulletin");
  const later = await digest(
    server.origin,
    ["/parks"],
    Date.parse("2034-02-11T00:00:00Z"),
  );
  assert.equal(later.length, 0);
  console.log("previously published stories excluded");
} finally {
  await server.close();
}
