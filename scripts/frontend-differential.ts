// Compares both frontends on random programs, removed with the control frontend. The programs,
// their mutations and their reduction are in `fuzz/`, which outlives it.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseModule, parseScript } from "meriyah";
import { parseModuleGoal } from "../src/compiler/frontend/module-goal.ts";
import { lowerCandidateModule } from "../src/compiler/frontend/module.ts";
import { NameTable } from "../src/compiler/frontend/names.ts";
import type { FamilyIr } from "../src/compiler/ir.ts";
import { Op } from "../src/compiler/ir.ts";
import { optimizeDeclaration } from "../src/compiler/lowered-declaration.ts";
import type { LoweredDeclaration } from "../src/compiler/lowered-declaration.ts";
import { RUNTIME } from "../src/compiler/runtime-operations.ts";
import {
	analyzeLoweredModule,
	controlGrammarOptions,
	lowerModuleDeclarations,
} from "../src/compiler/source.ts";
import type { AnalyzeOptions } from "../src/compiler/source.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import {
	analyzeOptions,
	detectGoal,
	erasedSource,
	firstDifference,
	observe,
	sourcePaths,
} from "../tests/compiler/frontend-evidence.ts";
import type { Goal, Outcome, SourceInput } from "../tests/compiler/frontend-evidence.ts";
import { mutate, reduceProgram, spansIn } from "./fuzz/syntax-mutation.ts";
import type { SyntaxSpan } from "./fuzz/syntax-mutation.ts";
import { Choices, PROGRAM_GOALS, writeProgram } from "./fuzz/syntax.ts";
import { isMainModule } from "./main-module.ts";

type LoweredModule = ReturnType<typeof lowerModuleDeclarations>;
type Policy = Pick<AnalyzeOptions, "evalPolicy" | "mutablePrimordials">;

export interface Difference {
	/** The first path at which the answers differ, or what the frontends say of the program. */
	readonly path: string;
	/** What is the same for all differences that look alike. */
	readonly group: string;
	readonly candidate: string;
	readonly control: string;
}

function shown(value: unknown): string {
	const text = JSON.stringify(value, (_, each: unknown) =>
		each instanceof Map || each instanceof Set
			? [...each]
			: ArrayBuffer.isView(each)
				? [...(each as Int32Array)]
				: each === undefined
					? "<undefined>"
					: each,
	);
	return text === undefined
		? "<undefined>"
		: text.length > 300
			? `${text.slice(0, 300)}...`
			: text;
}

function valueAt(root: unknown, path: string): unknown {
	let value = root;
	for (const [step, quoted, index, field] of path.matchAll(
		/\[("(?:[^"\\]|\\.)*")\]|\[([^\]]+)\]|\.(\w+)/g,
	)) {
		if (value === null || value === undefined) return undefined;
		const key = quoted === undefined ? (index ?? field) : (JSON.parse(quoted) as string);
		if (value instanceof Map)
			value =
				step === ".keys"
					? [...value.keys()]
					: (value.get(
							Number.isNaN(Number(key)) || quoted !== undefined ? key : Number(key),
						) ?? value.get(key));
		else if (value instanceof Set) value = [...value];
		else value = (value as Record<string, unknown>)[key!];
	}
	return value;
}

