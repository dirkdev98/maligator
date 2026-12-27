// Temporary two-frontend evidence plumbing, removed with the control frontend.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, basename, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isParseError, parseModule, parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import {
	stripCompactTypes,
	TypeScriptStripError,
} from "../../src/compiler/compact-type-strip.ts";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import type { Diagnostic } from "../../src/compiler/diagnostics.ts";
import { EMBED_REQUEST_PREFIX } from "../../src/compiler/embed-requests.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { isTypeScript, MODULE_BODY } from "../../src/compiler/graph.ts";
import { locate } from "../../src/compiler/lowered-declaration.ts";
import { loadsCommonJS } from "../../src/compiler/packages.ts";
import { lineStarts } from "../../src/compiler/source-locations.ts";
import { detectsModuleSyntax, nodeSyntaxMessage } from "../../src/compiler/source.ts";
import type {
	AnalyzeOptions,
	lowerModuleDeclarations,
} from "../../src/compiler/source.ts";

export const GOALS = ["module", "commonjs", "sloppy", "strict"] as const;
export type Goal = (typeof GOALS)[number];

type LoweredModule = ReturnType<typeof lowerModuleDeclarations>;

export const EMBED_SOURCE_COORDINATES = "embed-original-source-coordinates";

/** Projects the control's appended asset text onto the coordinates of the original source. */
export function embeddedModuleComparison(
	source: string,
	candidate: LoweredModule,
	control: LoweredModule,
) {
	const candidateBody = candidate.declarations.find(({ name }) => name === MODULE_BODY);
	const controlBody = control.declarations.find(({ name }) => name === MODULE_BODY);
	if (
		candidateBody === undefined ||
		controlBody === undefined ||
		controlBody.end <= source.length ||
		!candidate.inputs.imports.some(
			(record) =>
				"specifier" in record &&
				typeof record.specifier === "string" &&
				record.specifier.startsWith(EMBED_REQUEST_PREFIX),
		)
	)
		return undefined;
	return {
		candidate: {
			...candidate,
			declarations: candidate.declarations.map((record) => ({ ...record, identity: "" })),
		},
		control: {
			...control,
			inputs: { ...control.inputs, lineStarts: lineStarts(source) },
			declarations: control.declarations.map((record) => ({
				...record,
				identity: "",
				end: record === controlBody ? candidateBody.end : record.end,
			})),
		},
	};
}

export interface SourceInput {
	readonly file: string;
	readonly text: string;
	readonly goal: Goal;
}

