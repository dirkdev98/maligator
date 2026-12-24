import type { Buffer } from "node:buffer";
import {
	extractCModelFromHeaders,
	extractCSourceDependencies,
	withCHeaders,
} from "./c-extract.ts";
import type { CExtractionInput } from "./c-extract.ts";
import type { CEnum, CModel, CRecord, CTypedef } from "./c-model.ts";
import { compilerKey } from "./compiler.ts";
import { FfiInputs } from "./inputs.ts";
import { FfiJsonReader, ffiJsonChunks, reviveFfiJson } from "./json.ts";
import { recordedAnswer } from "./recorded.ts";

/**
 * Variables that change which headers clang reads without changing its arguments:
 * include search paths, and the SDK and deployment target on Apple platforms.
 */
const HEADER_ENVIRONMENT = [
	"CPATH",
	"C_INCLUDE_PATH",
	"OBJC_INCLUDE_PATH",
	"SDKROOT",
	"DEVELOPER_DIR",
	"MACOSX_DEPLOYMENT_TARGET",
] as const;

type CachedRow =
	| ["target", CModel["target"]]
	| ["header", CModel["headers"][number]]
	| ["file", string]
	| ["dependency", string]
	| ["function", CModel["functions"][number]]
	| ["global", CModel["globals"][number]]
	| ["record", CRecord]
	| ["enum", CEnum]
	| ["typedef", CTypedef]
	| ["macro", CModel["macros"][number]]
	| ["untypedMacro", CModel["untypedMacros"][number]];

/** Rows and text scalars are emitted without flattening their fragments. */
function* encode(model: CModel): Generator<string> {
	for (const [kind, entries] of [
		["target", [model.target]],
		["header", model.headers],
		["file", model.files],
		["dependency", model.dependencies],
		["function", model.functions],
		["global", model.globals],
		["record", model.records.values()],
		["enum", model.enums.values()],
		["typedef", model.typedefs.values()],
		["macro", model.macros],
		["untypedMacro", model.untypedMacros],
	] as const) {
		for (const entry of entries) {
			yield* ffiJsonChunks([kind, entry]);
			yield "\n";
		}
	}
}

function decode(data: Buffer): CModel {
	let target: CModel["target"] | undefined;
	const headers: Array<CModel["headers"][number]> = [];
	const files: Array<string> = [];
	const dependencies: Array<string> = [];
	const functions: Array<CModel["functions"][number]> = [];
	const globals: Array<CModel["globals"][number]> = [];
	const records = new Map<string, CRecord>();
	const enums = new Map<string, CEnum>();
	const typedefs = new Map<string, CTypedef>();
	const macros: Array<CModel["macros"][number]> = [];
	const untypedMacros: Array<CModel["untypedMacros"][number]> = [];
	for (let start = 0; start < data.length;) {
		let end = data.indexOf(10, start);
		if (end < 0) end = data.length;
		const row = reviveFfiJson(
			new FfiJsonReader(data.subarray(start, end), "cached FFI model JSON").read(),
		) as CachedRow;
		start = end + 1;
		switch (row[0]) {
			case "target":
				target = row[1];
				break;
			case "header":
				headers.push(row[1]);
				break;
			case "file":
				files.push(row[1]);
				break;
			case "dependency":
				dependencies.push(row[1]);
				break;
			case "function":
				functions.push(row[1]);
				break;
			case "global":
				globals.push(row[1]);
				break;
			case "record":
				records.set(row[1].name, row[1]);
				break;
			case "enum":
				enums.set(row[1].name, row[1]);
				break;
			case "typedef":
				typedefs.set(row[1].name, row[1]);
				break;
			case "macro":
				macros.push(row[1]);
				break;
			case "untypedMacro":
				untypedMacros.push(row[1]);
				break;
		}
	}
	if (target === undefined) throw new Error("cached C model has no target");
	return {
		target,
		headers,
		files,
		dependencies,
		functions,
		globals,
		records,
		enums,
		typedefs,
		macros,
		untypedMacros,
	};
}

/** What decides the outcome of reading headers with a compiler, besides the files. */
export function compilation({
	compiler,
	compileArguments,
	environment,
}: Pick<CExtractionInput, "compiler" | "compileArguments" | "environment">) {
	return {
		compiler: compilerKey(compiler),
		compileArguments,
		environment: HEADER_ENVIRONMENT.map((name) => [name, environment[name] ?? null]),
	};
}

/** `extractCModel`, which starts no compiler while everything the headers read stays the same. */
export function loadCModel(
	input: Omit<CExtractionInput, "onDependencies">,
	inputs = new FfiInputs(),
): CModel {
	return recordedAnswer(
		{
			stage: "ffi-header-model",
			protocol: 14,
			request: {
				...compilation(input),
				headers: input.headers,
				macroRoots: [...(input.macroRoots ?? [])].sort(),
			},
			encode,
			decode,
			ask: (onDependencies) =>
				withCHeaders({ ...input, onDependencies }, (headers) => {
					const value = extractCModelFromHeaders(input, headers);
					return {
						value,
						complete: headers.complete && headers.valueProbe.preprocessed,
					};
				}),
		},
		inputs,
	);
}

/** The files that `source` includes, and itself. */
export function loadCSourceDependencies(
	input: Omit<CExtractionInput, "headers" | "onDependencies">,
	source: string,
	inputs: FfiInputs,
): ReadonlyArray<string> {
	return recordedAnswer(
		{
			stage: "ffi-source-files",
			protocol: 1,
			request: { ...compilation(input), source },
			encode: (files) => [JSON.stringify(files)],
			decode: (data) => JSON.parse(data.toString("utf8")) as ReadonlyArray<string>,
			ask(onDependencies) {
				const { files, complete } = extractCSourceDependencies(
					{ ...input, onDependencies },
					source,
				);
				onDependencies(files);
				return { value: files, complete };
			},
		},
		inputs,
	);
}
