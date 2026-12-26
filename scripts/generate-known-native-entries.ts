import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { GeneratedFile } from "../contracts/drift.ts";
import { formattedFile } from "../contracts/drift.ts";
import { knownOperations } from "../contracts/primordials/catalog.ts";
import { emitGeneratedFiles } from "./generate-command.ts";
import { isMainModule } from "./main-module.ts";

interface Source {
	readonly path: string;
	readonly text: string;
	/** Where each native function the source defines starts. */
	readonly definitions: ReadonlyMap<string, number>;
}

const generatedDirectory = "runtime/src/generated";
const nativeBindings = "contracts/primordials/native-bindings.json";
const entryTable = "contracts/generated/known-native-entries.ts";

/**
 * Indexes the native functions a runtime source defines: plain `MalValue name(`
 * definitions first, then a name passed first to an uppercase defining macro, then a
 * name a `MalValue` macro template pastes together. A name keeps the first offset of
 * the first form that defines it.
 */
function readSource(file: string): Source {
	const text = readFileSync(file, "utf8");
	const functions = new Map<string, number>();
	const macroArguments = new Map<string, number>();
	const templates = new Map<string, number>();
	const define = (form: Map<string, number>, name: string, offset: number) => {
		if (!form.has(name)) form.set(name, offset);
	};
	for (const match of text.matchAll(/(?:static\s+)?MalValue\s+(\w+)\s*\(/g))
		define(functions, match[1]!, match.index);
	for (const match of text.matchAll(/^(?:static\s+)?[A-Z][A-Z_0-9]+\(\s*(\w+)\s*[,)]/gm))
		define(macroArguments, match[1]!, match.index);
	for (const macro of text.matchAll(
		/^#define\s+(\w+)\(([^)]*)\)(?:[^\n]*\\\n)*[^\n]*/gm,
	)) {
		const template = /MalValue\s+([\w#]+)\s*\(/.exec(macro[0])?.[1];
		if (template === undefined) continue;
		const parameters = macro[2]!.split(",").map((parameter) => parameter.trim());
		for (const invocation of text.matchAll(
			new RegExp(`^(?:static\\s+)?${macro[1]}\\(([^\\n]*)`, "gm"),
		)) {
			const values = invocation[1]!
				.split(",")
				.map((value) => value.trim().replace(/\).*$/, ""));
			const name = template
				.split("##")
				.map((part) =>
					parameters.includes(part) ? values[parameters.indexOf(part)] : part,
				)
				.join("");
			define(templates, name, invocation.index);
		}
	}
	return {
		path: file,
		text,
		definitions: new Map([...templates, ...macroArguments, ...functions]),
	};
}

/** The preprocessor conditions in effect at `offset`. */
function conditions(source: Source, offset: number): Array<string> {
	const stack: Array<{ branches: Array<string>; current: string }> = [];
	for (const line of source.text.slice(0, offset).split("\n")) {
		const directive = /^\s*#\s*(if|ifdef|ifndef|elif|else|endif)\b(.*)/.exec(line);
		if (directive === null) continue;
		const [, kind, raw] = directive,
			expression = raw!.replace(/\/\/.*$/, "").trim();
		if (kind === "endif") stack.pop();
		else if (kind === "elif" || kind === "else") {
			const top = stack.at(-1);
			if (top === undefined) throw new Error(`Unmatched branch in ${source.path}`);
			top.current = `!(${top.branches.map((branch) => `(${branch})`).join(" || ")})${kind === "elif" ? ` && (${expression})` : ""}`;
			if (kind === "elif") top.branches.push(expression);
		} else {
			const condition =
				kind === "ifdef"
					? `defined(${expression})`
					: kind === "ifndef"
						? `!defined(${expression})`
						: expression;
			stack.push({ branches: [condition], current: condition });
		}
	}
	return stack.map((frame) => frame.current);
}

/**
 * A uniform-signature wrapper for the native function behind every known operation,
 * placed in the runtime source that defines the function so it inherits that file's
 * preprocessor conditions. Producers call the wrappers by operation index through
 * the generated entry table.
 */
export async function knownNativeEntryFiles(): Promise<Array<GeneratedFile>> {
	const bindings = new Map(
		Object.entries(
			JSON.parse(readFileSync(nativeBindings, "utf8")) as Record<string, string>,
		),
	);
	const sources: Array<Source> = [
		"runtime/src",
		"runtime/src/host",
		"runtime/src/runtime",
	].flatMap((directory) =>
		readdirSync(directory)
			.filter((name) => name.endsWith(".c"))
			.sort()
			.map((name) => readSource(`${directory}/${name}`)),
	);
	const parameters =
		"MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee";
	const entries = new Map<
		string,
		{ source: Source; name: string; guards: Array<string> }
	>();
	const operations = knownOperations().map((operation) => {
		const symbol = bindings.get(operation.id);
		if (symbol === undefined) throw new Error(`Missing native binding ${operation.id}`);
		let entry = entries.get(symbol);
		if (entry === undefined) {
			const definitions = sources.flatMap((source) => {
				const offset = source.definitions.get(symbol);
				return offset === undefined ? [] : [{ source, offset }];
			});
			if (definitions.length !== 1)
				throw new Error(
					`Expected one definition for ${symbol}: ${definitions.map((definition) => definition.source.path).join(", ")}`,
				);
			const { source, offset } = definitions[0]!;
			entry = {
				source,
				name: `mal_known_native_${symbol}`,
				guards: conditions(source, offset),
			};
			entries.set(symbol, entry);
		}
		return entry.name;
	});
	const files: Array<GeneratedFile> = [];
	for (const source of sources) {
		const owned = [...entries].filter(([, entry]) => entry.source === source);
		if (owned.length === 0) continue;
		const name = source.path.replace(/^runtime\/src\//, "").replace(/[/.]/g, "_");
		const include = `#include "generated/known_native_${name}.inc"`;
		files.push({
			path: `${generatedDirectory}/known_native_${name}.inc`,
			contents: [
				'#include "vm.h"',
				...owned.map(([symbol, entry]) =>
					[
						`MalValue ${entry.name}(${parameters}) {`,
						...(entry.guards.length === 0
							? []
							: [`#if ${entry.guards.map((guard) => `(${guard})`).join(" && ")}`]),
						`    return ${symbol}(vm, receiver, args, count, target, callee);`,
						...(entry.guards.length === 0
							? []
							: [
									"#else",
									"    (void) receiver; (void) args; (void) count; (void) target; (void) callee;",
									'    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Known native operation is unavailable");',
									"    return mal_value_new_undefined();",
									"#endif",
								]),
						"}",
					].join("\n"),
				),
				"",
			].join("\n"),
		});
		// The wrappers compile as part of the defining source. Generators never edit
		// their inputs, so a source that starts defining an entry adds the include itself.
		if (!source.text.includes(include))
			throw new Error(
				`${source.path} defines known native entries; end it with ${include}`,
			);
	}
	const written = new Set(files.map((file) => file.path));
	const existing = existsSync(generatedDirectory) ? readdirSync(generatedDirectory) : [];
	for (const name of existing) {
		const path = `${generatedDirectory}/${name}`;
		if (/^known_native_.+_c\.inc$/.test(name) && !written.has(path))
			files.push({ path, contents: null });
	}
	files.push({
		path: `${generatedDirectory}/known_native_entries.inc`,
		contents: `${[...entries.values()].map((entry) => `MalValue ${entry.name}(${parameters});`).join("\n")}\n`,
	});
	files.push(
		await formattedFile(
			entryTable,
			[
				"// Generated by scripts/generate-known-native-entries.ts from the native bindings and runtime definitions.",
				"let entries: ReadonlyArray<string> | undefined;",
				"",
				"/** The native entry wrapper of each known operation, by operation index. */",
				"export function knownNativeEntries(): ReadonlyArray<string> {",
				`\treturn (entries ??= JSON.parse(${JSON.stringify(JSON.stringify(operations))}) as ReadonlyArray<string>);`,
				"}",
				"",
			].join("\n"),
		),
	);
	return files;
}

if (isMainModule(import.meta.url)) emitGeneratedFiles(await knownNativeEntryFiles());
