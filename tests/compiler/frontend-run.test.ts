import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseModule, parseScript } from "meriyah";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Header } from "../../src/compiler/frontend/hir.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { COMMONJS_WRAPPER } from "../../src/compiler/graph.ts";
import { buildsNative, preparedPack } from "../poc/support.ts";
import { declarationRunner } from "./declaration-runner.ts";
import type { ReplaceDeclaration } from "./declaration-runner.ts";
import { topLevelFunctions } from "./frontend-plans.ts";
import { candidateModule, controlModule, lowered, MODULE, SLOPPY } from "./frontend-testing.ts";

type Files = Readonly<Record<string, string>>;

/** Programs whose functions are all ones that the frontend supports. */
const MODULES = {
	"closures and loops": {
		"main.js": `import { counted, parity, picked, reached, rounds, total } from "./closures.js";
const pushed = [];
console.log(total(1_000_000));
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

interface Accepted {
	/** How many records are from the new frontend. */
	readonly count: () => number;
	/** The names of the functions with those, by module. */
	readonly names: ReadonlyMap<string, ReadonlyArray<string>>;
	readonly replace: ReplaceDeclaration;
}

/** Has the new frontend lower each function that it supports. */
function byCandidate(): Accepted {
	const names = new Map<string, Array<string>>();
	const modules = new Map<string, ReturnType<typeof controlModule>>();
	let replacedWrappers = 0;
	return {
		names,
		count: () => replacedWrappers + [...names.values()].flat().length,
		replace: (declaration, { text, options, inputs: { id, role } }) => {
			const { name, start, end, families } = declaration;
			const { ir, exported } = families.get(name)!;
			if (ir.kind !== "function") return declaration;
			const isModule = options.script === undefined && options.commonJS === undefined;
			const parseOptions = isModule
				? MODULE
				: { ...SLOPPY, strict: options.script === "strict" };
			if (name === COMMONJS_WRAPPER) {
				// The wrapper's parameters and placement come from the CommonJS module.
				const { declarations } = candidateModule(
					text,
					{ ...parseOptions, commonJS: true },
					{ control: options, id, role },
				);
				const wrapper = declarations.find((each) => each.name === COMMONJS_WRAPPER);
				if (wrapper === undefined) throw new Error(`Missing CommonJS wrapper for ${id}`);
				replacedWrappers++;
				return wrapper;
			}
			const program = parseProgram(text.slice(start, end), parseOptions);
			if (program instanceof Rejection) return declaration;
			let module = modules.get(id);
			if (module === undefined)
				modules.set(
					id,
					(module = controlModule(text, parseOptions, { control: options, id, role })),
				);
			const [written] = program.functions as [(typeof program.functions)[0]];
			names.set(id, [...(names.get(id) ?? []), name]);
			return {
				...declaration,
				end: start + written.body[Header.length]!,
				...lowered(written, program.names, start, module, exported),
			};
		},
	};
}

function functionsOf(
	files: Files,
	parse: typeof parseModule,
): Map<string, Array<string>> {
	return new Map(
		Object.entries(files).flatMap(([file, text]) => {
			const functions = [...topLevelFunctions(parse(text, { ranges: true })).values()];
			const names = functions.map((node) => ("id" in node ? node.id!.name : ""));
			return names.length > 0 ? [[file, names]] : [];
		}),
	);
}

/** The same without the directory of the program, which is another one for each build. */
function withoutDirectory<Result extends { readonly stderr: string }>(result: Result) {
	return { ...result, stderr: result.stderr.replaceAll(/file:\/\/\/\S*\/source\//g, "") };
}

describe.skipIf(!buildsNative).each(["portable", "native"] as const)(
	"in a %s build, functions from the new frontend behave as before in",
	(product) => {
		let pack: string;
		let runner: ReturnType<typeof declarationRunner>;
		beforeAll(() => {
			pack = preparedPack();
			runner = declarationRunner(product, pack);
		}, 20 * 60_000);

		/** Runs the program both ways, with all functions in `files` from the new frontend. */
		async function expectSameRun(
			files: Files,
			{ parse = parseModule, using = runner } = {},
		): Promise<Awaited<ReturnType<typeof runner.runOrdinary>>> {
			const accepted = byCandidate();
			const ordinary = await using.runOrdinary(files);
			const { replaced, ...result } = await using.runReplacing(files, accepted.replace);
			expect(withoutDirectory({ ...result, replaced: 0 })).toEqual(
				withoutDirectory(ordinary),
			);
			expect(replaced).toBe(accepted.count());
			const functions = functionsOf(files, parse);
			expect(functions.size).toBeGreaterThan(0);
			for (const [file, names] of functions) {
				// The id of a script has something in front.
				const id = [...accepted.names.keys()].find((name) => name.endsWith(file)) ?? file;
				expect(accepted.names.get(id)?.toSorted()).toEqual(names.toSorted());
			}
			return ordinary;
		}

		test.for(Object.keys(MODULES) as Array<keyof typeof MODULES>)("%s", async (name) => {
			const { status, stdout } = await expectSameRun(MODULES[name]);
			expect(stdout).not.toBe("");
			expect(status).toBe(0);
		});

		test("an error that nothing catches", async () => {
			const { status, stderr } = await expectSameRun(FAILING);
			expect(status).toBe(1);
			expect(stderr).toContain("options.inner.start is not a function");
			expect(stderr).toContain("run.js:4:24");
		});

		test("a sloppy script", async () => {
			const using = declarationRunner(product, pack, "sloppy");
			const { stdout } = await expectSameRun(SCRIPT, { parse: parseScript, using });
			expect(stdout).toBe("this is 1 numbertrueundefinedfalse 1 14 function\n");
		});

		describe("a function that makes its own `require`", () => {
			let directory: string;
			beforeAll(() => {
				directory = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-frontend-run-")));
				writeFileSync(path.join(directory, "target.cjs"), "module.exports = 41;");
			});
			afterAll(() => {
				rmSync(directory, { recursive: true, force: true });
			});

			test("for a file next to another one", async () => {
				const base = JSON.stringify(path.join(directory, "entry.mjs"));
				const { stdout } = await expectSameRun({
					"main.js": `import { createRequire } from "node:module";
function f() { const load = createRequire(${base}); return load("./target.cjs") + 1 }
console.log(f());
`,
				});
				expect(stdout).toBe("42\n");
			});
		});
	},
);