/** Paths without the names and numbers that belong to one program. */
function grouped(path: string): string {
	return path
		.replace(/\[(?:"(?:[^"\\]|\\.)*"|\d+)\]/g, "[]")
		.replace(/^\$\.(<\w+>)?[^.]*@\d+/, "$$.$1");
}

function differenceIn(
	left: unknown,
	right: unknown,
	root: string,
): Difference | undefined {
	const path = firstDifference(left, right, root);
	if (path === undefined) return undefined;
	const at = path.slice(root.length);
	return {
		path,
		group: grouped(path),
		candidate: shown(valueAt(left, at)),
		control: shown(valueAt(right, at)),
	};
}

const opNames = new Map(Object.entries(Op).map(([name, code]) => [code as number, name]));
const runtimeNames = Object.values(RUNTIME).map((entry) =>
	typeof entry === "object" && "name" in entry ? String(entry.name) : String(entry),
);

function operation(ir: FamilyIr, index: number): string {
	const op = ir.op[index]!;
	const name = opNames.get(op) ?? String(op);
	const a = op === Op.Runtime ? (runtimeNames[ir.a[index]!] ?? ir.a[index]) : ir.a[index];
	return `${name}(${a}, ${ir.b[index]}, ${ir.c[index]}) at ${ir.position[index]}`;
}

/** The operations of a function, for reading a difference. */
export function listing(ir: FamilyIr): Array<string> {
	const starts = new Map(
		Array.from(ir.blockStart.slice(0, ir.blocks), (start, block) => [start, block]),
	);
	const lines = Array.from({ length: ir.length }, (_, index) => {
		const block = starts.get(index);
		return `${block === undefined ? "  " : `${block}:`} v${index} ${operation(ir, index)}`;
	});
	return [
		...lines,
		`operands ${ir.operands.join()} constants ${ir.constants.join()} names ${ir.names.join()} bindings ${ir.bindings.join()} closures ${ir.closures.join()}`,
	];
}

/** The first operations that differ say more of a function than the first column that does. */
function familyDifference(
	left: FamilyIr,
	right: FamilyIr,
	root: string,
): Difference | undefined {
	const most = Math.max(left.length, right.length);
	for (let index = 0; index < most; index++) {
		const [a, b] = [left, right].map((ir) =>
			index < ir.length ? operation(ir, index) : "end",
		);
		if (a === b) continue;
		const name = (text: string) => /^\w+(?:\(\w*[a-zA-Z]\w*)?/.exec(text)![0];
		const [first, second] = [name(a!), name(b!)];
		const isOnlyPosition = a!.replace(/ at .*/, "") === b!.replace(/ at .*/, "");
		return {
			path: `${root}.v${index}`,
			group: isOnlyPosition
				? `position of ${first}`
				: first === second
					? `operands of ${first}`
					: `${first} not ${second}`,
			candidate: a!,
			control: b!,
		};
	}
	return undefined;
}

function declarationDifference(
	left: LoweredDeclaration,
	right: LoweredDeclaration,
	root: string,
): Difference | undefined {
	const keys = differenceIn(
		[...left.families.keys()],
		[...right.families.keys()],
		`${root}.families.keys`,
	);
	if (keys !== undefined) return keys;
	for (const [name, family] of left.families) {
		const other = right.families.get(name)!;
		const found = familyDifference(
			family.ir,
			other.ir,
			`${root}.families[${JSON.stringify(name)}].ir`,
		);
		if (found !== undefined) return found;
	}
	return differenceIn(left, right, root);
}

const key = ({ name, start }: LoweredDeclaration) => `${name}@${start}`;

function moduleDifference(
	input: SourceInput,
	left: LoweredModule,
	right: LoweredModule,
): Difference | undefined {
	const names = differenceIn(
		left.declarations.map(key),
		right.declarations.map(key),
		"$.declarations",
	);
	if (names !== undefined) return names;
	const pairs = left.declarations.map(
		(declaration, index) => [declaration, right.declarations[index]!] as const,
	);
	for (const [first, second] of pairs) {
		const found = declarationDifference(first, second, `$.${key(first)}`);
		if (found !== undefined) return found;
	}
	const before =
		differenceIn(left.inputs, right.inputs, "$.inputs") ??
		differenceIn(
			left.createdRequireSites,
			right.createdRequireSites,
			"$.createdRequireSites",
		);
	if (before !== undefined) return before;
	const optimized = (module: LoweredModule) => (declaration: LoweredDeclaration) =>
		optimizeDeclaration(declaration, module.inputs, module.describesCalls);
	for (const [first, second] of pairs) {
		const outcomes = [
			observe(input, () => optimized(left)(first)),
			observe(input, () => optimized(right)(second)),
		] as const;
		const found = outcomeDifference(...outcomes, `$.optimized ${key(first)}`);
		if (found !== undefined) return found;
	}
	const outlines = [
		observe(input, () => analyzeLoweredModule(left).outline),
		observe(input, () => analyzeLoweredModule(right).outline),
	] as const;
	return outcomeDifference(...outlines, "$.outline");
}

function outcomeDifference(
	candidate: Outcome<unknown>,
	control: Outcome<unknown>,
	root: string,
): Difference | undefined {
	if (candidate.status === "accepted" && control.status === "accepted")
		return differenceIn(candidate.value, control.value, root);
	const said = (outcome: Outcome<unknown>) =>
		outcome.status === "accepted"
			? "accepts"
			: outcome.status === "crash"
				? `crashes: ${outcome.message} ${outcome.stack?.split("\n").slice(1, 4).join(" ") ?? ""}`
				: `rejects as ${outcome.kind}: ${outcome.diagnostics[0]!.message}`;
	const kind = (outcome: Outcome<unknown>) =>
		outcome.status === "rejected"
			? `rejects as ${outcome.kind}`
			: outcome.status === "accepted"
				? "accepts"
				: `crashes: ${outcome.message.replace(/\d+/g, "0").replace(/"[^"]*"|'[^']*'/g, "''")}`;
	if (candidate.status === control.status && kind(candidate) === kind(control))
		return undefined;
	const isVerdict = candidate.status === "accepted" || control.status === "accepted";
	const message = (outcome: Outcome<unknown>) =>
		isVerdict && outcome.status === "rejected"
			? `${kind(outcome)} (${outcome.diagnostics[0]!.message.replace(/'[^']*'|"[^"]*"/g, "''").replace(/\d+/g, "0")})`
			: kind(outcome);
	return {
		path: root,
		group: `${root === "$" ? "" : `${grouped(root).replace(/ .*/, "")}: `}candidate ${message(candidate)}, control ${message(control)}`,
		candidate: said(candidate),
		control: said(control),
	};
}

/** The first difference between what both frontends make of a program, before and after optimization. */
export function differenceOf(
	input: SourceInput,
	policy: Policy = {},
): Difference | undefined {
	const options = { ...analyzeOptions(input.goal), ...policy };
	const lower = (
		frontend: typeof lowerModuleDeclarations | typeof lowerCandidateModule,
	) => observe(input, () => frontend(input.file, "dependency", input.text, options));
	const candidate = lower(lowerCandidateModule);
	const control = lower(lowerModuleDeclarations);
	if (candidate.status === "accepted" && control.status === "accepted") {
		const found = moduleDifference(input, candidate.value, control.value);
		if (found !== undefined) return found;
	} else {
		const found = outcomeDifference(candidate, control, "$");
		if (found !== undefined) return found;
	}
	if (input.goal !== "module" && input.goal !== "commonjs") return undefined;
	return outcomeDifference(
		observe(
			input,
			() => parseModuleGoal(input.file, input.text, "detect", new NameTable(0)).format,
		),
		observe(input, () => detectGoal(input.file, input.text)),
		"$.goal",
	);
}

function readSyntaxFor(file: string, goal: Goal) {
	return (text: string): SyntaxSpan | undefined => {
		try {
			// Erasing types keeps every position, so the nodes fit the text with its types.
			const erased = erasedSource({ file, text, goal });
			const parse = goal === "module" ? parseModule : parseScript;
			return spanOf(parse(erased, controlGrammarOptions(goal)), "program");
		} catch {
			return undefined;
		}
	};
}

function spanOf(node: object, field: string): SyntaxSpan {
	const { type, start, end } = node as { type: string; start: number; end: number };
	const children: Array<SyntaxSpan> = [];
	for (const [name, value] of Object.entries(node))
		for (const child of Array.isArray(value) ? (value as Array<unknown>) : [value])
			if (
				typeof child === "object" &&
				child !== null &&
				"type" in child &&
				"start" in child
			)
				children.push(spanOf(child, name));
	children.sort((a, b) => a.start - b.start);
	return { kind: type, field, start, end, children };
}

interface Case extends SourceInput {
	readonly policy: Policy;
	readonly origin: string;
}

interface Finding extends Difference {
	readonly origin: string;
	readonly goal: Goal;
	readonly file: string;
	readonly policy: Policy;
	readonly source: string;
}

function reduced(found: Case, difference: Difference): Finding {
	const same = (text: string) => {
		const next = differenceOf({ ...found, text }, found.policy);
		return next !== undefined && next.group === difference.group;
	};
	let { policy } = found;
	if (Object.keys(policy).length > 0 && differenceOf(found)?.group === difference.group)
		policy = {};
	const source = reduceProgram(
		found.text,
		readSyntaxFor(found.file, found.goal),
		(text) =>
			policy === found.policy
				? same(text)
				: differenceOf({ ...found, text })?.group === difference.group,
	);
	return {
		...differenceOf({ ...found, text: source }, policy)!,
		origin: found.origin,
		goal: found.goal,
		file: found.file,
		policy,
		source,
	};
}

/** Sources that the mutations start from: the pinned Test262 corpus and what the repository has. */
function seedSources(kind: string): Array<{ file: string; text: string }> {
	if (kind === "test262") {
		const root = join(TEST262_METADATA.path, "test");
		if (!existsSync(root)) throw new Error(`No Test262 sources in ${root}`);
		return ["language", "annexB/language", "staging/sm"].flatMap((directory) =>
			readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
				.map((entry) => ({ file: join(entry.parentPath, entry.name), text: "" })),
		);
	}
	return sourcePaths(kind.split(",")).map((file) => ({ file, text: "" }));
}

const MAX_SEED_LENGTH = 6000;

/** A seed's code without its header, or one of its functions if it's long. */
function excerpt(file: string, choices: Choices): string {
	const text = readFileSync(file, "utf8").replace(
		/^\s*(?:\/\/.*\n|\/\*[^]*?\*\/\s*)+/,
		"",
	);
	if (text.length <= MAX_SEED_LENGTH) return text;
	const root = readSyntaxFor(file, "module")(text) ?? readSyntaxFor(file, "sloppy")(text);
	if (root === undefined) return "";
	const parts = spansIn(root).filter(
		({ kind, start, end }) =>
			/^(?:Function|Class|Variable|Export\w*)Declaration$/.test(kind) &&
			end - start < MAX_SEED_LENGTH &&
			end - start > 60,
	);
	if (parts.length === 0) return "";
	const part = choices.of(parts);
	return text.slice(part.start, part.end);
}

function makeCase(
	seed: number,
	sources: ReadonlyArray<{ file: string }>,
	mutations: number,
	goals: ReadonlyArray<Goal>,
): Case {
	const choices = new Choices(seed);
	const goal = choices.of(goals);
	const extension = goal === "commonjs" ? "cjs" : goal === "module" ? "mjs" : "js";
	const from = sources.length === 0 ? undefined : choices.of(sources);
	const isTyped = from === undefined ? choices.chance(0.2) : /ts$/.test(from.file);
	const file = `case.${isTyped ? "ts" : extension}`;
	const policy: Policy = choices.weighted([
		[8, {}],
		[1, { mutablePrimordials: true }],
		[goal === "sloppy" || goal === "strict" ? 0 : 1, { evalPolicy: true }],
	] as const);
	let text =
		from === undefined
			? writeProgram(choices, {
					goal,
					isTyped,
					size: 6 + choices.below(60),
					withClasses: choices.chance(0.4),
					withSuspension: choices.chance(0.35),
					withDynamicScope: choices.chance(0.12),
				})
			: excerpt(from.file, choices);
	const read = readSyntaxFor(file, goal);
	const count =
		from === undefined ? choices.below(mutations + 1) : 1 + choices.below(mutations);
	for (let index = 0; index < count; index++) {
		const next = mutate(text, read, choices);
		// Most mutations that break a program break it for good, so only a few go on.
		if (read(next) !== undefined || choices.chance(0.05)) text = next;
	}
	return {
		file,
		goal,
		text,
		policy,
		origin: `seed ${seed}${from ? ` ${from.file}` : ""}`,
	};
}

function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			help: { type: "boolean" },
			seed: { type: "string", default: "1" },
			count: { type: "string", default: "5000" },
			seconds: { type: "string", default: "45" },
			from: { type: "string" },
			mutations: { type: "string", default: "3" },
			goal: { type: "string" },
			most: { type: "string", default: "40" },
			known: { type: "string" },
			list: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(`Usage: node scripts/frontend-differential.ts [options] [files...]

  --seed N        the first seed; each program has the next one (default 1)
  --count N       how many programs (default 5000)
  --seconds N     stop earlier after this time (default 45)
  --from KIND     mutate sources instead of writing programs: test262, or directories
                  and files with commas between them
  --mutations N   at most so many changes per program (default 3)
  --goal GOAL     module, commonjs, sloppy or strict; all of them without it
  --most N        stop reducing after so many findings (default 40)
  --known FILE    a report or source list whose reduced sources are not reported again
  --list          print the operations of both sides, for files given by name

With files, compares those in the goal given or the one of their extension.`);
		return;
	}
	const goals =
		values.goal === undefined
			? PROGRAM_GOALS
			: PROGRAM_GOALS.filter((each) => each === values.goal);
	if (goals.length === 0)
		throw new Error("--goal must be module, commonjs, sloppy or strict");
	if (positionals.length > 0) {
		for (const file of positionals) {
			const goal =
				values.goal === undefined
					? /\.cjs$/.test(file)
						? "commonjs"
						: /\.js$/.test(file)
							? "sloppy"
							: "module"
					: goals[0]!;
			const input = { file, goal, text: readFileSync(file, "utf8") };
			const found = differenceOf(input);
			console.log(file, found ?? "equal");
			process.exitCode ||= Number(found !== undefined);
			if (values.list) printBoth(input);
		}
		return;
	}
	const first = Number(values.seed);
	const sources = values.from === undefined ? [] : seedSources(values.from);
	const until = performance.now() + Number(values.seconds) * 1000;
	const totals = new Map(
		goals.map((goal) => [goal, { programs: 0, accepted: 0, different: 0 }]),
	);
	const known = new Set<string>();
	if (values.known !== undefined)
		for (const { source } of (
			JSON.parse(readFileSync(values.known, "utf8")) as { findings: Array<Finding> }
		).findings)
			known.add(source);
	const findings: Array<Finding> = [];
	const seen = new Map<string, number>();
	let next = first;
	for (; next < first + Number(values.count) && performance.now() < until; next++) {
		const made = makeCase(next, sources, Number(values.mutations), goals);
		if (made.text === "") continue;
		const total = totals.get(made.goal)!;
		total.programs++;
		const difference = differenceOf(made, made.policy);
		total.accepted += Number(
			readSyntaxFor(made.file, made.goal)(made.text) !== undefined,
		);
		if (difference === undefined) continue;
		total.different++;
		const times = seen.get(difference.group) ?? 0;
		seen.set(difference.group, times + 1);
		// One cause has many programs, so a group gets a few of them reduced and not all.
		if (times >= 4 || findings.length >= Number(values.most)) continue;
		const finding = reduced(made, difference);
		if (
			!known.has(finding.source) &&
			!findings.some(({ source }) => source === finding.source)
		)
			findings.push(finding);
	}
	console.table([...totals].map(([goal, total]) => ({ goal, ...total })));
	console.log(`seeds ${first} to ${next - 1}`);
	findings.sort(
		(a, b) => a.group.localeCompare(b.group) || a.source.length - b.source.length,
	);
	for (const {
		group,
		goal,
		file,
		policy,
		source,
		candidate,
		control,
		origin,
	} of findings)
		console.log(
			`\n${group}  (${seen.get(group) ?? 0}x) [${goal}${file.endsWith("ts") ? " ts" : ""}${Object.keys(
				policy,
			)
				.map((name) => ` ${name}`)
				.join(
					"",
				)}] ${origin}\n  ${source}\n  candidate ${candidate}\n  control   ${control}`,
		);
	const directory = join(".cache", "parser-rewrite", "differential");
	mkdirSync(directory, { recursive: true });
	const report = join(
		directory,
		`${values.from?.replace(/\W+/g, "-") ?? "generated"}-${first}.json`,
	);
	writeFileSync(
		report,
		JSON.stringify(
			{
				seeds: [first, next - 1],
				from: values.from,
				totals: Object.fromEntries(totals),
				groups: Object.fromEntries(seen),
				findings,
			},
			null,
			2,
		),
	);
	console.log(`\n${report}`);
	process.exitCode = Number(findings.length > 0);
}

function printBoth(input: SourceInput) {
	for (const [side, frontend] of [
		["candidate", lowerCandidateModule],
		["control", lowerModuleDeclarations],
	] as const) {
		const outcome = observe(input, () =>
			frontend(input.file, "dependency", input.text, analyzeOptions(input.goal)),
		);
		if (outcome.status !== "accepted") {
			console.log(side, outcome);
			continue;
		}
		for (const { families } of outcome.value.declarations)
			for (const [name, { ir }] of families)
				console.log(`${side} ${name}\n  ${listing(ir).join("\n  ")}`);
	}
}

if (isMainModule(import.meta.url)) main();
