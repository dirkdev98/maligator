import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { emitImage } from "../../../src/compiler/dynamic-source.ts";
import { compileCandidateDynamicSource } from "../../../src/compiler/frontend/entries-dynamic.ts";
import { LoadedFiles } from "../../../src/compiler/frontend/entries-loader.ts";
import { lowerCandidateModule } from "../../../src/compiler/frontend/module.ts";
import { NameTable } from "../../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../../src/compiler/frontend/rejection.ts";
import { isTypeScript } from "../../../src/compiler/graph.ts";

/**
 * Prints a digest of what the frontend makes of each file, so that two hosts of the same
 * compiler can be compared.
 *
 *   frontend-probe [--show hir|records] [--parse] [goal=<goal>] <file>...
 *
 * A goal holds for the files after it: module, commonjs, sloppy or strict, or what the runtime
 * compiler takes a text for: eval, script, function or loaded. Of those the image is digested. `--parse` leaves the lowering out. `--show` prints what
 * is digested instead, to find where two hosts part.
 */

/**
 * `value` as text that differs wherever a consumer could tell two values apart: the order of
 * keys and entries, the kind of a typed array, negative zero, and which objects are the same.
 */
function written(value: unknown): string {
	const parts: Array<string> = [];
	const seen = new Map<object, number>();
	const write = (value: unknown): void => {
		if (typeof value === "string") parts.push(JSON.stringify(value));
		else if (typeof value === "number")
			parts.push(Object.is(value, -0) ? "-0" : `${value}`);
		else if (typeof value === "bigint") parts.push(`${value}n`);
		else if (typeof value === "function") parts.push("function");
		else if (typeof value !== "object" || value === null) parts.push(String(value));
		else {
			const known = seen.get(value);
			if (known !== undefined) {
				parts.push(`#${known}`);
				return;
			}
			seen.set(value, seen.size);
			if (value instanceof NameTable) {
				parts.push("NameTable(");
				for (let name = 0; name < value.size; name++) write(value.text(name));
				parts.push(")");
			} else if (ArrayBuffer.isView(value))
				parts.push(`${value.constructor.name}[${(value as Int32Array).join()}]`);
			else if (value instanceof Map) {
				parts.push("Map{");
				for (const [key, entry] of value) {
					write(key);
					parts.push("=>");
					write(entry);
					parts.push(",");
				}
				parts.push("}");
			} else if (value instanceof Set) {
				parts.push("Set{");
				for (const entry of value) {
					write(entry);
					parts.push(",");
				}
				parts.push("}");
			} else if (Array.isArray(value)) {
				parts.push("[");
				for (const entry of value) {
					write(entry);
					parts.push(",");
				}
				parts.push("]");
			} else {
				parts.push("{");
				for (const [key, entry] of Object.entries(value)) {
					parts.push(key, ":");
					write(entry);
					parts.push(",");
				}
				parts.push("}");
			}
		}
	};
	write(value);
	return parts.join("");
}

const GOALS = ["module", "commonjs", "sloppy", "strict"] as const;
type Goal = (typeof GOALS)[number];
/** What the runtime compiler takes a text for. These go on to a portable image. */
const RUNTIME_GOALS = ["eval", "script", "function", "loaded"] as const;
type RuntimeGoal = (typeof RUNTIME_GOALS)[number];

function hirOf(file: string, text: string, goal: Goal): string {
	const parsed = parseProgram(text, {
		goal: goal === "module" ? "module" : "script",
		commonJS: goal === "commonjs",
		strict: goal === "strict",
		dialect: isTypeScript(file) ? "typescript" : "javascript",
		names: new NameTable(0),
	});
	return parsed instanceof Rejection ? rejected(parsed) : written(parsed);
}

function recordsOf(file: string, text: string, goal: Goal): string {
	try {
		const { declarations, inputs, describesCalls, createdRequireSites } =
			lowerCandidateModule(file, "dependency", text, {
				digest: (bytes) => hash("sha256", bytes),
				...(goal === "commonjs" ? { commonJS: [] } : {}),
				...(goal === "sloppy" || goal === "strict" ? { script: goal } : {}),
			});
		return written({ declarations, inputs, describesCalls, createdRequireSites });
	} catch (error) {
		if (error instanceof Rejection) return rejected(error);
		if (error instanceof Error && "diagnostics" in error)
			return written(error.diagnostics);
		throw error;
	}
}

const POLICY = { mutablePrimordials: false, realms: true, preciseRoots: true };
const loaded = new LoadedFiles();

function imageOf(file: string, text: string, goal: RuntimeGoal): string {
	try {
		if (goal === "loaded") {
			const commonJS = loaded.loadsCommonJS(file, undefined, () => text);
			return written(
				emitImage(loaded.analyze(file, file, text, POLICY, commonJS), POLICY, "/"),
			);
		}
		return written(
			compileCandidateDynamicSource(
				goal === "function"
					? {
							goal,
							prefix: "function",
							parameters: "",
							body: text,
							origin: "Function",
							policy: POLICY,
						}
					: {
							goal: "script",
							context: goal === "eval" ? "indirect-eval" : "global-script",
							text,
							origin: goal,
							policy: POLICY,
						},
			),
		);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return "diagnostics" in error
			? written(error.diagnostics)
			: `crash ${error.name}: ${error.message}`;
	}
}

function rejected({ kind, start, end, inTypes, message }: Rejection): string {
	return `rejected ${written({ kind, start, end, inTypes, message })}`;
}

let goal: Goal | RuntimeGoal = "module";
let show: string | undefined;
let lowers = true;
const totals: Array<string> = [];
const words = process.argv.slice(2);
for (let at = 0; at < words.length; at++) {
	const word = words[at]!;
	if (word === "--parse") lowers = false;
	else if (word === "--show") show = words[++at];
	else if (word.startsWith("goal=")) {
		const named = [...GOALS, ...RUNTIME_GOALS].find(
			(each) => each === word.slice("goal=".length),
		);
		if (named === undefined) throw new Error(`no goal ${word}`);
		goal = named;
	} else {
		const text = readFileSync(word, "utf8");
		const made: Record<string, string> = {};
		const atRunTime = RUNTIME_GOALS.find((each) => each === goal);
		if (atRunTime !== undefined) made.image = imageOf(word, text, atRunTime);
		else {
			const ahead = goal as Goal;
			if (show !== "records") made.hir = hirOf(word, text, ahead);
			if (show !== "hir" && lowers) made.records = recordsOf(word, text, ahead);
		}
		if (show !== undefined) process.stdout.write(`${Object.values(made).join("\n")}\n`);
		else {
			const digests = Object.values(made).map((text) => hash("sha256", text));
			totals.push(...digests);
			process.stdout.write(
				`${digests.map((digest) => digest.slice(0, 16)).join(" ")} ${word}\n`,
			);
		}
	}
}
if (show === undefined) process.stdout.write(`total ${hash("sha256", totals.join())}\n`);
