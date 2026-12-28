import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { build } from "../../src/driver/build.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { buildsNative, preparedPack } from "../poc/support.ts";
import { run } from "./program.ts";

type Files = Readonly<Record<string, string>>;

/** Programs whose functions are all ones that the frontend supports. */
const MODULES = {
	"closures and loops": {
		"main.js": `import { counted, parity, picked, reached, rounds, total } from "./closures.js";
const pushed = [];
console.log(total(200));
console.log(parity(7), parity(10));
console.log(counted((next, last) => [next(), next(), last(), next(), last()].join()));
rounds((read, change) => pushed.push([read, change]), 3);
for (const [read, change] of pushed) console.log(read(), change(), read());
console.log(picked({ list: [4, 5], name: "a" }, 1), picked(undefined, 1), picked({ list: [] }, 0));
try { reached(false) } catch (error) { console.log(String(error)) }
console.log(reached(true));
`,
		"closures.js": `export function total(count) {
	const add = (rest, sum) => (rest === 0 ? sum : add(rest - 1, sum + rest));
	return add(count, 0);
}
export function parity(count) {
	return isEven(count) ? "even" : "odd";
	function isEven(rest) { return rest === 0 || isOdd(rest - 1) }
	function isOdd(rest) { return rest !== 0 && isEven(rest - 1) }
}
export function counted(use) {
	let count = 0;
	return use(() => ++count, function () { return count });
}
export function rounds(push, count) {
	for (let round = 0; round < count; round++) {
		const start = round * 10;
		push(() => start + round, () => (round += 5));
	}
}
export function picked(from, at) {
	const item = from?.list[at] ?? "none";
	from &&= from.name ||= "unnamed";
	return item + " of " + from;
}
export function reached(isLate) {
	const read = () => value;
	if (!isLate) return read();
	let value = "set";
	value += " later";
	return read();
}
`,
	},
	"names of the module around them": {
		"main.js": `import * as path from "node:path";
import { double, LIMIT } from "./shared.js";
const first = 3;
let changes = 0, names = "";
class Point { constructor(x) { this.x = x } }
function changed(by) { changes += by; return () => changes++ + LIMIT }
function named(name) { names = names + path.basename(name) + ";"; return names }
function made(x) { return new Point(double(x) + first).x }
function largest(a, b) { return Math.max(Number(a), b, LIMIT) + String(missing(a)) }
function missing(name) { return typeof notDeclared + typeof name }
const next = changed(2);
console.log(next(), next(), changes);
console.log(named("/a/b.js"), named("/c/d.js"));
console.log(made(4), largest("50", 7), largest(1n, 2));
`,
		"shared.js": `export const LIMIT = 40;
export function double(x) { return x * 2 }
`,
	},
} as const satisfies Readonly<Record<string, Files>>;

const FAILING = {
	"main.js": `import { run } from "./run.js";
console.log("before");
run({ inner: { start: 1 } });
`,
	"run.js": `export function run(options) {
	const start = () => {
		console.log(options.inner.start);
		return options.inner.start(1);
	};
	start();
}
`,
} as const satisfies Files;

const SCRIPT = {
	"main.js": `var kept = 1;
function quoted(x) { return "this is " + x }
function declared(x) { made = x; var before = typeof made; return before + delete made + typeof made + delete kept }
function shared(a, a) { var add = function (b) { a = a + b; return a }; add(1); return add(2) + a }
function nested(x) { return (function inner(y) { inner = y; return typeof inner })(x) }
console.log(quoted(1), declared(2), kept, shared(3, 4), nested(5));
`,
} as const satisfies Files;

describe.skipIf(!buildsNative).each(["portable", "native"] as const)(
	"%s builds preserve program output",
	(product) => {
		let pack: string;
		beforeAll(() => {
			pack = preparedPack();
		}, 20 * 60_000);

		async function runProgram(files: Files, script = false) {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "mal-program-output-")));
			try {
				writeFileSync(join(root, "package.json"), '{"type":"module"}');
				for (const [name, text] of Object.entries(files))
					writeFileSync(join(root, name), text);
				const entry = join(root, "main.js");
				const output = join(root, "program");
				const runners = product === "portable" ? prepareRunner(pack) : undefined;
				await build({
					entry,
					output,
					product,
					pack,
					store: join(root, "store"),
					persistence: "off",
					schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
					...(script ? { scriptGoals: { [entry]: "sloppy" as const } } : {}),
					...(runners === undefined
						? {}
						: {
								primordials: runners.mutablePrimordials ? "mutable" : "locked",
								realms: runners.realms,
							}),
				});
				const compiled =
					runners === undefined
						? run(output)
						: run(runnerForImage(runners, readFileSync(output)), [output]);
				return { compiled, node: script ? undefined : run(process.execPath, [entry]) };
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}

		test.for(Object.entries(MODULES))("%s", async ([, files]) => {
			const { compiled, node } = await runProgram(files);
			expect(node?.status).toBe(0);
			expect(compiled.status).toBe(0);
			expect(compiled.stdout).toBe(node?.stdout);
		});

		test("an uncaught call error preserves its output and source location", async () => {
			const { compiled, node } = await runProgram(FAILING);
			expect(compiled.status).toBe(node?.status);
			expect(compiled.stdout).toBe(node?.stdout);
			expect(compiled.stderr).toContain("options.inner.start is not a function");
			expect(compiled.stderr).toContain("run.js:4:24");
		});

		test("a sloppy script preserves globals and mapped parameters", async () => {
			const { compiled } = await runProgram(SCRIPT, true);
			expect(compiled.status).toBe(0);
			expect(compiled.stdout).toBe("this is 1 numbertrueundefinedfalse 1 14 function\n");
		});

		test("a created require loads a file relative to its base", async () => {
			const { compiled, node } = await runProgram({
				"main.js": `import { createRequire } from "node:module";
function f() { const load = createRequire(import.meta.url); return load("./target.cjs") + 1 }
console.log(f());
`,
				"target.cjs": "module.exports = 41;",
			});
			expect(compiled.status).toBe(0);
			expect(compiled.stdout).toBe(node?.stdout);
			expect(compiled.stdout).toBe("42\n");
		});
	},
);
