// Compares both frontends on random programs, removed with the control frontend. The programs,
// their mutations and their reduction are in `fuzz/`, which outlives it.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { parseModule, parseScript } from "meriyah";
import { PositionName } from "../src/compiler/abi.ts";
import type { ImportRecord } from "../src/compiler/analyzed-module.ts";
import { CompileError } from "../src/compiler/diagnostics.ts";
import { parseModuleGoal } from "../src/compiler/frontend/module-goal.ts";
import { lowerCandidateModule } from "../src/compiler/frontend/module.ts";
import { NameTable } from "../src/compiler/frontend/names.ts";
import { parseProgram } from "../src/compiler/frontend/parser.ts";
import { Rejection } from "../src/compiler/frontend/rejection.ts";
import { CommonJSParameter } from "../src/compiler/graph.ts";
import type { FamilyIr } from "../src/compiler/ir.ts";
import { Op } from "../src/compiler/ir.ts";
import { LOCKED_MEMBERS } from "../src/compiler/locked-members.generated.ts";
import { lockedPathKind, mayWriteLocked } from "../src/compiler/locked-write-policy.ts";
import { optimizeDeclaration } from "../src/compiler/lowered-declaration.ts";
import type { LoweredDeclaration } from "../src/compiler/lowered-declaration.ts";
import { EMBED_SOURCE_MODULE, sourceNodeModuleIds } from "../src/compiler/node-host.ts";
import { ALIAS_REQUEST_PREFIX } from "../src/compiler/request-names.ts";
import type { RequestAliases } from "../src/compiler/request-names.ts";
import { RUNTIME } from "../src/compiler/runtime-operations.ts";
import {
	analyzeLoweredModule,
	controlGrammarOptions,
	lowerModuleDeclarations,
} from "../src/compiler/source.ts";
import type { AnalyzeOptions } from "../src/compiler/source.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { loaderRequestComparison } from "../tests/compiler/frontend-evidence-loaders.ts";
import {
	analyzeOptions,
	detectGoal,
	erasedSource,
	firstDifference,
	observe,
	sourcePaths,
} from "../tests/compiler/frontend-evidence.ts";
import type { Goal, Outcome, SourceInput } from "../tests/compiler/frontend-evidence.ts";
import { engineAccepts, withoutTypes } from "./fuzz/engine-verdict.ts";
import { writeBuiltIns } from "./fuzz/syntax-built-ins.ts";
import { mutate, reduceProgram, spansIn } from "./fuzz/syntax-mutation.ts";
import type { SyntaxSpan } from "./fuzz/syntax-mutation.ts";
import { writeVariables } from "./fuzz/syntax-variables.ts";
import { Choices, PROGRAM_GOALS, writeProgram } from "./fuzz/syntax.ts";
import { isMainModule } from "./main-module.ts";

type LoweredModule = ReturnType<typeof lowerModuleDeclarations>;
type Policy = Pick<AnalyzeOptions, "aliases" | "evalPolicy" | "mutablePrimordials">;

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

function untypedFile(goal: Goal): string {
	return `case.${goal === "module" ? "mjs" : goal === "commonjs" ? "cjs" : "js"}`;
}

/** With `other` for the name of the file, also where that is a part of a symbol. */
function withFile(module: LoweredModule, file: string, other: string): LoweredModule {
	if (file === other) return module;
	const renamed = <Value>(value: Value): Value => {
		if (typeof value === "string")
			return value
				.replaceAll(file, other)
				.replaceAll(file.replace(".", "_2e"), other.replace(".", "_2e")) as Value;
		if (typeof value !== "object" || value === null || ArrayBuffer.isView(value))
			return value;
		if (Array.isArray(value)) return value.map(renamed) as Value;
		if (value instanceof Set) return new Set([...value].map(renamed)) as Value;
		if (value instanceof Map)
			return new Map(
				[...value].map(([key, each]) => [renamed(key), renamed(each)]),
			) as Value;
		return Object.fromEntries(
			Object.entries(value).map(([key, each]) => [key, renamed(each)]),
		) as Value;
	};
	return {
		// An `import()` has the file that it is in.
		...withFamilies(module, (ir) => ({ ...ir, names: renamed(ir.names) })),
		inputs: renamed(module.inputs),
		outline: (optimized) => {
			const analyzed = module.outline(optimized);
			return { ...analyzed, outline: renamed(analyzed.outline) };
		},
	};
}

interface Comparison {
	/** What the candidate is compared to instead: itself, on a file without types. */
	readonly untyped?: string;
	/** Takes out what the comparison leaves aside. */
	readonly without?: (module: LoweredModule) => LoweredModule;
	/** Gives the control what only the candidate has, if the source proves all of it. */
	readonly proven?: (
		input: SourceInput,
		candidate: LoweredModule,
		control: LoweredModule,
		options: AnalyzeOptions,
	) => LoweredModule | undefined;
}

/** The first difference between what both frontends make of a program, before and after optimization. */
export function differenceOf(
	input: SourceInput,
	policy: Policy = {},
	{ untyped, without = (module) => module, proven }: Comparison = {},
): Difference | undefined {
	const options = { ...analyzeOptions(input.goal), ...policy };
	const lower = (
		frontend: typeof lowerModuleDeclarations | typeof lowerCandidateModule,
		text: string,
		file = input.file,
	) =>
		observe(input, () => {
			const lowered = frontend(file, "dependency", text, options);
			if (untyped !== undefined) return withoutSpans(withFile(lowered, file, input.file));
			return without(lowered);
		});
	const candidate = lower(lowerCandidateModule, input.text);
	const control =
		untyped === undefined
			? lower(lowerModuleDeclarations, input.text)
			: lower(lowerCandidateModule, untyped, untypedFile(input.goal));
	if (candidate.status === "accepted" && control.status === "accepted") {
		const reference =
			proven?.(input, candidate.value, control.value, options) ?? control.value;
		const found = moduleDifference(input, candidate.value, reference);
		if (found !== undefined) return found;
	} else {
		const found = outcomeDifference(candidate, control, "$");
		if (found !== undefined) return found;
	}
	if (untyped !== undefined || (input.goal !== "module" && input.goal !== "commonjs"))
		return undefined;
	return outcomeDifference(
		observe(
			input,
			() => parseModuleGoal(input.file, input.text, "detect", new NameTable(0)).format,
		),
		observe(input, () => detectGoal(input.file, input.text)),
		"$.goal",
	);
}

function withFamilies(
	module: LoweredModule,
	change: (ir: FamilyIr) => FamilyIr,
): LoweredModule {
	const declarations = module.declarations.map((declaration) => ({
		...declaration,
		families: new Map(
			Array.from(declaration.families, ([name, family]) => [
				name,
				{ ...family, ir: change(family.ir) },
			]),
		),
	}));
	return { ...module, declarations };
}

/**
 * With numbers in the order in which a function names them for the declarations of one name, so
 * that a use of another one of them in it still differs. Which variable of the function around
 * it a function gets is in the operations of that.
 */