export function evidenceDigest(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function sourcePaths(roots: ReadonlyArray<string>): Array<string> {
	const files = new Set<string>();
	for (const root of roots) {
		const candidates = statSync(root).isDirectory()
			? readdirSync(root, { recursive: true, withFileTypes: true })
					.filter((entry) => entry.isFile())
					.map((entry) => join(entry.parentPath, entry.name))
			: [root];
		for (const file of candidates)
			if (/\.[cm]?[jt]s$/.test(file) && !/\.d\.[cm]?ts$/.test(file))
				files.add(relative(process.cwd(), realpathSync(file)));
	}
	if (!files.size) throw new Error("No JavaScript or TypeScript source files selected");
	return [...files].sort();
}

const packageTypes = new Map<string, unknown>();
function packageType(directory: string): unknown {
	if (packageTypes.has(directory)) return packageTypes.get(directory);
	const manifest = join(directory, "package.json");
	const parent = dirname(directory);
	const type =
		basename(directory) === "node_modules"
			? undefined
			: existsSync(manifest)
				? (JSON.parse(readFileSync(manifest, "utf8")) as { type?: unknown }).type
				: directory === parent
					? undefined
					: packageType(parent);
	packageTypes.set(directory, type);
	return type;
}

export function detectGoal(file: string, text: string): "commonjs" | "module" {
	return detectsModuleSyntax(
		text,
		isTypeScript(file) ? () => stripCompactTypes(text, file) : undefined,
	)
		? "module"
		: "commonjs";
}

export function loadGoal(file: string, text: string): Goal {
	return loadsCommonJS(file, packageType(dirname(resolve(file))), () => detectGoal(file, text) === "module")
		? "commonjs"
		: "module";
}

export function analyzeOptions(goal: Goal): AnalyzeOptions {
	return {
		digest: evidenceDigest,
		...(goal === "commonjs" ? { commonJS: [] } : {}),
		...(goal === "strict" || goal === "sloppy" ? { script: goal } : {}),
	};
}

export function parseOptions(
	{ file, goal }: SourceInput,
	names = new NameTable(0),
): ParseOptions {
	return {
		goal: goal === "module" ? "module" : "script",
		commonJS: goal === "commonjs",
		strict: goal === "strict",
		dialect: isTypeScript(file) ? "typescript" : "javascript",
		names,
	};
}

export function parseCandidate(input: SourceInput) {
	return parseProgram(input.text, parseOptions(input));
}

type TokenVisitor = (kind: string, start: number, end: number) => void;

export function erasedSource({ file, text }: SourceInput): string {
	return isTypeScript(file) ? stripCompactTypes(text, file) : text;
}

export function controlGrammar(
	{ goal }: SourceInput,
	text: string,
	onToken?: TokenVisitor,
): ESTree.Program {
	// Keep the feature bits identical to the control until its grammar entry is shared.
	const options = { loc: true, ranges: true, lexical: true, features: 2 | 4, onToken };
	return goal === "module"
		? parseModule(text, options)
		: parseScript(text, {
				...options,
				webcompat: true,
				globalReturn: goal === "commonjs",
				impliedStrict: goal === "strict",
			});
}

export function sourceLines(text: string): Int32Array {
	return Int32Array.from([
		0,
		...Array.from(
			text.matchAll(/\r\n|[\n\r\u2028\u2029]/g),
			(match) => match.index + match[0].length,
		),
	]);
}

export type Rejected = {
	readonly status: "rejected";
	readonly kind: Rejection["kind"];
	readonly diagnostics: ReadonlyArray<Diagnostic>;
};

export type Outcome<T> =
	| { readonly status: "accepted"; readonly value: T }
	| Rejected
	| {
			readonly status: "crash";
			readonly name: string;
			readonly message: string;
			readonly stack?: string;
	  };

export function observe<T>(input: SourceInput, run: () => T | Rejection): Outcome<T> {
	const diagnostic = (offset: number, message: string, syntax: boolean): Diagnostic => {
		const { line, column } = locate(sourceLines(input.text), offset);
		return {
			file: input.file,
			line,
			column: column + 1,
			message,
			...(syntax ? { earlyError: { phase: "parse", name: "SyntaxError" } } : {}),
		};
	};
	const rejected = (error: Rejection): Rejected => ({
		status: "rejected",
		kind: error.kind,
		diagnostics: [diagnostic(error.start, error.message, error.kind === "syntax")],
	});
	try {
		const value = run();
		return value instanceof Rejection ? rejected(value) : { status: "accepted", value };
	} catch (error) {
		if (error instanceof Rejection) return rejected(error);
		if (error instanceof CompileError)
			return {
				status: "rejected",
				kind: error.diagnostics.some(
					({ earlyError }) => earlyError?.name === "SyntaxError",
				)
					? "syntax"
					: "unsupported",
				diagnostics: error.diagnostics,
			};
		if (isParseError(error))
			return {
				status: "rejected",
				kind: "syntax",
				diagnostics: [
					diagnostic(error.start, nodeSyntaxMessage(error, input.text), true),
				],
			};
		if (error instanceof TypeScriptStripError)
			return {
				status: "rejected",
				kind: error.unsupported ? "unsupported" : "syntax",
				diagnostics: [diagnostic(error.offset, error.message, !error.unsupported)],
			};
		return error instanceof Error
			? { status: "crash", name: error.name, message: error.message, stack: error.stack }
			: { status: "crash", name: "Thrown value", message: String(error) };
	}
}

export function reportPath(tool: string): string {
	return join(
		".cache",
		tool,
		`${new Date().toISOString().replaceAll(":", "-")}-${process.pid}`,
	);
}

/**
 * Where two values first differ, or undefined. Maps and sets have an emission order at every
 * depth, which Node's deep equality ignores, so this walks them itself.
 */
export function firstDifference(
	left: unknown,
	right: unknown,
	path = "$",
): string | undefined {
	return (
		orderedDifference(left, right, path) ??
		(isDeepStrictEqual(left, right) ? undefined : path)
	);
}

function orderedDifference(
	left: unknown,
	right: unknown,
	path: string,
): string | undefined {
	if (left === right) return undefined;
	if (
		left === null ||
		right === null ||
		typeof left !== "object" ||
		typeof right !== "object"
	)
		return Object.is(left, right) ? undefined : path;
	if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return path;
	if (left instanceof Map && right instanceof Map) {
		const keys = [...left.keys()];
		if (!isDeepStrictEqual(keys, [...right.keys()])) return `${path}.keys`;
		for (const key of keys) {
			const nested = orderedDifference(
				left.get(key),
				right.get(key),
				`${path}[${JSON.stringify(key)}]`,
			);
			if (nested !== undefined) return nested;
		}
		return undefined;
	}
	if (left instanceof Set && right instanceof Set)
		return orderedDifference([...left], [...right], `${path}.values`);
	if (ArrayBuffer.isView(left) && ArrayBuffer.isView(right)) {
		if (!("length" in left && "length" in right))
			return isDeepStrictEqual(left, right) ? undefined : path;
		if (left.length !== right.length) return `${path}.length`;
		const a = left as NodeJS.TypedArray;
		const b = right as NodeJS.TypedArray;
		for (let index = 0; index < a.length; index++)
			if (!Object.is(a[index], b[index])) return `${path}[${index}]`;
		return undefined;
	}
	const a = left as Record<string, unknown>;
	const b = right as Record<string, unknown>;
	for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
		const at = Array.isArray(left) ? `${path}[${key}]` : `${path}.${key}`;
		if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) return at;
		const nested = orderedDifference(a[key], b[key], at);
		if (nested !== undefined) return nested;
	}
	return undefined;
}
