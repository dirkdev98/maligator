import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const directory = mkdtempSync(path.join(tmpdir(), "mal-entry-order-"));
const source = readFileSync("tests/local/node-entry-order/schedule.js", "utf8");
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// Timers and immediates may interleave, but both follow the checkpoint and each
// queue preserves the order in which the entry and its continuation registered work.
function checkpoints(output: string) {
	const events = output.trim().split("\n");
	return {
		order: events.map((event) => (/ (timer|immediate)$/.test(event) ? "task" : event)),
		timers: events.filter((event) => event.endsWith(" timer")),
		immediates: events.filter((event) => event.endsWith(" immediate")),
	};
}

it.each([
	{ name: "mjs", extension: "mjs", packageType: undefined, topLevelAwait: true },
	{ name: "cjs", extension: "cjs", packageType: "module", topLevelAwait: false },
	{ name: "module-js", extension: "js", packageType: "module", topLevelAwait: false },
	{ name: "await-js", extension: "js", packageType: "module", topLevelAwait: true },
	{ name: "default-js", extension: "js", packageType: undefined, topLevelAwait: false },
])(
	"$name preserves Node's entry and await checkpoints",
	({ name, extension, packageType, topLevelAwait }) => {
		const root = path.join(directory, name);
		mkdirSync(root);
		writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: packageType }));
		const fixture = path.join(root, `entry.${extension}`);
		const continuation = 'await 0; schedule("resumed");';
		writeFileSync(
			fixture,
			source + (topLevelAwait ? continuation : `(async () => { ${continuation} })();`),
		);
		const expected = checkpoints(nodeReferenceOutput([fixture]));
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name,
			outDir: root,
			mainFile: HOST_MAIN,
			evalEnabled: false,
			realmsEnabled: false,
		});
		for (const backend of ["compiled", "interpreted"] as const) {
			expect.soft(checkpoints(runToStdout(pair[backend])), backend).toEqual(expected);
		}
	},
);

it.each(["dependency", "entry"])(
	"evaluates linked images in Node's order with top-level await in the %s",
	(suspends) => {
		const root = path.join(directory, `linked-${suspends}`);
		const dependency = path.join(root, "node_modules", "entry-dependency");
		mkdirSync(dependency, { recursive: true });
		writeFileSync(path.join(dependency, "package.json"), '{"exports":"./index.mjs"}');
		writeFileSync(
			path.join(dependency, "index.mjs"),
			`console.log("dependency");
queueMicrotask(() => console.log("microtask"));
process.nextTick(() => console.log("tick"));
${suspends === "dependency" ? 'await 0; console.log("resumed");' : ""}
`,
		);
		writeFileSync(path.join(root, "sibling.mjs"), 'console.log("sibling");\n');
		writeFileSync(
			path.join(root, "entry.mjs"),
			`import "entry-dependency";
import "./sibling.mjs";
console.log("entry");
${suspends === "entry" ? 'await 0; console.log("resumed");' : ""}
`,
		);
		const config = "maligator.build.mjs";
		writeFileSync(
			path.join(root, config),
			"export default { engine: { eval: false, realms: false } };",
		);
		const cli = path.resolve(import.meta.dirname, "../../src/index.ts");
		const options = { cwd: root, encoding: "utf8" as const, timeout: 300_000 };
		const expected = execFileSync(process.execPath, ["entry.mjs"], options);
		const args = ["entry.mjs", "--config", config];
		expect(execFileSync(process.execPath, [cli, "run", ...args], options)).toBe(expected);
		const binary = execFileSync(
			process.execPath,
			[cli, "build", ...args],
			options,
		).trim();
		expect(execFileSync(binary, [], options)).toBe(expected);
	},
);
