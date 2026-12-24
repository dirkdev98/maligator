const assert = require("node:assert/strict");
const { mkdtemp, mkdir, writeFile, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { ESLint } = require("eslint");

const files = {
  "inventory.js": [
    "export function receive(logger, sku) {",
    '  console.log("received", sku);',
    '  audit({ action: "receive", sku });',
    "}",
  ],
  "inventory.test.js": [
    "export function fixture() {",
    '  console.log("packing fixture");',
    "}",
  ],
  "handoff.js": [
    "export function handoff(logger, amount) {",
    '  console.log("handoff", amount);',
    "  audit({ amount });",
    "  audit({ action: '', amount });",
    "}",
  ],
  "diagnostics.js": [
    "export function capture() {",
    '  console.log("diagnostic");',
    "}",
  ],
  "broken.js": ["export function malformed( {"],
};

async function stage(workspace) {
  const extensionDir = join(workspace, "extensions");
  await mkdir(extensionDir);
  const policy = await readFile(join(__dirname, "policy.cjs"));
  await writeFile(join(extensionDir, "policy.cjs"), policy);
  await writeFile(join(workspace, "eslint.config.cjs"), `
const policy = require("./extensions/policy.cjs");
module.exports = [
  { ignores: ["**/*.test.js"] },
  {
    files: ["**/*.js"],
    plugins: { depot: policy },
    rules: { "depot/use-logger": "warn", "depot/action-required": "error" },
  },
];
`);
  for (const [filename, source] of Object.entries(files)) {
    await writeFile(join(workspace, filename), source.join("\n") + "\n");
  }
}

function inspect(filename, result) {
  console.log("linted", filename, "errors", result.errorCount, "warnings", result.warningCount);
  for (const message of result.messages) {
    const severity = message.severity === 2 ? "error" : "warning";
    const rule = message.ruleId ?? (message.fatal ? "parser" : "ignored");
    const location = message.line === undefined ? "" : `line ${message.line}`;
    console.log(severity, rule, location, message.message);
  }
  if (result.output) {
    const changes = result.output.split("\n").filter((line) => /logger\.info/.test(line));
    for (const changed of changes) console.log("rewritten", changed.trim());
  }
}

async function lint(workspace, fix, expected) {
  const engine = new ESLint({ cwd: workspace, fix });
  console.log(fix ? "autofix" : "check only");
  for (const [filename, errors, warnings, fixes] of expected) {
    const [result] = await engine.lintFiles([filename]);
    assert.deepEqual([result.errorCount, result.warningCount, result.fixableWarningCount], [
      errors, warnings, fixes,
    ]);
    inspect(filename, result);
    if (fix && result.output) await ESLint.outputFixes([result]);
  }
}

async function exercise(workspace) {
  await lint(workspace, false, [
    ["inventory.js", 0, 1, 1],
    ["handoff.js", 2, 1, 1],
    ["diagnostics.js", 0, 1, 0],
    ["inventory.test.js", 0, 1, 0],
    ["broken.js", 1, 0, 0],
  ]);
  console.log("verified policy and parser failures");
  await lint(workspace, true, [
    ["inventory.js", 0, 0, 0],
    ["handoff.js", 2, 0, 0],
    ["diagnostics.js", 0, 1, 0],
  ]);
  assert.match(await readFile(join(workspace, "inventory.js"), "utf8"), /logger\.info\("received"/);
  assert.match(await readFile(join(workspace, "diagnostics.js"), "utf8"), /console\.log\("diagnostic"/);
  console.log("autofix persisted");
  const engine = new ESLint({ cwd: workspace });
  const [clean] = await engine.lintFiles(["inventory.js"]);
  assert.equal(clean.messages.length, 0);
  console.log("inventory clean on recheck");
  const ignored = await engine.isPathIgnored("inventory.test.js");
  assert(ignored);
  console.log("test fixture excluded");
}

async function main() {
  const workspace = await mkdtemp(join(tmpdir(), "depot-lint-"));
  try {
    await stage(workspace);
    await exercise(workspace);
  } finally {
    await rm(workspace, { force: true, recursive: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