function withoutNumbers(module: LoweredModule): LoweredModule {
	return withFamilies(module, (ir) => {
		const numbers = new Map<string, Map<string, number>>();
		const plain = <Value>(value: Value) => {
			if (typeof value !== "string") return value;
			const name = value.replace(/#\d+$/, "");
			const known = numbers.get(name) ?? new Map<string, number>();
			numbers.set(name, known.set(value, known.get(value) ?? known.size + 1));
			return `${name}#${known.get(value)}`;
		};
		return {
			...ir,
			bindings: ir.bindings.map(plain),
			vectors: ir.vectors.map((vector) => vector.map(plain)),
		};
	});
}

/** With one entry for all declarations of a name that a function has among what it shares. */
function withSharedNumbers(module: LoweredModule): LoweredModule {
	return withFamilies(module, (ir) => {
		const withoutNumber = <Name>(name: Name) =>
			typeof name === "string" ? name.replace(/#\d+$/, "") : name;
		const plain = ir.bindings.map(withoutNumber);
		const bindings = [...new Set(plain)];
		const isShared = (index: number) =>
			ir.op[index] === Op.CaptureRead || ir.op[index] === Op.CaptureStore;
		return {
			...ir,
			bindings,
			a: ir.a.map((a, index) => (isShared(index) ? bindings.indexOf(plain[a]!) : a)),
			vectors: ir.vectors.map((vector) => vector.map(withoutNumber)),
		};
	});
}

function withSortedNames(module: LoweredModule): LoweredModule {
	const sorted = <Kinds extends object>(names: Kinds): Kinds =>
		Object.assign([], names, {
			...Object.values(names).map(
				(places: ReadonlyMap<number, unknown>) =>
					new Map([...places].sort(([left], [right]) => left - right)),
			),
		});
	return {
		...module,
		declarations: module.declarations.map((declaration) => ({
			...declaration,
			names: sorted(declaration.names),
		})),
	};
}

const sourceNodeModules: ReadonlySet<string> = new Set(sourceNodeModuleIds);

/** What each frontend knows of the loaders of a program, if both accept that. */
function loadersOf(input: SourceInput, policy: Policy) {
	const options = { ...analyzeOptions(input.goal), ...policy };
	const [candidate, control] = [lowerCandidateModule, lowerModuleDeclarations].map(
		(lower) => {
			const lowered = observe(input, () =>
				lower(input.file, "dependency", input.text, options),
			);
			if (lowered.status !== "accepted") return undefined;
			const { createdRequireSites: sites, inputs } = lowered.value;
			return { sites, hosts: inputs.hostInitializers, imports: inputs.imports };
		},
	);
	return candidate && control && { candidate, control };
}

/** The places of the writes to built-ins that a frontend warns of. */
function lockedWritesOf(
	input: SourceInput,
	policy: Policy,
	lower: typeof lowerModuleDeclarations | typeof lowerCandidateModule,
): Set<string> {
	const options = { ...analyzeOptions(input.goal), ...policy };
	const outcome = observe(input, () =>
		lower(input.file, "dependency", input.text, options),
	);
	if (outcome.status !== "accepted") return new Set();
	const { lockedWrites = [] } = analyzeLoweredModule(outcome.value).outline;
	return new Set(lockedWrites.map(({ line, column }) => `${line}:${column}`));
}

/** Without the places of the built-ins that a load of any module links. */
function withoutLoadPlaces(module: LoweredModule): LoweredModule {
	const plain = <Row extends Pick<ImportRecord, "require">>(
		imports: ReadonlyArray<Row>,
	): ReadonlyArray<Row> =>
		imports.map((row) => {
			const { dynamicOnly, namespace, specifier = "" }: Partial<ImportRecord> = row;
			const isAnyLoad = dynamicOnly && namespace && sourceNodeModules.has(specifier);
			return isAnyLoad ? { ...row, line: 0, column: 0 } : row;
		});
	return {
		...module,
		inputs: { ...module.inputs, imports: plain(module.inputs.imports) },
		outline: (optimized) => {
			const analyzed = module.outline(optimized);
			const { outline } = analyzed;
			return { ...analyzed, outline: { ...outline, imports: plain(outline.imports) } };
		},
	};
}

/** Without where code starts and ends and what it says there, which is all that types change. */
function withoutSpans(module: LoweredModule): LoweredModule {
	const lowered = withFamilies(module, (ir) => ({ ...ir, entry: 0 }));
	const origin = { line: 0, column: 0 };
	return {
		...lowered,
		declarations: lowered.declarations.map((declaration) => ({
			...declaration,
			identity: "",
			origin,
			start: 0,
			end: 0,
		})),
	};
}

/** Without the text and the places of code that calls for assets, and what tells of both. */
export function withoutEmbedText(module: LoweredModule): LoweredModule {
	const plain = (text: string) =>
		text.replace(/\$_e\d+|\b[\w$][\w$.]*\(\.\.\.\)/g, "$$_e");
	const lowered = withFamilies(withoutSpans(module), (ir) => ({
		...ir,
		names: ir.names.map(plain),
		// The control has a name in the place of the call, so what follows that has another place.
		position: new Int32Array(ir.position.length),
	}));
	const plainAt = (names: ReadonlyMap<number, string | undefined>) => {
		const texts = Array.from(names.values(), (name) => name && plain(name));
		return new Map(texts.sort().map((name, index) => [index, name]));
	};
	const declarations = lowered.declarations.map((declaration) => ({
		...declaration,
		families: new Map(
			Array.from(declaration.families, ([name, family]) => {
				const initializers = family.initializers.map((each) => ({ ...each, end: 0 }));
				return [name, { ...family, initializers }];
			}),
		),
		names: {
			[PositionName.called]: plainAt(declaration.names[PositionName.called]),
			[PositionName.iterated]: plainAt(declaration.names[PositionName.iterated]),
			[PositionName.private]: declaration.names[PositionName.private],
		},
	}));
	return {
		...lowered,
		declarations,
		inputs: { ...module.inputs, lineStarts: new Int32Array(0) },
	};
}

/** A difference that stays until the switch, as the control is wrong or nothing can tell. */
interface Exclusion {
	readonly name: string;
	/** Whether it can be what differs, and all of it if there is no other form to compare. */
	readonly covers?: (input: SourceInput, found: Difference, policy: Policy) => boolean;
	/** The program in a form where the frontends agree, if it has what they differ in. */
	readonly rewrite?: (input: SourceInput) => string | undefined;
	/** The records in a form where the frontends agree. */
	readonly without?: Comparison["without"];
	readonly proven?: Comparison["proven"];
}

/** The sign of a power goes too, as JavaScript only takes one in parentheses. */
const ASSERTED_OPERAND =
	/([-+~!]\s*(?=[\w.]+\s[^*;]*\*\*))?([\w.)\]])((?:\s(?:as|satisfies)\s+[\w.]+)+)(?=\s*(?:\*\*|[-+*/%]|<<|>>>?)(?![=/*]))/g;
const ENUM = /\b(?:export\s+)?(?:const\s+)?enum\s+([\w$]+)\s*\{[^{}]*\}/g;
const FILE_PARAMETER_FUNCTION = new RegExp(
	String.raw`\bfunction\s*\*?\s*(?:${Object.keys(CommonJSParameter).join("|")})\s*\(`,
);
const isTyped = ({ file }: SourceInput) => file.endsWith(".ts");
const isVerdict = ({ candidate, control }: Difference) =>
	/^(?:accepts|rejects|crashes)/.test(candidate) && candidate !== control;

/** Whether the engine takes a program. An enum, which it reads none of, is no reason to reject it. */
function engineVerdict(input: SourceInput): boolean | undefined {
	const { goal, text } = input;
	const verdict = engineAccepts(goal, text, isTyped(input));
	if (verdict !== undefined || !isTyped(input)) return verdict;
	// Its name can be missed without it, and be there twice as that of a class.
	const isWrong = ["", "class $1 {}"].every((other) => {
		const read = text.replace(ENUM, other);
		return read !== text && engineAccepts(goal, read, true) === false;
	});
	return isWrong ? false : undefined;
}

/** Whether one of the frontends rejects a program and nothing can tell if it's right in that. */
export function isUndecided(input: SourceInput, found: Difference): boolean {
	return (
		isVerdict(found) &&
		![found.candidate, found.control].some((said) => said.startsWith("crashes")) &&
		engineVerdict(input) === undefined
	);
}

const EXCLUSIONS: ReadonlyArray<Exclusion> = [
	{
		name: "the engine and the candidate accept it",
		covers: (input, found) =>
			// What the host lacks is only told of a program that is right otherwise.
			found.control.startsWith(
				found.candidate === "accepts"
					? "rejects"
					: found.candidate.startsWith("rejects as unsupported")
						? "rejects as syntax"
						: "nothing",
			) && engineAccepts(input.goal, input.text, isTyped(input)) === true,
	},
	{
		name: "the engine and the candidate reject it",
		// What isn't supported can still be JavaScript, but a type that isn't is no TypeScript.
		covers: (input, found) =>
			found.candidate.startsWith(isTyped(input) ? "rejects" : "rejects as syntax") &&
			engineVerdict(input) === false,
	},
	{
		name: "a signature without its function is no TypeScript, though it can be erased",
		covers: (input, found) =>
			isTyped(input) && found.candidate.startsWith("rejects as syntax"),
		rewrite: withoutSignatures,
	},
	{
		name: "an assertion is no target of an assignment, though its type can be erased",
		covers: (input, found) => isTyped(input) && found.candidate.startsWith("rejects"),
		rewrite: ({ text }) =>
			text.replace(
				/\s(?:as|satisfies)\s+[\w.]+(?=\s*(?:[-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=(?![=>])|\s*(?:\+\+|--))/g,
				(type) => " ".repeat(type.length),
			),
	},
	{
		name: "what has an assertion is one operand of the operator after it",
		covers: isTyped,
		rewrite: ({ text }) =>
			text.replace(
				ASSERTED_OPERAND,
				(_, sign: string | undefined, value: string, types: string) =>
					`${sign?.replace(/\S/g, " ") ?? ""}${value}${" ".repeat(types.length)}`,
			),
	},
	{
		name: "a string after a type is no directive",
		covers: (input, found) => isTyped(input) && found.control.startsWith("rejects"),
		rewrite: ({ text }) => text.replace(/(["'])use strict\1/g, "0"),
	},
	{
		name: "a type that goes away from between statements or members leaves a semicolon if they need one",
		covers: isTyped,
		rewrite: withSemicolons,
	},
	{
		name: "an empty list of types is no TypeScript, though it can be erased",
		covers: (input, found) => isTyped(input) && found.candidate.startsWith("rejects"),
		rewrite: ({ text }) => text.replace(/<\s*>/g, (list) => " ".repeat(list.length)),
	},
	{
		name: "the type eraser takes a case in parentheses for the head of an arrow",
		covers: (input, found) => isTyped(input) && found.control.startsWith("rejects"),
		rewrite: ({ text }) => text.replace(/\bcase\s*(?=\()/g, "case 0, "),
	},
	{
		name: "a file is a module as it can't be CommonJS",
		covers: ({ text, ...input }, { path }) => {
			if (path !== "$.goal") return false;
			const isTypes = isTyped({ ...input, text });
			// An enum takes a name as a class does, and the engine reads no enums.
			const read = isTypes ? text.replace(ENUM, "class $1 {}") : text;
			const isCommonJS = engineAccepts("commonjs", read, isTypes);
			// The two only differ in what they say of a file that is neither.
			if (isCommonJS === false && engineAccepts("module", read, isTypes) === false)
				return true;
			const { format } = parseModuleGoal(input.file, text, "detect", new NameTable(0));
			return isCommonJS !== undefined && isCommonJS === (format === "commonjs");
		},
	},
	{
		name: "types leave other text or places than in the control",
		covers: (input, found, policy) => {
			const { goal, text } = input;
			if (!isTyped(input) || isVerdict(found)) return false;
			const enumless = text.replace(ENUM, (declaration) =>
				declaration.replace(/\S/g, " "),
			);
			// An enum is code that no form without types has, so this is about the rest of the program.
			if (enumless !== text) {
				const rest = { ...input, text: enumless };
				const left = differenceOf(rest, policy);
				return (
					left?.group === found.group && exclusionOf(rest, left, policy) !== undefined
				);
			}
			const untyped = withoutTypes(goal, text)?.text ?? erasedSource(input);
			const plain = { file: untypedFile(goal), goal, text: untyped };
			if (
				[untyped, withoutEmptyStatements(plain, text)].every(
					(untyped) => differenceOf(input, policy, { untyped }) !== undefined,
				)
			)
				return false;
			const left = differenceOf(plain, policy);
			return left === undefined || exclusionOf(plain, left, policy) !== undefined;
		},
	},
	{
		name: "a function in a block with the name of a parameter is no use of the module's variable",
		rewrite: withoutParameterNames,
	},
	{
		name: "a number as a key leaves the control the constant that an earlier key of that name had",
		rewrite: withoutNumericKeys,
	},
	{
		name: "a constant function in a block is that of the module in the control",
		covers: ({ text }, { group, candidate }) => {
			const name = /^"<module>\/([\w$]+)/.exec(candidate)?.[1];
			return (
				group === "$.<module>.families.keys[]" &&
				name !== undefined &&
				text.split(name).length > 2
			);
		},
	},
	{
		name: "declarations of one name have the numbers of their place in the source",
		without: withoutNumbers,
	},
	{
		name: "a class can have the number of a class around it or a catch ahead with its name, among what a function shares",
		covers: ({ text }) =>
			/\bclass\s+([\w$]+)\b[^]*\bclass\s+\1\b|\bcatch\s*\([^)]*\b([\w$]+)\b[^)]*\)[^]*\bclass\s+\2\b/.test(
				text,
			),
		without: withSharedNumbers,
	},
	{
		name: "the Array that a with around a function has can change the arguments that it gets",
		rewrite: ({ text }) =>
			/\bwith\b/.test(text)
				? text.replace(/(\bArray\s*\.\s*prototype\s*\.\s*slice\s*\.\s*)call\b/g, "$1bind")
				: undefined,
	},
	{
		name: "a variable of a CommonJS file called URL hides that of the host",
		rewrite: ({ goal, text }) =>
			goal === "commonjs"
				? text.replace(
						/(?<=\b(?:class|function)\s+|\b(?:var|let|const)\b[^;=()]*)URL\b/g,
						"URLS",
					)
				: undefined,
	},
	{
		name: "the names at places in the source are looked up by place, in whatever order they are",
		covers: (_input, { path }) => /\.names\.\d+\.keys$/.test(path),
		without: withSortedNames,
	},
	{
		name: "the body of a for-in loop comes before what it goes over",
		rewrite: withoutKeyLoops,
	},
	{
		name: "a var in a catch that has its name counts as an assignment to that of the module",
		rewrite: withoutCatchVariables,
	},
	{
		name: "the object of a with can take what a var gets",
		rewrite: withoutNamedFunctions,
	},
	{
		name: "a CommonJS file with a loop or a call of its own functions at its very start has no place ahead of that",
		// A parameter of the file that is a function too gets that at the start as well.
		rewrite: ({ goal, text }) =>
			goal === "commonjs" &&
			(/^(?:for|while|do)\b/.test(text) ||
				(/^\S/.test(text) && FILE_PARAMETER_FUNCTION.test(text)))
				? ` ${text}`
				: undefined,
	},
	{
		name: "a private name as a value is no TypeScript, though a signature that has it is erased",
		covers: (input, found) => isTyped(input) && isVerdict(found),
		rewrite: ({ text }) => text.replace(/(?<![\w$.#]\s*)#[\w$]+(?=\s*[\])])/g, "0"),
	},
	{
		name: "an ! that a declaration can't have is no TypeScript, though it can be erased",
		covers: (input, found) => isTyped(input) && isVerdict(found),
		rewrite: withoutDefiniteAssignments,
	},
	{
		name: "the text of a delete that always throws is never shown",
		rewrite: ({ text }) => text.replace(/\bdelete(?=[\s(]*super\b)/g, "typeof"),
	},
	{
		name: "an eval outside of a scope can't reach what a pattern in it declares",
		covers: ({ text }) => /\beval\b/.test(text),
		rewrite: withReachablePatterns,
	},
	{
		name: "an optional link after arguments beside a spread keeps theirs to the parameters",
		rewrite: withoutSpreadLinks,
	},
	{
		name: "a load of any module is at another part of the code that does it",
		without: withoutLoadPlaces,
	},
	{
		name: "a call ahead of a function that is called eval isn't known to be of that",
		rewrite: withPossibleEvals,
	},
	{
		name: "what is left of a list without its constants has no eval",
		covers: ({ text }) => /\beval\b/.test(text),
		rewrite: withoutConstantLists,
	},
	{
		name: "a call can name a file where the control doesn't follow the loader or the text",
		covers: (_input, { path }) =>
			/^\$\.(?:(?:inputs|outline)\.|declarations\[|<module>@\d+\.identity$)/.test(path),
		// A module of the host is started in the body of the module, so there has to be one.
		rewrite: ({ goal, text }) => (goal === "module" ? `${text}\n0;` : undefined),
		proven: (input, candidate, control, options) =>
			loaderRequestComparison(input, candidate, control, options)?.control,
	},
	{
		name: "a call can make a loader where the control doesn't follow what makes them",
		covers: (input, _found, policy) => {
			const loaders = loadersOf(input, policy);
			if (loaders === undefined) return false;
			const { candidate, control } = loaders;
			return (
				[...candidate.sites.keys()].some((at) => !control.sites.has(at)) ||
				[...candidate.hosts].some((host) => !control.hosts.has(host))
			);
		},
		rewrite: ({ text }) => text.replace(/\b(createRequir|getBuiltinModul)e\b/g, "$1f"),
	},
	{
		name: "a function of a script that a later one replaces loads nothing",
		covers: (input, _found, policy) => {
			const loaders = loadersOf(input, policy);
			if (loaders === undefined) return false;
			const { candidate, control } = loaders;
			return (
				control.imports.length > candidate.imports.length ||
				[...control.sites.keys()].some((at) => !candidate.sites.has(at)) ||
				[...control.hosts].some((host) => !candidate.hosts.has(host))
			);
		},
		rewrite: withoutReplacedFunctions,
	},
	{
		name: "a text that is no path has no files next to it",
		covers: (input, _found, policy) => {
			const loaders = loadersOf(input, policy);
			return (
				loaders !== undefined &&
				[...loaders.control.sites].some(
					([at, base]) =>
						!loaders.candidate.sites.has(at) &&
						// The control takes an empty text for the file itself.
						(base === ""
							? /^[^()]*\(\s*(["'])\1\s*[,)]/.test(input.text.slice(at))
							: !/^(?:\/|file:)/.test(base)),
				)
			);
		},
		rewrite: ({ text }) =>
			text.replace(/\(\s*(["'])(?!\/|file:)[^"'\n]*\1(?=\s*[,)])/g, "(0"),
	},
	{
		name: "a call that can also be one of another function gets the text that it is written with",
		covers: (input, _found, policy) =>
			loadersOf(input, policy)?.candidate.imports.some(
				(record) => "written" in record && record.written !== undefined,
			) ?? false,
		// No text has an alias then.
		rewrite: ({ text }) =>
			text.replace(/(["'])(?!use strict\1)([^"'\\\n]+)\1/g, "$1$2!$1"),
	},
	{
		name: "a file that is only resolved can't run code early",
		covers: (_input, { group }) => group === "operands of ModuleRead",
		rewrite: ({ text }) => text.replace(/\.\s*resolve\b/g, ".resolvf"),
	},
	{
		name: "a loader that the head of a for statement only reads goes nowhere",
		rewrite: withoutLoopValues,
	},
	{
		name: "a member that a pattern or a loop assigns isn't read, also if it has the name of a loader",
		rewrite: withoutAssignedMembers,
	},
	{
		name: "a class, a function that is a var or a parameter of its own too, or what a catch gets can become a loader",
		rewrite: withoutLoaderNames,
	},
	{
		name: "adding to require passes it on",
		rewrite: ({ goal, text }) =>
			goal === "commonjs"
				? text.replace(
						/\b(require|module)\s*([-+*/%&|^]|\*\*|<<|>>>?)=(?!=)/g,
						"$1 = $1 $2 ",
					)
				: undefined,
	},
	{
		name: "a var leaves the require of the file until it is assigned",
		rewrite: withoutRequireVariables,
	},
	{
		name: "a parameter that is a var too hands on the loader that it gets",
		rewrite: withoutParameterVariables,
	},
	{
		name: "a built-in is a var of a block in a module",
		// The two agree on one outside of a block, so the candidate has to take both for the same.
		covers: (input, _found, policy) => {
			const untyped = withDeclaredBuiltIns(input);
			return (
				untyped !== undefined && differenceOf(input, policy, { untyped }) === undefined
			);
		},
		rewrite: withDeclaredBuiltIns,
	},
	{
		name: "a variable called undefined still tells the control that a built-in is there",
		covers: (_input, { path }) => path.startsWith("$.outline.lockedWrites"),
		rewrite: ({ text }) => text.replaceAll(/\bundefined\b/g, "undefinez"),
	},
	{
		name: "what is false is no reason for the control to skip what follows a ??",
		covers: (_input, { path }) => path.startsWith("$.outline.lockedWrites"),
		rewrite: (input) => withUnknownConditions(input, false),
	},
	{
		name: "what is false after an && can be null, so that the control skips too much after a ??",
		covers: (input, { path }, policy) => {
			if (!path.startsWith("$.outline.lockedWrites")) return false;
			const [candidate, control] = [lowerCandidateModule, lowerModuleDeclarations].map(
				(lower) => lockedWritesOf(input, policy, lower),
			);
			return candidate!.size > control!.size && candidate!.isSupersetOf(control!);
		},
		rewrite: (input) => withUnknownConditions(input, true),
	},
	{
		name: "a class that gets another value still counts as a class where a variable gets it",
		rewrite: withoutClassDeclarations,
	},
	{
		name: "a function called require has that of the file in itself",
		rewrite: ({ goal, text }) =>
			goal === "commonjs"
				? text.replace(/\bfunction(\s*\*?\s*)require(?=\s*\()/g, "function$1requirf")
				: undefined,
	},
	{
		name: "the name of an export of a whole module is no use of a loader",
		rewrite: ({ text }) => text.replace(/(\bexport\s*\*\s*as\s+)(?=[\w$])/g, "$1$0"),
	},
	{
		name: "a label, class member, function or variable called arguments is no use of it",
		rewrite: withoutArgumentsNames,
	},
	{
		name: "an eval can't name the arguments of a function where something lexical is called that",
		rewrite: ({ text }) =>
			/\beval\b/.test(text) && /\b(?:let|const|class)\b[^;]*\barguments\b/.test(text)
				? text.replace(/\barguments\b/g, "argumentz")
				: undefined,
	},
	{
		name: "the link of module?.require makes a block without any code",
		covers: (input, { path }, policy) => {
			const loaders = loadersOf(input, policy);
			return (
				path.startsWith("$.<commonjs>@") &&
				loaders !== undefined &&
				isDeepStrictEqual(loaders.candidate, loaders.control)
			);
		},
		rewrite: ({ goal, text }) =>
			goal === "commonjs"
				? text
						.replace(/\bmodule(\s*)\?\.(?=\s*require\b(?!\s*\?\.))/g, "module$1.")
						.replace(
							/\bmodule(\s*)\?\.(?=\s*\[\s*(["'])require\2\s*\](?!\s*\?\.))/g,
							"module$1",
						)
				: undefined,
	},
	{
		name: "an alias of the arguments that is called like a parameter or the function keeps their link",
		rewrite: withoutParameterAliases,
	},
	{
		name: "a call that gets the arguments can come before what is ahead of it in the source",
		rewrite: withoutLateCalls,
	},
	{
		name: "a slice of an empty array's method doesn't depend on what is called Array",
		rewrite: ({ text }) =>
			/\]\s*\.\s*slice\b/.test(text)
				? text.replace(/\bArray\b(?!\s*<)/g, "Arraz")
				: undefined,
	},
	{
		name: "a function of a static block that is a var too has one cell for both",
		rewrite: withoutStaticVariables,
	},
	{
		name: "the control takes a using at the top of a module for one that runs no code",
		// It asks the resource for its method, and a getter for that can call what comes later.
		rewrite: withCalledResources,
	},
	{
		name: "a getter can call a function with its own name before a using has given it that",
		rewrite: withoutNamedResources,
	},
	{
		name: "a function is there before one in the block of a catch with its name replaces it",
		rewrite: withoutCaughtFunctions,
	},
	{
		name: "a module that has the words import and meta counts as one that names its file",
		rewrite: ({ text }) =>
			/\bimport\b/.test(text) && !/\bimport\s*\.\s*meta\b/.test(text)
				? text.replaceAll("meta", "metb")
				: undefined,
	},
	{
		name: "a function in a field can take the this of either of two super calls",
		covers: (_input, { candidate, control }) =>
			candidate === "accepts" &&
			/^crashes: .*`this` changes after a closure/.test(control),
	},
	{
		name: "the cell of a class comes before what an optional call in parentheses needs",
		rewrite: ({ text }) =>
			text.includes("?.") ? text.replace(/\((?=\s*class\b)/g, "(0, ") : undefined,
	},
	{
		name: "a block at the start of a file opens before the list of what the file disposes of",
		rewrite: ({ text }) =>
			/^\S/.test(text) && /\busing\b/.test(text) ? ` ${text}` : undefined,
	},
	{
		name: "a call that names a file starts at its callee in parentheses, not at those",
		covers: (_input, { path }) => path.startsWith("$.outline.workerRequests"),
		rewrite: withoutCalleeParentheses,
	},
	{
		name: "a tag that is module.require in parentheses starts at those",
		rewrite: ({ goal, text }) =>
			goal === "commonjs"
				? text.replace(/\((\s*module\.require\s*)\)(?=\s*`)/g, " $1 ")
				: undefined,
	},
	{
		name: "a function in a block of a CommonJS file has the name of a built-in or a loader",
		rewrite: withBlockFunctionVars,
	},
	{
		name: "what follows the first argument of a call of async is at another place",
		rewrite: withoutAsyncCalls,
	},
	{
		name: "an empty pattern splits the text of its statement",
		rewrite: withoutEmptyPatterns,
	},
	{
		name: "a loader that a call returns is one that code uses if something is assigned to the call",
		// That is an error once it runs, so what the candidate has more is never loaded.
		covers: (_input, { path }) => path.startsWith("$.inputs.imports"),
		rewrite: withoutAssignedCalls,
	},
	{
		name: "a call for an asset has its own text and places, and no statement after the file imports it",
		covers: ({ text }) => text.includes(EMBED_SOURCE_MODULE),
		// The body of the module has the statement in the control, also if it is the only one.
		rewrite: ({ text }) => `${text}\n0;`,
		without: withoutEmbedText,
	},
	{
		name: "a list that gives a function for assets another value uses that without a call",
		covers: ({ text }, found) => text.includes(EMBED_SOURCE_MODULE) && isVerdict(found),
		rewrite: withoutAssignedAssets,
	},
	{
		name: "a function with a call for an asset seems to use the variables that its parameters hide",
		covers: ({ text }) => text.includes(EMBED_SOURCE_MODULE),
		rewrite: withoutHidingParameters,
	},
	{
		name: "a var of a script called process is that of the host",
		rewrite: ({ goal, text }) =>
			(goal === "sloppy" || goal === "strict") && /\bvar\b/.test(text)
				? text.replace(/\bprocess\b/g, "procesz")
				: undefined,
	},
	{
		name: "a pattern in a pattern checks its source ahead of a computed key",
		rewrite: withoutComputedFirstKeys,
	},
	{
		name: "a tag that starts with a call is called at its template",
		rewrite: withoutCallsInTags,
	},
	{
		name: "the optimizer loses the flow of a function called __proto__",
		rewrite: ({ text }) =>
			/\b(?:function\s*\*?|const|let|var)\s*\b__proto__\b/.test(text)
				? text.replaceAll("__proto__", "__prot0__")
				: undefined,
	},
];

const SEVERAL = "more than one of the others";

/** The name of the exclusion that a difference falls under. */
export function exclusionOf(
	input: SourceInput,
	found: Difference,
	policy: Policy = {},
	rounds = 3,
): string | undefined {
	// No other form of a program can say why this one fails.
	if (found.candidate.startsWith("crashes")) return undefined;
	const others: Array<Exclusion> = [];
	for (const exclusion of EXCLUSIONS) {
		const { name, covers, rewrite, without, proven } = exclusion;
		if (covers?.(input, found, policy) === false) continue;
		// Another form of the records can't say why there are none.
		if (isVerdict(found) && rewrite === undefined && without !== undefined) continue;
		if (rewrite === undefined && without === undefined && proven === undefined)
			return name;
		if (isEqualIn(input, [exclusion], policy)) return name;
		if (isVerdict(found) && rounds > 0) {
			// What one form explains can hide a difference of the records, or another verdict.
			const text = rewrite?.(input);
			const next = { ...input, text: text ?? input.text };
			const left = text === undefined ? undefined : differenceOf(next, policy);
			const isOther =
				left?.candidate !== found.candidate || left.control !== found.control;
			if (left !== undefined && isOther)
				return exclusionOf(next, left, policy, rounds - 1) && SEVERAL;
		}
		others.push(exclusion);
	}
	if (isEqualIn(input, others, policy)) return SEVERAL;
	// What a program is rejected for hides the differences of its records.
	const text = others.reduce(
		(last, { rewrite }) => rewrite?.({ ...input, text: last }) ?? last,
		input.text,
	);
	if (text === input.text || rounds === 0) return undefined;
	const next = { ...input, text };
	const left = differenceOf(next, policy);
	if (left?.path === found.path && left.candidate === found.candidate) return undefined;
	if (left === undefined) return undefined;
	return exclusionOf(next, left, policy, rounds - 1) && SEVERAL;
}

/** Whether the frontends accept a program and agree on it in the form that `exclusions` give it. */
function isEqualIn(
	input: SourceInput,
	exclusions: ReadonlyArray<Exclusion>,
	policy: Policy,
): boolean {
	let { text } = input;
	let without = (module: LoweredModule) => module;
	let proven: Comparison["proven"];
	for (const { rewrite, without: next, proven: proof } of exclusions) {
		text = rewrite?.({ ...input, text }) ?? text;
		proven ??= proof;
		if (next === undefined) continue;
		const last = without;
		without = (module) => next(last(module));
	}
	const written = { ...input, text };
	const isSame =
		text === input.text &&
		exclusions.every((each) => each.without === undefined && each.proven === undefined);
	if (isSame || differenceOf(written, policy, { without, proven }) !== undefined)
		return false;
	const outcome = observe(written, () =>
		lowerCandidateModule(input.file, "dependency", text, {
			...analyzeOptions(input.goal),
			...policy,
		}),
	);
	// A form that isn't valid code would hide what differs. What the host lacks is told later.
	return (
		outcome.status === "accepted" ||
		(outcome.status === "rejected" && outcome.kind === "unsupported")
	);
}

/** The program without the semicolons that are statements of their own, unless `text` has them. */
function withoutEmptyStatements(input: SourceInput, text: string): string {
	const root = readSyntaxFor(input.file, input.goal)(input.text);
	let kept = input.text;
	for (const { kind, start, end } of root === undefined ? [] : spansIn(root))
		if (kind === "EmptyStatement" && text[start] !== ";")
			kept = kept.slice(0, start) + " ".repeat(end - start) + kept.slice(end);
	return kept;
}

const isVariables = ({ text }: SourceInput, { kind, start }: SyntaxSpan) =>
	kind === "VariableDeclaration" && /^var\b/.test(text.slice(start));

/** Makes assignments of the variables of a `var` in its place in a `parent`. */
function insertAssignments(
	input: SourceInput,
	parent: SyntaxSpan,
	variables: SyntaxSpan,
	insert: Insert,
): void {
	// The head of a loop takes no `0, `, and what an assignment sets has no type.
	const isHead =
		/^For(?:In|Of)Statement$/.test(parent.kind) && variables.field === "left";
	insert(variables.start, isHead ? "   " : "0, ", variables.start + 3);
	const erased = erasedSource(input);
	for (const {
		children: [id],
	} of variables.children) {
		const [blank] = /^\s*/.exec(erased.slice(id!.end))!;
		insert(id!.end, blank, id!.end + blank.length);
	}
}

/** The names that a declaration or a pattern gives a value. */
function boundIn({ text }: SourceInput, target: SyntaxSpan): Array<string> {
	const names: Array<string> = [];
	const pending = [target];
	for (const { kind, start, end, children } of pending) {
		if (kind === "Identifier") names.push(text.slice(start, end));
		else
			pending.push(
				...children.filter(({ field }) => !["init", "right", "key"].includes(field)),
			);
	}
	return names;
}

/** The variables that a module exports by their names. */
function listedExports(text: string): Array<string> {
	return Array.from(text.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from\b)/g), ([, names]) =>
		names!.split(","),
	)
		.flat()
		.map((name) => name.trim().split(/\s/)[0]!);
}

/**
 * The program with expressions for the `var`s in each `catch`, which leaves the same assignments,
 * or nothing if there are none.
 */
function withoutCatchVariables(input: SourceInput): string | undefined {
	const root = readSyntaxFor(input.file, input.goal)(input.text);
	let variables = "";
	const functions = new Set(
		(root?.children ?? [])
			.filter(({ kind }) => kind === "FunctionDeclaration")
			.map(({ children: [name] }) => input.text.slice(name!.start, name!.end)),
	);
	const exported = new Set(
		listedExports(input.text).filter(
			(name) =>
				!functions.has(name) &&
				!new RegExp(`\\bimport\\b[^;"']*\\b${name}\\b`).test(input.text),
		),
	);
	const text = edited(input, (clause, insert) => {
		if (clause.kind !== "CatchClause") return;
		for (const parent of spansIn(clause))
			for (const child of parent.children)
				if (isVariables(input, child)) {
					insertAssignments(input, parent, child, insert);
					for (const name of boundIn(input, child))
						if (exported.has(name)) variables += `\nvar ${name};`;
				}
	});
	// What a module exports still has to be there.
	return text === undefined ? undefined : text + variables;
}

/**
 * The program where each function that a `var` in a `with` starts with is the last of two
 * expressions, so that it doesn't count as the value of its name, or nothing if there are none.
 */
function withoutNamedFunctions(input: SourceInput): string | undefined {
	const seen = new Set<number>();
	return edited(input, (statement, insert) => {
		if (statement.kind !== "WithStatement") return;
		for (const declaration of spansIn(statement)) {
			if (!isVariables(input, declaration)) continue;
			for (const { field, kind, start, end } of declaration.children.flatMap(
				({ children }) => children,
			)) {
				if (field !== "init" || !/Function/.test(kind) || seen.has(start)) continue;
				seen.add(start);
				insert(start, "(0, ");
				insert(end, ")");
			}
		}
	});
}

/** The script without each of its functions that has the name of a later one. */
function withoutReplacedFunctions(input: SourceInput): string | undefined {
	if (input.goal !== "sloppy" && input.goal !== "strict") return undefined;
	return edited(input, ({ kind, children }, insert) => {
		if (kind !== "Program") return;
		const later = new Set<string>();
		for (const { kind, start, end, children: parts } of children.toReversed()) {
			const name = parts.find(({ field }) => field === "id");
			if (kind !== "FunctionDeclaration" || name === undefined) continue;
			const written = input.text.slice(name.start, name.end);
			if (later.has(written)) insert(start, " ".repeat(end - start), end);
			later.add(written);
		}
	});
}

/** The program where each function that a `using` declares is the last of two expressions. */
function withoutNamedResources(input: SourceInput): string | undefined {
	return edited(input, ({ kind, start, children }, insert) => {
		if (
			kind !== "VariableDeclaration" ||
			!/^(?:await\s+)?using\b/.test(input.text.slice(start))
		)
			return;
		for (const { children: parts } of children)
			for (const { field, kind, start, end } of parts)
				if (field === "init" && /Function/.test(kind)) {
					insert(start, "(0, ");
					insert(end, ")");
				}
	});
}

/** The program with another name for what a `catch` gets where a function in its block has that. */
function withoutCaughtFunctions(input: SourceInput): string | undefined {
	const written = ({ start, end }: SyntaxSpan) => input.text.slice(start, end);
	return edited(input, (clause, insert) => {
		const param = clause.children.find(({ field }) => field === "param");
		if (clause.kind !== "CatchClause" || param?.kind !== "Identifier") return;
		const isReplaced = spansIn(clause).some(
			({ kind, children: [name] }) =>
				kind === "FunctionDeclaration" &&
				name !== undefined &&
				written(name) === written(param),
		);
		if (isReplaced) insert(param.start, `${written(param)}$0`, param.end);
	});
}

/** The program where the first and last part of each `for` head give 0, or nothing without any. */
function withoutLoopValues(input: SourceInput): string | undefined {
	const root = readSyntaxFor(input.file, input.goal)(input.text);
	const ends: Array<number> = [];
	for (const { kind, children } of root === undefined ? [] : spansIn(root)) {
		if (kind !== "ForStatement") continue;
		const body = children.find(({ field }) => field === "body")!;
		// Parentheses around a part are outside of its node.
		for (const { field, kind, end } of children)
			if (field === "init" && kind !== "VariableDeclaration")
				ends.push(input.text.indexOf(";", end));
			else if (field === "update") ends.push(input.text.lastIndexOf(")", body.start - 1));
	}
	let { text } = input;
	for (const end of ends.sort((left, right) => right - left))
		text = `${text.slice(0, end)}, 0${text.slice(end)}`;
	return ends.length === 0 ? undefined : text;
}

/** The program with another name for each member that a pattern or a loop gives a new loader. */
function withoutAssignedMembers(input: SourceInput): string | undefined {
	return edited(input, ({ kind, children }, insert) => {
		const isLoop = /^For(?:In|Of)Statement$/.test(kind);
		if (!isLoop && !/Pattern$|^RestElement$/.test(kind)) return;
		// What a loop goes over and what a pattern falls back on are read.
		const targets = children
			.filter(({ field }) => !["right", "body"].includes(field))
			.flatMap((child) =>
				child.kind === "Property"
					? child.children.filter(({ field }) => field === "value")
					: [child],
			);
		for (const target of targets) {
			const property = target.children.find(({ field }) => field === "property");
			if (target.kind !== "MemberExpression" || property === undefined) continue;
			if (LOADER_MEMBER.test(input.text.slice(property.start, property.end)))
				insert(property.start, "$0", property.end);
		}
	});
}

/** What parentheses and braces have in them, to a depth that written programs seldom pass. */
const NESTED = Array.from({ length: 5 }).reduce<string>(
	(inner) => String.raw`(?:[^(){}]|\(${inner}*\)|\{${inner}*\})`,
	"[^(){}]",
);
const BRACKETED = Array.from({ length: 3 }).reduce<string>(
	(inner) => String.raw`(?:[^[\]]|\[${inner}*\])`,
	String.raw`[^[\]]`,
);
/** Type parameters, which can have arrows in them. */
const PARAMETERIZED = Array.from({ length: 3 }).reduce<string>(
	(inner) => String.raw`<(?:[^<>]|=>|${inner})*>`,
	"<(?:[^<>]|=>)*>",
);
/** A type of a result. A brace after anything but these opens a body. */
const RESULT = String.raw`:(?:[^{}=;]|=>|(?<=(?:[:|&<,([]|=>)\s*)\{${NESTED}*\})*`;
const MODIFIERS = String.raw`(?:(?:public|private|protected|static|override|async)\s+)*`;
const MEMBER_NAME = String.raw`#?[\w$]+|"[^"]*"|'[^']*'|\[${BRACKETED}*\]`;
const SIGNATURE = new RegExp(
	String.raw`(?<![\w$])(function\b\s*)?(${MODIFIERS})(\*\s*|[gs]et\s+)?(${MEMBER_NAME}|(?<=\bfunction\s*\*?\s*))\s*(?:${PARAMETERIZED})?\s*\(${NESTED}*\)\s*(?:${RESULT})?$`,
	"g",
);
/** The start of what can be the function of the signature ahead of it. */
const NEXT_FUNCTION = new RegExp(
	String.raw`^;?\s*(?:(?:export|default|async)\s+)*function\s*\*?\s*([\w$]*)\s*[<(]`,
);
const NEXT_METHOD = new RegExp(
	String.raw`^;?\s*(${MODIFIERS})\*?\s*(${MEMBER_NAME})\s*\??\s*[<(]`,
);
const COMMENT = /\/\*[^]*?\*\/|\/\/.*/g;

/** The program with a semicolon ahead of each type that the candidate leaves one of. */
function withSemicolons({ goal, text }: SourceInput): string | undefined {
	const program = parseProgram(text, {
		goal: goal === "module" ? "module" : "script",
		commonJS: goal === "commonjs",
		strict: goal === "strict",
		dialect: "typescript",
		names: new NameTable(0),
	});
	if (program instanceof Rejection || program.typeEdits === undefined) return undefined;
	const { ranges, replacements } = program.typeEdits.columns;
	const starts = ranges.filter(
		(_, index) => index % 2 === 0 && replacements[index / 2] === ";",
	);
	return starts.length === 0
		? undefined
		: starts.reduceRight(
				(written, start) => `${written.slice(0, start)};${written.slice(start)}`,
				text,
			);
}

/** Where and why the parser of the candidate rejects a program, if that is what does. */
function rejectionOf({ file, goal, text }: SourceInput): Rejection | undefined {
	try {
		lowerCandidateModule(file, "dependency", text, analyzeOptions(goal));
	} catch (error) {
		if (error instanceof Rejection) return error;
		// A call for an asset that the build can't read, which comes after the parser.
		if (!(error instanceof CompileError)) throw error;
	}
	return undefined;
}

/** The name that a member has as a property, if its text says that. */
function propertyName(written: string): string {
	const [, text = written] =
		/^\[\s*(["'`].*["'`]|-?[.\d][\w.]*)\s*\]$/.exec(written) ?? [];
	return /^-?[.\d]/.test(text)
		? String(Number(text.replaceAll("_", "")))
		: text.replace(/^(["'`])(.*)\1$/, "$2");
}

/** The signature that ends a text, if the control leaves nothing of it but a semicolon. */
function erasedSignature(ahead: string, erased: string) {
	SIGNATURE.lastIndex = 0;
	for (;;) {
		const found = SIGNATURE.exec(ahead);
		if (found === null) return undefined;
		const [, isFunction = "", modifiers = "", kind = "", name = ""] = found;
		const nameStart = found.index + isFunction.length + modifiers.length + kind.length;
		const nameEnd = nameStart + name.length;
		if (/^[\s;]*$/.test(erased.slice(found.index, nameEnd)))
			return { isFunction: isFunction !== "", modifiers, kind, name, nameEnd };
		// A call ahead of it can look like the start of it, with the rest for its result.
		SIGNATURE.lastIndex = found.index + 1;
	}
}

/**
 * The program with a body for each signature that the control erases, and with a name that
 * nothing else has, unless the function of one comes right after it.
 */
function withoutSignatures(input: SourceInput): string | undefined {
	let { text } = input;
	for (let count = 0; ; count++) {
		const rejection = rejectionOf({ ...input, text });
		if (rejection === undefined || text[rejection.start] === "{") break;
		const ahead = text.slice(0, rejection.start);
		const behind = text.slice(rejection.start);
		const erased = observe(input, () => erasedSource({ ...input, text }));
		if (erased.status !== "accepted") break;
		const [taken = ""] = /^[\w$]+/.exec(behind) ?? [];
		if (/\bfunction\s*$/.test(ahead) && taken !== "") {
			// Something else has its name, which is told ahead of what the signature lacks.
			const functions = text.matchAll(/\bfunction\s*\*?\s*([\w$]+)/g);
			const isErased = /^\s*$/.test(
				erased.value.slice(ahead.length, ahead.length + taken.length),
			);
			if (!isErased || [...functions].filter(([, name]) => name === taken).length > 1)
				break;
			text = `${ahead}${taken}$${count}${behind.slice(taken.length)}`;
			continue;
		}
		const signature = erasedSignature(ahead, erased.value);
		if (signature === undefined) break;
		const { isFunction, modifiers, kind, name, nameEnd } = signature;
		const plain = behind.replaceAll(COMMENT, (comment) => " ".repeat(comment.length));
		const [, first = "", second = ""] =
			(isFunction ? NEXT_FUNCTION : NEXT_METHOD).exec(plain) ?? [];
		const isStatic = (words: string) => /\bstatic\b/.test(words);
		const isNext = isFunction
			? first === name
			: propertyName(second) === propertyName(name) &&
				isStatic(first) === isStatic(modifiers);
		// A generator or an accessor has no signatures, whatever comes after it.
		if (kind === "" && isNext) return undefined;
		const suffix = /^#?[a-z_$]/i.test(name) ? `$${count}` : "";
		text = `${ahead.slice(0, nameEnd)}${suffix}${ahead.slice(nameEnd)}{}${behind}`;
	}
	return text === input.text ? undefined : text;
}

/** The start of a static field, or of a variable, which has no `!` in the head of a loop. */
const UNASSERTED = /\bstatic\s[^;={}\n]*$|\bfor\s*\(\s*(?:var|let|const)\s+[\w$]+\s*$/;

/** The program without each `!` that only a declaration with a type and no value can have. */
function withoutDefiniteAssignments(input: SourceInput): string | undefined {
	let { text } = input;
	for (;;) {
		const rejection = rejectionOf({ ...input, text });
		if (rejection === undefined) break;
		const ahead = text
			.slice(0, rejection.start)
			.replaceAll(COMMENT, (comment) => " ".repeat(comment.length));
		const next = text[rejection.start];
		let at = -1;
		if (next === "!" && UNASSERTED.test(ahead)) at = rejection.start;
		else if (next !== ":" && rejection.message.includes("definite assignment"))
			at = ahead.search(next === "=" ? /!\s*(?::[^!;]*)?$/ : /!\s*$/);
		if (at === -1) break;
		text = `${text.slice(0, at)} ${text.slice(at + 1)}`;
	}
	return text === input.text ? undefined : text;
}

/** The program with a `let` for each class declaration and for what each `catch` gets. */
function withoutLoaderNames(input: SourceInput): string | undefined {
	if (!LOADER_NAME.test(input.text)) return undefined;
	const variables = new Set(
		Array.from(input.text.matchAll(/\bvar\b[^=;]*/g), ([text]) =>
			text.match(/[\w$]+/g)!,
		).flat(),
	);
	const exported = new Set(listedExports(input.text));
	return edited(input, ({ kind, start, end, children }, insert) => {
		const part = (field: string) => children.find((child) => child.field === field);
		const name = part("id") ?? part("param");
		if (name === undefined) return;
		const written = input.text.slice(name.start, name.end);
		const isOther =
			variables.has(written) ||
			children.some(
				(child) =>
					child.field === "params" &&
					new RegExp(`\\b${written}\\b`).test(input.text.slice(child.start, child.end)),
			);
		if (kind === "FunctionDeclaration" && isOther) {
			insert(name.end, "$0");
			// What a module exports still has to be there.
			if (exported.delete(written)) insert(input.text.length, `\nvar ${written};`);
		}
		if (kind === "ClassDeclaration") {
			insert(start, `let ${written} = `);
			insert(end, ";");
		} else if (kind === "CatchClause" && !/\bcatch\b/.test(written)) {
			insert(name.start, "$0", name.end);
			insert(part("body")!.start + 1, ` let ${written} = $0;`);
		}
	});
}

/** The program with blanks for the parentheses around a name or a member that is called. */
function withoutCalleeParentheses(input: SourceInput): string | undefined {
	return edited(input, ({ kind, start, children: [callee] }, insert) => {
		// The object of a member that is called starts where the callee does.
		if (kind !== "CallExpression" && kind !== "MemberExpression") return;
		if (callee === undefined || callee.start === start) return;
		if (callee.kind !== "Identifier" && callee.kind !== "MemberExpression") return;
		const ahead = input.text.slice(start, callee.start);
		const behind = /^[\s)]*/.exec(input.text.slice(callee.end))![0];
		insert(start, ahead.replaceAll("(", " "), callee.start);
		insert(callee.end, behind.replaceAll(")", " "), callee.end + behind.length);
	});
}

/** The program where each `var` of a static block with the name of a function there assigns that. */
function withoutStaticVariables(input: SourceInput): string | undefined {
	return edited(input, (block, insert) => {
		if (block.kind !== "StaticBlock") return;
		const functions = new Set(
			block.children.flatMap(({ kind, children }) =>
				kind === "FunctionDeclaration"
					? children.slice(0, 1).map(({ start, end }) => input.text.slice(start, end))
					: [],
			),
		);
		for (const parent of spansIn(block))
			for (const child of parent.children)
				if (
					isVariables(input, child) &&
					boundIn(input, child).some((name) => functions.has(name))
				)
					insertAssignments(input, parent, child, insert);
	});
}

/** The module with a `let` for each class declaration. */
function withoutClassDeclarations(input: SourceInput): string | undefined {
	if (input.goal !== "module") return undefined;
	return edited(input, ({ kind, start, end, children }, insert) => {
		const name = children.find(({ field }) => field === "id");
		if (kind !== "ClassDeclaration" || name === undefined) return;
		if (/\bdefault\s*$/.test(input.text.slice(0, start))) return;
		insert(start, `let ${input.text.slice(name.start, name.end)} = `);
		insert(end, ";");
	});
}

/** The program with an `eval` in each scope that starts with a pattern of its own names. */
function withReachablePatterns(input: SourceInput): string | undefined {
	return edited(input, ({ kind, children }, insert) => {
		for (const child of children) {
			if (child.kind !== "VariableDeclaration" || isVariables(input, child)) continue;
			if (!child.children.some(({ children: [id] }) => id?.kind === "ArrayPattern"))
				continue;
			const body = children.find(({ field }) => field === "body");
			if (/^For/.test(kind) && body !== undefined) {
				insert(body.start, "{ eval(); ");
				insert(body.end, " }");
			} else if (/^(?:Program|BlockStatement|StaticBlock|SwitchCase)$/.test(kind))
				insert(child.end, "; eval();");
		}
	});
}

/** The program where a constant called `eval` can be the real one for the calls ahead of it. */
function withPossibleEvals(input: SourceInput): string | undefined {
	return edited(input, ({ kind, start, children }, insert) => {
		if (kind !== "VariableDeclaration" || !input.text.startsWith("const", start)) return;
		for (const { children: parts } of children) {
			const [id, value] = parts;
			if (id === undefined || value === undefined || !/Function/.test(value.kind))
				continue;
			if (input.text.slice(id.start, id.end) !== "eval") continue;
			if (!/\beval\s*\(/.test(input.text.slice(0, start))) continue;
			insert(value.start, "(0, ");
			insert(value.end, ")");
		}
	});
}

/** The program where an argument that links to the arguments after a spread is part of a list. */
function withoutSpreadLinks(input: SourceInput): string | undefined {
	const isLink = ({ start, end }: SyntaxSpan) =>
		/^[\s(]*arguments[\s)]*\?\./.test(input.text.slice(start, end));
	return edited(input, ({ kind, children }, insert) => {
		if (kind !== "CallExpression") return;
		const spread = children.findIndex((child) => child.kind === "SpreadElement");
		for (const child of spread < 0 ? [] : children.slice(spread + 1)) {
			if (!isLink(child)) continue;
			insert(child.start, "(0, ");
			insert(child.end, ")");
		}
	});
}

/** The program where nothing tells what is ahead of a `??`, if that can or can't be nullish. */
function withUnknownConditions(
	input: SourceInput,
	canBeNullish: boolean,
): string | undefined {
	const operatorOf = ({ children: [left, right] }: SyntaxSpan) =>
		/(?:\?\?|&&|\|\|)/.exec(input.text.slice(left!.end, right!.start))?.[0];
	const isBuiltIn = ({ start, end }: SyntaxSpan) => {
		const path = input.text
			.slice(start, end)
			.replace(/\[\s*(["'`])([\w$]+)\1\s*\]/g, ".$2")
			.replace(/[\s()]/g, "");
		return lockedPathKind(path.replace(/^(?:globalThis\.)+/, "")) !== undefined;
	};
	const isCondition = (span: SyntaxSpan): boolean => {
		if (span.kind === "UnaryExpression") return input.text[span.start] === "!";
		if (span.kind !== "LogicalExpression") return span.kind === "BinaryExpression";
		const [left, right] = span.children;
		if (operatorOf(span) !== "&&") return isCondition(right!);
		return (
			isFalse(left!) || (isCondition(right!) && (isCondition(left!) || isBuiltIn(left!)))
		);
	};
	const isFalse = (span: SyntaxSpan) => {
		const [skipped, reached] = ["&&", "||"].map((operator) => {
			const text = `(${input.text.slice(span.start, span.end)}) ${operator} (Math.random = 1);`;
			return lockedWritesOf({ ...input, text }, {}, lowerModuleDeclarations).size;
		});
		return isCondition(span) && skipped === 0 && reached === 1;
	};
	return edited(input, (span, insert) => {
		if (span.kind !== "LogicalExpression" || operatorOf(span) !== "??") return;
		const left = span.children[0]!;
		const isKnown = isCondition(left);
		if (canBeNullish ? isKnown || left.kind !== "LogicalExpression" : !isKnown) return;
		insert(left.start, "$0(");
		insert(left.end, ")");
	});
}

/** The module where each `using` at its top gets its resource from a call, which can run any code. */
function withCalledResources(input: SourceInput): string | undefined {
	return edited(input, (program, insert) => {
		if (program.kind !== "Program") return;
		for (const { kind, start, children } of program.children) {
			if (kind !== "VariableDeclaration" || !/^using\b/.test(input.text.slice(start)))
				continue;
			for (const { children: parts } of children)
				for (const { field, start, end } of parts) {
					if (field !== "init") continue;
					insert(start, "$0(");
					insert(end, ")");
				}
		}
	});
}

/** The module with other names for what it imports for assets where a list is assigned to that. */
function withoutAssignedAssets(input: SourceInput): string | undefined {
	const nameOf = ({ start, end }: SyntaxSpan) => input.text.slice(start, end);
	const imported = new Set(
		Array.from(
			input.text.matchAll(/\bimport\b([^;"'`]*?)\bfrom\s*(["'])maligator:assets\2/g),
			([, names]) => names!.match(/[\w$]+/g) ?? [],
		).flat(),
	);
	return edited(input, ({ kind, children }, insert) => {
		if (!/^(?:Array|Assignment)Pattern$|^RestElement$/.test(kind)) return;
		for (const child of children)
			if (child.kind === "Identifier" && child.field !== "right")
				if (imported.has(nameOf(child))) insert(child.end, "$0");
	});
}

/** The module with a `var` at its top for each one in a block there that hides a built-in. */
function withDeclaredBuiltIns(input: SourceInput): string | undefined {
	if (input.goal !== "module") return undefined;
	const root = readSyntaxFor(input.file, input.goal)(input.text);
	const names = new Set<string>();
	const pending = [...(root?.children ?? [])];
	for (const span of pending)
		if (!/Function|^Class|^(?:Method|Property)Definition$/.test(span.kind)) {
			if (isVariables(input, span))
				for (const name of boundIn(input, span))
					if (Object.hasOwn(globalThis, name)) names.add(name);
			pending.push(...span.children);
		}
	return names.size === 0 ? undefined : `${input.text}; var ${[...names].join(", ")};`;
}

/** The module with other names for parameters that are called like one of its variables. */
function withoutHidingParameters(input: SourceInput): string | undefined {
	const written = ({ start, end }: SyntaxSpan) => input.text.slice(start, end);
	const wordsIn = (spans: ReadonlyArray<SyntaxSpan>) =>
		spans.flatMap((span) => written(span).match(/[\w$]+/g) ?? []);
	const partsOf = (span: SyntaxSpan, name: string) =>
		span.children.filter(({ field }) => field === name);
	return edited(input, (program, insert) => {
		if (program.kind !== "Program") return;
		const declared = new Set(
			program.children.flatMap((statement) =>
				[
					statement,
					...statement.children,
					...statement.children.flatMap((each) => each.children),
				].flatMap((each) => wordsIn(partsOf(each, "id"))),
			),
		);
		const renamed = new Set<number>();
		for (const span of spansIn(program)) {
			const hiding = wordsIn(partsOf(span, "params")).filter((name) =>
				declared.has(name),
			);
			for (const inner of hiding.length === 0 ? [] : spansIn(span))
				if (
					inner.kind === "Identifier" &&
					hiding.includes(written(inner)) &&
					!partsOf(span, "id").includes(inner) &&
					!renamed.has(inner.end)
				) {
					renamed.add(inner.end);
					insert(inner.end, "$1");
				}
		}
	});
}

/** The module with a statement for each constant that it declares. */
function withoutConstantLists(input: SourceInput): string | undefined {
	return edited(input, ({ kind, children }, insert) => {
		if (kind !== "Program") return;
		for (const statement of children) {
			const list = statement.kind.startsWith("Export")
				? statement.children[0]
				: statement;
			if (list?.kind !== "VariableDeclaration") continue;
			const [keywords] = /^(?:export\s+)?const\b|^/.exec(
				input.text.slice(statement.start),
			)!;
			if (keywords === "") continue;
			for (const [index, { end }] of list.children.slice(0, -1).entries()) {
				const { start } = list.children[index + 1]!;
				const comma = input.text.slice(end, start).replace(",", `; ${keywords} `);
				insert(end, comma, start);
			}
		}
	});
}

/** The program with a declaration of the `var` of each block function called as a built-in. */
function withBlockFunctionVars(input: SourceInput): string | undefined {
	if (input.goal !== "commonjs") return undefined;
	const written = ({ start, end }: SyntaxSpan) => input.text.slice(start, end);
	return edited(input, ({ kind, end, children }, insert) => {
		const body = /Function/.test(kind)
			? children.find(({ field }) => field === "body")
			: undefined;
		if (kind !== "Program" && body?.kind !== "BlockStatement") return;
		const statements = body?.children ?? children;
		const lexicalIn = (spans: ReadonlyArray<SyntaxSpan>) =>
			spans
				.filter((child) => child.kind === "VariableDeclaration")
				.filter((child) => /^(?:let|const)\b/.test(written(child)))
				.flatMap((child) => boundIn(input, child));
		/** The statements of the function, each with the names that are lexical around it. */
		const inner = statements
			.filter((statement) => !/Function/.test(statement.kind))
			.map((span) => ({ span, hidden: new Set(lexicalIn(statements)) }));
		for (const { span, hidden } of inner)
			if (/^(?:Function|Arrow|Method|Property|Static|Class)/.test(span.kind)) {
				const name = span.children.find(({ field }) => field === "id");
				if (span.kind !== "FunctionDeclaration" || name === undefined) continue;
				if (hidden.has(written(name))) continue;
				if (LOCKED_MEMBERS.has(written(name)) || LOADER_NAME.test(input.text))
					insert(body === undefined ? end : body.end - 1, `;var ${written(name)};`);
			} else {
				const around = new Set([...hidden, ...lexicalIn(span.children)]);
				inner.push(...span.children.map((child) => ({ span: child, hidden: around })));
			}
	});
}

/** The program where each `var` that has the name `require` is only an assignment, if anything. */
function withoutRequireVariables(input: SourceInput): string | undefined {
	if (input.goal !== "commonjs") return undefined;
	const isRequire = ({ children: [id] }: SyntaxSpan) =>
		id !== undefined && /\brequire\b/.test(input.text.slice(id.start, id.end));
	return edited(input, (span, insert) => {
		for (const child of span.children) {
			if (!isVariables(input, child) || !child.children.some(isRequire)) continue;
			insertAssignments(input, span, child, insert);
		}
	});
}

/** The program with other names for labels, class members and functions called `arguments`. */
function withoutArgumentsNames(input: SourceInput): string | undefined {
	return edited(input, (span, insert) => {
		const isMember = /^(?:Method|Property)Definition$/.test(span.kind);
		for (const { field, start, end } of span.children) {
			// The functions in the scope of a variable have their own.
			if (field === "id" && span.kind === "VariableDeclarator")
				for (const { index } of input.text
					.slice(start, end)
					.matchAll(/\barguments\b(?!\s*:)/g))
					insert(start + index, "argumentz", start + index + "arguments".length);
			const isName =
				field === "label" ||
				(field === "id" && span.kind === "FunctionDeclaration") ||
				(isMember &&
					field === "key" &&
					!/\[\s*$/.test(input.text.slice(span.start, start)));
			if (isName && input.text.slice(start, end) === "arguments")
				insert(start, "argumentz", end);
		}
	});
}

/** The program where a `var` that has the name of a parameter is an assignment to that. */
function withoutParameterVariables(input: SourceInput): string | undefined {
	if (!LOADER_NAME.test(input.text)) return undefined;
	const parameters = new Set<string>();
	return edited(input, (span, insert) => {
		for (const child of span.children) {
			if (child.field === "params")
				for (const name of boundIn(input, child)) parameters.add(name);
			else if (
				isVariables(input, child) &&
				boundIn(input, child).some((name) => parameters.has(name))
			)
				insertAssignments(input, span, child, insert);
		}
	});
}

/** The program where no variable starts out as the arguments and is called like a parameter. */
function withoutParameterAliases(input: SourceInput): string | undefined {
	const nameOf = ({ start, end }: SyntaxSpan) => input.text.slice(start, end);
	const parameters = new Set(
		input.goal === "commonjs" ? Object.keys(CommonJSParameter) : [],
	);
	return edited(input, ({ kind, children }, insert) => {
		for (const child of children)
			if (
				child.field === "params" ||
				(child.field === "id" && kind === "FunctionExpression")
			)
				for (const { start, end } of spansIn(child))
					parameters.add(input.text.slice(start, end));
		const [id, init] = children;
		if (kind !== "VariableDeclarator" || init === undefined) return;
		if (nameOf(init) !== "arguments" || !parameters.has(nameOf(id!))) return;
		insert(init.start, "(0, ");
		insert(init.end, ")");
	});
}

/** The program where the arguments go anywhere in a class, a pattern or a `switch`. */
function withoutLateCalls(input: SourceInput): string | undefined {
	const seen = new Set<number>();
	return edited(input, (span, insert) => {
		const isOutOfOrder =
			/^(?:Class|SwitchStatement$)/.test(span.kind) ||
			span.children.some(({ kind }) => /^(?:Array|Object)Pattern$/.test(kind));
		if (!isOutOfOrder) return;
		for (const { kind, children } of spansIn(span)) {
			if (kind !== "CallExpression") continue;
			for (const { start, end } of children) {
				if (input.text.slice(start, end) !== "arguments" || seen.has(start)) continue;
				seen.add(start);
				insert(start, "(0, ");
				insert(end, ")");
			}
		}
	});
}

/** The program where each function called `async` has another name. */
function withoutAsyncCalls(input: SourceInput): string | undefined {
	return edited(input, ({ kind, children }, insert) => {
		const callee = children.find(({ field }) => field === "callee");
		if (kind === "CallExpression" && callee?.kind === "Identifier")
			if (input.text.startsWith("async", callee.start))
				insert(callee.start, "asynk", callee.start + 5);
	});
}

/** The strict program where no function in a block has the name of a parameter around it. */
function withoutParameterNames(input: SourceInput): string | undefined {
	if (input.goal !== "module") return undefined;
	const named = new Set<number>();
	return edited(input, (span, insert) => {
		const parameters = new Set(
			span.children.flatMap((child) =>
				child.field === "params" ? boundIn(input, child) : [],
			),
		);
		if (parameters.size === 0) return;
		for (const { kind, children } of spansIn(span)) {
			const id = children.find(({ field }) => field === "id");
			if (kind !== "FunctionDeclaration" || id === undefined || named.has(id.end))
				continue;
			if (!parameters.has(input.text.slice(id.start, id.end))) continue;
			named.add(id.end);
			insert(id.end, "$0");
		}
	});
}

/** The program where each key of an object that is a number is the text of that number. */
function withoutNumericKeys(input: SourceInput): string | undefined {
	return edited(input, ({ kind, children: [key] }, insert) => {
		if (kind !== "Property" || !key || !/^[.\d]/.test(input.text[key.start]!)) return;
		const value = Number(input.text.slice(key.start, key.end).replace(/n$/, ""));
		insert(key.start, JSON.stringify(String(value)), key.end);
	});
}

/** The program with a name in each empty pattern of a `var`. */
function withoutEmptyPatterns(input: SourceInput): string | undefined {
	return edited(input, (declaration, insert) => {
		if (!isVariables(input, declaration)) return;
		for (const { children } of declaration.children)
			for (const part of children)
				if (part.field === "id")
					for (const { kind, start, children } of spansIn(part))
						if (/^(?:Array|Object)Pattern$/.test(kind) && children.length === 0)
							insert(start + 1, "$0");
	});
}

/** The program with a plain key ahead of a computed one that opens a pattern. */
function withoutComputedFirstKeys(input: SourceInput): string | undefined {
	return edited(input, ({ kind, start, children: [first] }, insert) => {
		if (kind === "ObjectPattern" && first && input.text[first.start] === "[")
			insert(start + 1, "'': [], ");
	});
}

/** The program where each call that something is assigned to comes ahead of that instead. */
function withoutAssignedCalls(input: SourceInput): string | undefined {
	return edited(input, ({ kind, start, end, children }, insert) => {
		const [left, right] = children;
		if (kind !== "AssignmentExpression" || left?.kind !== "CallExpression") return;
		insert(start, "(");
		const between = input.text
			.slice(left.end, right!.start)
			.replace(/[^\s()]+(?=[\s(]*$)/, ",");
		insert(left.end, between, right!.start);
		insert(end, ")");
	});
}

/** The program with something ahead of each tag that can start with a call. */
function withoutCallsInTags(input: SourceInput): string | undefined {
	return edited(input, ({ kind, children }, insert) => {
		const tag = children.find(({ field }) => field === "tag");
		if (kind !== "TaggedTemplateExpression" || !tag || tag.kind === "Identifier") return;
		insert(tag.start, "(0, ");
		insert(tag.end, ")");
	});
}

/** What a program has if it can get a loader: the name of one, or the module that makes them. */
const LOADER_NAME = /require|getBuiltinModule|(["'`])(?:node:)?module\1/i;
/** Members of a host module by which a loader can be had. */
const LOADER_MEMBER = /^(["'`]?)(?:createRequire|getBuiltinModule|default|prototype)\1$/;

type Insert = (at: number, text: string, end?: number) => void;

/** The program with what `visit` puts in, or in the place of something, for its nodes. */
function edited(
	input: SourceInput,
	visit: (span: SyntaxSpan, insert: Insert) => void,
): string | undefined {
	const root = readSyntaxFor(input.file, input.goal)(input.text);
	const edits: Array<{ at: number; text: string; end: number }> = [];
	for (const span of root === undefined ? [] : spansIn(root))
		visit(span, (at, text, end = at) => edits.push({ at, text, end }));
	let { text } = input;
	for (const { at, text: by, end } of edits.sort((left, right) => right.at - left.at)) {
		// What replaces a node leaves no place for an edit in that node.
		if (edits.some((around) => around.at < at && at < around.end)) continue;
		text = text.slice(0, at) + by + text.slice(end);
	}
	return edits.length === 0 ? undefined : text;
}

/**
 * The program with `of` for the `in` of each loop where the order of its parts matters: with
 * variables, or what the module lists by where it's first or last used, both in its body and
 * ahead of that.
 */
function withoutKeyLoops(input: SourceInput): string | undefined {
	const isVariable = isVariables.bind(undefined, input);
	const writesLocked = mayWriteLocked(input.text);
	const requests = requestPlaces(input);
	const isListed = ({ kind, start, end }: SyntaxSpan) =>
		requests.has(start) ||
		(writesLocked && /^(?:Assignment|Update)Expression$/.test(kind)) ||
		kind === "TaggedTemplateExpression" ||
		kind === "MetaProperty" ||
		kind === "ImportExpression" ||
		(kind === "Identifier" &&
			/^(?:createRequire|getBuiltinModule|require)$/.test(input.text.slice(start, end)));
	return edited(input, ({ kind, children }, insert) => {
		if (kind !== "ForInStatement") return;
		const part = (field: string) => children.find((child) => child.field === field)!;
		const [left, right, body] = [part("left"), part("right"), part("body")];
		const matters =
			(isVariable(left) && spansIn(body).some(isVariable)) ||
			([left, right].some((ahead) => spansIn(ahead).some(isListed)) &&
				spansIn(body).some(isListed));
		if (!matters) return;
		const between = input.text.slice(left.end, right.start).replace(/\bin\b/, "of");
		// Unlike an `in`, an `of` has no comma after it.
		insert(left.end, `${between}(`, right.start);
		insert(right.end, ")");
	});
}

/** Where the control says that a program loads something, also through a loader by another name. */
function requestPlaces(input: SourceInput): ReadonlySet<number> {
	const lowered = observe(input, () =>
		lowerModuleDeclarations(
			input.file,
			"dependency",
			input.text,
			analyzeOptions(input.goal),
		),
	);
	if (lowered.status !== "accepted") return new Set();
	const { imports, lineStarts } = lowered.value.inputs;
	return new Set(
		(imports as ReadonlyArray<ImportRecord>).map(
			({ line, column }) => lineStarts[line - 1]! + column - 1,
		),
	);
}

export function readSyntaxFor(file: string, goal: Goal) {
	return (text: string): SyntaxSpan | undefined => {
		try {
			// Erasing types keeps every position, so the nodes fit the text with its types.
			const erased = erasedSource({ file, text, goal });
			const parse = goal === "module" ? parseModule : parseScript;
			return spanOf(parse(erased, controlGrammarOptions(goal)) as SpannedNode, "program");
		} catch {
			return undefined;
		}
	};
}

type SpannedNode = Pick<SyntaxSpan, "start" | "end"> & { readonly type: string };

function isNode(value: unknown): value is SpannedNode {
	return (
		typeof value === "object" && value !== null && "type" in value && "start" in value
	);
}

function spanOf(node: SpannedNode, field: string): SyntaxSpan {
	const { type, start, end } = node;
	const children: Array<SyntaxSpan> = [];
	for (const [name, value] of Object.entries(node))
		for (const child of Array.isArray(value) ? (value as Array<unknown>) : [value])
			if (isNode(child)) children.push(spanOf(child, name));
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
	const isSame = (text: string, policy: Policy) => {
		const input = { ...found, text };
		const next = differenceOf(input, policy);
		return (
			next !== undefined &&
			next.group === difference.group &&
			// Or it ends as another program, whose difference is known.
			exclusionOf(input, next, policy) === undefined
		);
	};
	const policy = isSame(found.text, {}) ? {} : found.policy;
	const source = reduceProgram(
		found.text,
		readSyntaxFor(found.file, found.goal),
		(text) => isSame(text, policy),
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

/** Other names for some of the requests that `text` can make, as the driver finds them. */
function aliasesIn(text: string, choices: Choices): RequestAliases {
	const aliases: Record<string, RequestAliases[string]> = {};
	const written = text.matchAll(
		/\b(?:from|import|require|resolve|getBuiltinModule)\s*\(?\s*(["'])([^"'\\\n]+)\1/g,
	);
	for (const [, , specifier] of written) {
		if (choices.chance(0.4)) continue;
		const builtin = () =>
			choices.of(["node:module", "module", "node:process", "node:fs", "maligator:ffi"]);
		aliases[specifier!] = choices.weighted<() => RequestAliases[string]>([
			[4, builtin],
			[2, () => ALIAS_REQUEST_PREFIX + specifier],
			[1, () => specifier!],
			[1, () => ({ import: builtin() })],
			[1, () => ({ require: builtin() })],
			[1, () => ({ import: builtin(), require: builtin() })],
		])();
	}
	return aliases;
}

function makeCase(
	seed: number,
	sources: ReadonlyArray<{ file: string }>,
	mutations: number,
	goals: ReadonlyArray<Goal>,
	typed: boolean,
): Case {
	const choices = new Choices(seed);
	const goal = choices.of(goals);
	const extension = goal === "commonjs" ? "cjs" : goal === "module" ? "mjs" : "js";
	const from = sources.length === 0 ? undefined : choices.of(sources);
	const isTyped =
		from === undefined ? typed || choices.chance(0.2) : /ts$/.test(from.file);
	const file = `case.${isTyped ? "ts" : extension}`;
	const isFile = goal === "module" || goal === "commonjs";
	const withLoaders = isFile && from === undefined && choices.chance(0.2);
	let text =
		from === undefined
			? choices.weighted([
					[isFile ? 7 : 8, writeProgram],
					[2, writeVariables],
					[isFile ? 1 : 0, writeBuiltIns],
				])(choices, {
					goal,
					isTyped,
					size: 6 + choices.below(60),
					withClasses: choices.chance(0.4),
					withSuspension: choices.chance(0.35),
					withDynamicScope: choices.chance(0.12),
					withLoaders,
					withConstants: !withLoaders && choices.chance(0.15),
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
	const policy = choices.weighted<() => Policy>([
		[8, () => ({})],
		[1, () => ({ mutablePrimordials: true })],
		[isFile ? 1 : 0, () => ({ evalPolicy: true })],
		[withLoaders ? 8 : isFile ? 1 : 0, () => ({ aliases: aliasesIn(text, choices) })],
	])();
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
			typed: { type: "boolean", default: false },
			most: { type: "string", default: "40" },
			known: { type: "string" },
			list: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(`Usage: node --experimental-vm-modules scripts/frontend-differential.ts [options] [files...]

The engine that runs this judges a program that only one of the frontends accepts. Where it
can't, the program counts as undecided, which is a failure like a difference.
Each program also draws what a build can ask for: aliases, eval, or built-ins that can change.

  --seed N        the first seed; each program has the next one (default 1)
  --count N       how many programs (default 5000)
  --seconds N     stop earlier after this time (default 45)
  --from KIND     mutate sources instead of writing programs: test262, or directories
                  and files with commas between them
  --mutations N   at most so many changes per program (default 3)
  --goal GOAL     module, commonjs, sloppy or strict; all of them without it
  --typed         write only programs with types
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
	if (engineAccepts("module", "") === undefined)
		throw new Error("The engine only judges modules with --experimental-vm-modules");
	if (positionals.length > 0) {
		for (const file of positionals) {
			const goal =
				values.goal === undefined
					? /\.cjs$/.test(file)
						? "commonjs"
						: /\.js$/.test(file)
							? "sloppy"
							: "module"
					: goals[0];
			const input = { file, goal, text: readFileSync(file, "utf8") };
			const found = differenceOf(input);
			console.log(file, found ?? "equal", found ? (exclusionOf(input, found) ?? "") : "");
			process.exitCode ||= Number(found !== undefined);
			if (values.list) printBoth(input);
		}
		return;
	}
	const first = Number(values.seed);
	const sources = values.from === undefined ? [] : seedSources(values.from);
	const until = performance.now() + Number(values.seconds) * 1000;
	const totals = new Map(
		goals.map((goal) => [
			goal,
			{ programs: 0, accepted: 0, excluded: 0, undecided: 0, different: 0 },
		]),
	);
	const excluded = new Map<string, number>();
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
		const made = makeCase(next, sources, Number(values.mutations), goals, values.typed);
		if (made.text === "") continue;
		const total = totals.get(made.goal)!;
		total.programs++;
		const difference = differenceOf(made, made.policy);
		total.accepted += Number(
			readSyntaxFor(made.file, made.goal)(made.text) !== undefined,
		);
		if (difference === undefined) continue;
		const exclusion = exclusionOf(made, difference, made.policy);
		if (exclusion !== undefined) {
			total.excluded++;
			excluded.set(exclusion, (excluded.get(exclusion) ?? 0) + 1);
			continue;
		}
		total[isUndecided(made, difference) ? "undecided" : "different"]++;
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
	for (const [name, count] of excluded) console.log(`excluded ${count}x: ${name}`);
	findings.sort(
		(a, b) => a.group.localeCompare(b.group) || a.source.length - b.source.length,
	);
	for (const finding of findings) {
		const { group, goal, file, policy, source, candidate, control, origin } = finding;
		const verdict = isUndecided({ file, goal, text: source }, finding)
			? "undecided: "
			: "";
		console.log(
			`\n${verdict}${group}  (${seen.get(group) ?? 0}x) [${goal}${file.endsWith("ts") ? " ts" : ""}${Object.keys(policy).length > 0 ? ` ${JSON.stringify(policy)}` : ""}] ${origin}\n  ${source}\n  candidate ${candidate}\n  control   ${control}`,
		);
	}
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
				excluded: Object.fromEntries(excluded),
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
