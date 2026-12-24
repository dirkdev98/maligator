import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Command, InvalidArgumentError } from "commander";
import { Chalk } from "chalk";
import { readNotes } from "./notes.mjs";

const color = new Chalk({ level: 0 });

async function installPlugins(workspace, program, output) {
  const plugins = join(workspace, "plugins");
  const candidates = (await readdir(plugins, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".plugin.mjs"))
    .map((entry) => entry.name).sort();
  for (const filename of candidates) {
    try {
      const { name, register } = await import(pathToFileURL(join(plugins, filename)).href);
      if (typeof name !== "string" || typeof register !== "function") {
        throw new TypeError("plugin must export a name and a registration function");
      }
      register(program, {
        readNotes: () => readNotes(workspace),
        output,
        writeReport: async (filename, data) => {
          if (basename(filename) !== filename || filename === "." || filename === "..") {
            throw new InvalidArgumentError("report filename required");
          }
          await writeFile(join(workspace, filename), data);
        },
      });
      output(color.green("loaded"), name);
    } catch (error) {
      if (error instanceof TypeError) {
        output(color.yellow("ignored"), error.message);
        continue;
      }
      throw error;
    }
  }
}

async function createCli(workspace, output) {
  const program = new Command();
  program.name("ship").description("Prepare release notes").exitOverride();
  program.configureOutput({
    writeOut: (text) => output(text.trim()),
    writeErr: () => {},
  });
  program.command("show").description("Show release notes")
    .option("--group <name>", "Show notes from one group")
    .action(async ({ group }) => {
      const notes = await readNotes(workspace);
      const selected = group ? notes.filter((note) => note.group === group) : notes;
      for (const note of selected) output(note.group, note.text);
      output("shown", selected.length);
    });
  await installPlugins(workspace, program, output);
  return program;
}

async function run(workspace, args) {
  const records = [];
  const output = (...fields) => records.push(fields.join(" "));
  const program = await createCli(workspace, output);
  try {
    await program.parseAsync(args, { from: "user" });
  } catch (error) {
    if (typeof error.code !== "string" || !error.code.startsWith("commander.")) throw error;
    output("command failed", error.message);
  }
  return records;
}

async function stage(workspace) {
  await mkdir(join(workspace, "plugins"));
  await writeFile(join(workspace, "release.json"), JSON.stringify([
    { group: "fixed", text: "Keep draft filters" },
    { group: "added", text: "Export team settings" },
    { group: "fixed", text: "Restore keyboard focus" },
  ]));
  for (const filename of ["summary.plugin.mjs", "export.plugin.mjs", "broken.plugin.mjs", "format.mjs"]) {
    const source = await readFile(new URL("./plugins/" + filename, import.meta.url));
    await writeFile(join(workspace, "plugins", filename), source);
  }
}

const loaded = [
  "ignored plugin must export a name and a registration function",
  "loaded export",
  "loaded summary",
];

async function expect(workspace, command, expected) {
  const actual = await run(workspace, command);
  assert.deepEqual(actual, [...loaded, ...expected]);
  console.log("ship", command.join(" "));
  for (const line of actual) console.log(line);
}

const workspace = await mkdtemp(join(tmpdir(), "ship-"));
try {
  await stage(workspace);
  await expect(workspace, ["show"], [
    "fixed Keep draft filters",
    "added Export team settings",
    "fixed Restore keyboard focus",
    "shown 3",
  ]);
  await expect(workspace, ["show", "--group", "fixed"], [
    "fixed Keep draft filters",
    "fixed Restore keyboard focus",
    "shown 2",
  ]);
  await expect(workspace, ["summary", "--minimum", "2"], ["fixed: 2"]);
  await expect(workspace, ["summary", "--minimum", "bad"], [
    "command failed error: option '--minimum <count>' argument 'bad' is invalid. minimum must be a positive whole number",
  ]);
  await expect(workspace, ["export", "release.md"], ["exported 3"]);
  const report = await readFile(join(workspace, "release.md"), "utf8");
  assert.equal(report, "# Release notes\n\n- [fixed] Keep draft filters\n- [added] Export team settings\n- [fixed] Restore keyboard focus\n");
  console.log(report.trim());
} finally {
  await rm(workspace, { force: true, recursive: true });
}
