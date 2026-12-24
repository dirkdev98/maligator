import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import postcss from "postcss";
import nesting from "postcss-nesting";
import autoprefixer from "autoprefixer";

function themeTokens(tokens) {
  return {
    postcssPlugin: "theme-tokens",
    Declaration(decl, { result }) {
      decl.value = decl.value.replace(/theme\(([a-z-]+)\)/g, (original, name) => {
        if (Object.hasOwn(tokens, name)) return tokens[name];
        decl.warn(result, `unknown theme token ${name}`);
        return original;
      });
    },
  };
}

async function build(source, output, tokens) {
  const pipeline = postcss([
    themeTokens(tokens),
    nesting(),
    autoprefixer({ overrideBrowserslist: ["Safari 12", "Firefox ESR"] }),
  ]);
  const inputs = (await readdir(source)).filter((name) => name.endsWith(".css")).sort();
  const assets = [];
  const problems = [];
  for (const name of inputs) {
    const from = join(source, name);
    const to = join(output, name);
    try {
      const result = await pipeline.process(await readFile(from, "utf8"), {
        from,
        to,
        map: { inline: false, annotation: false },
      });
      for (const warning of result.warnings()) {
        problems.push({ name, kind: "warning", text: warning.text });
      }
      if (result.warnings().length) continue;
      assets.push({ from, to, result });
    } catch (error) {
      if (error.name !== "CssSyntaxError") throw error;
      problems.push({ name, kind: "syntax", text: error.reason });
    }
  }
  if (problems.length) return { problems, files: [] };
  await mkdir(output, { recursive: true });
  for (const { from, to, result } of assets) {
    assert(result.map);
    const temporary = to + ".next";
    await writeFile(temporary, result.css);
    await rename(temporary, to);
    const map = result.map.toJSON();
    assert.equal(map.version, 3);
    await writeFile(to + ".map", JSON.stringify({ ...map, sources: [basename(from)] }));
  }
  return { problems: [], files: assets.map(({ to }) => basename(to)) };
}

async function createStyles(source) {
  await writeFile(join(source, "components.css"), `
.card {
  padding: theme(space);
  user-select: none;
  & .title {
    color: theme(ink);
  }
}
.button {
  appearance: none;
  &.primary {
    background: theme(accent);
  }
}
`.trimStart());
  await writeFile(join(source, "shell.css"), `
.layout {
  display: grid;
  gap: theme(space);
  & .masthead {
    position: sticky;
    top: 0;
  }
}
@media (min-width: 40em) {
  .layout {
    grid-template-columns: 1fr 2fr;
  }
}
`.trimStart());
}

function inspectCss(css) {
  const root = postcss.parse(css);
  root.walkRules((rule) => {
    const properties = [];
    rule.each((node) => {
      if (node.type === "decl") properties.push(node.prop + "=" + node.value);
    });
    console.log("rule", rule.selector, properties.join(" "));
  });
  root.walkAtRules("media", (rule) => {
    console.log("media", rule.params);
  });
}

async function inspectOutput(directory, files) {
  for (const filename of files) {
    const css = await readFile(join(directory, filename), "utf8");
    console.log("asset", filename);
    inspectCss(css);
    const map = JSON.parse(await readFile(join(directory, filename + ".map"), "utf8"));
    assert.deepEqual(map.sources, [filename]);
    assert(map.mappings.length > 0);
    console.log("mapped", map.sources.join(","));
  }
}

const directory = await mkdtemp(join(tmpdir(), "theme-build-"));
try {
  const source = join(directory, "styles");
  const output = join(directory, "dist");
  const tokens = { space: "0.75rem", ink: "#172331", accent: "#498d88" };
  await mkdir(source);
  await createStyles(source);
  const first = await build(source, output, tokens);
  assert.deepEqual(first, { problems: [], files: ["components.css", "shell.css"] });
  console.log("initial assets", first.files.length);
  const initial = await readFile(join(output, "components.css"), "utf8");
  assert.match(initial, /-webkit-user-select: none/);
  assert.match(initial, /\.card \.title/);
  await inspectOutput(output, first.files);

  const broken = join(source, "broken.css");
  await writeFile(broken, ".notice { color: red;");
  await writeFile(join(source, "extras.css"), ".badge { color: theme(banner); }");
  const rejected = await build(source, output, tokens);
  assert.deepEqual(rejected.problems, [
    { name: "broken.css", kind: "syntax", text: "Unclosed block" },
    { name: "extras.css", kind: "warning", text: "unknown theme token banner" },
  ]);
  for (const { name, kind, text } of rejected.problems) console.log(kind, name, text);
  assert.deepEqual(rejected.files, []);
  assert.equal(await readFile(join(output, "components.css"), "utf8"), initial);
  console.log("previous stylesheet retained");

  await rm(broken);
  const updated = await build(source, output, { ...tokens, banner: "#d9a65a" });
  assert.deepEqual(updated, { problems: [], files: ["components.css", "extras.css", "shell.css"] });
  const extra = await readFile(join(output, "extras.css"), "utf8");
  assert.match(extra, /color: #d9a65a/);
  console.log("rebuilt assets", updated.files.length);
  console.log("new stylesheet");
  inspectCss(extra);
  console.log("final files", (await readdir(output)).sort().join(","));
} finally {
  await rm(directory, { recursive: true, force: true });
}
