import { readFileSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript-v6-api";
import { describe, expect, test } from "vitest";

const compiler = path.resolve(import.meta.dirname, "../../src/compiler");
const ASSEMBLERS = ["arm64/assembler.ts", "x64/assembler.ts"];

interface Import {
	file: string;
	names: Array<string>;
}

const moduleImports = new Map<string, Array<Import>>();

/** What a module imports or exports again from other modules of the compiler. */
function importsOf(file: string): Array<Import> {
	const cached = moduleImports.get(file);
	if (cached !== undefined) return cached;
	const source = ts.createSourceFile(
		file,
		readFileSync(file, "utf8"),
		ts.ScriptTarget.Latest,
	);
	const imports = source.statements.flatMap((statement) => {
		if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement))
			return [];
		const specifier = statement.moduleSpecifier;
		if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith("."))
			return [];
		const bindings = ts.isImportDeclaration(statement)
			? statement.importClause?.namedBindings
			: statement.exportClause;
		const names =
			ts.isImportDeclaration(statement) && statement.importClause?.name
				? ["default"]
				: [];
		if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
			for (const { propertyName, name } of bindings.elements)
				names.push((propertyName ?? name).text);
		} else if (bindings || ts.isExportDeclaration(statement)) {
			names.push("*");
		}
		return [{ file: path.resolve(path.dirname(file), specifier.text), names }];
	});
	moduleImports.set(file, imports);
	return imports;
}

/** The shortest import chain from a compiler module to each of `targets` that it reaches. */
function chains(entry: string, targets: ReadonlyArray<string>): Array<string> {
	const reached = new Map([[path.join(compiler, entry), entry]]);
	for (const [file, chain] of reached)
		for (const { file: imported } of importsOf(file))
			if (!reached.has(imported))
				reached.set(imported, `${chain} > ${path.relative(compiler, imported)}`);
	return targets.flatMap((name) => reached.get(path.join(compiler, name)) ?? []);
}

/**
 * Imports of types count too: every emitter, object writer and verifier names an instruction
 * or a relocation of an assembler, so whatever reaches none of them is free of all of those.
 */
const chainsToAssemblers = (entry: string) => chains(entry, ASSEMBLERS);

test("native output reaches both assemblers", () => {
	expect(chainsToAssemblers("compile.ts")).toHaveLength(ASSEMBLERS.length);
});

test.each([
	["planning a family", "plan.ts"],
	["the portable encoder", "portable.ts"],
	["the compiler in executables that allow eval", "runtime-compiler.ts"],
	["lowering for any machine", "lowering.ts"],
])("%s reaches no emitter, assembler, verifier or object writer", (_, entry) => {
	expect(chainsToAssemblers(entry)).toEqual([]);
});

describe.each(["arm64/machine.ts", "x64/machine.ts"])("%s", (machine) => {
	test("knows its instructions and nothing about operations, types, sites or objects", () => {
		expect(
			chains(machine, [
				"ir.ts",
				"types.ts",
				"value-types.ts",
				"regalloc.ts",
				"sites.ts",
				"exits.ts",
				"lowering.ts",
				"macho.ts",
				"elf.ts",
			]),
		).toEqual([]);
	});

	test("knows of the runtime how values are encoded and where the VM has such words", () => {
		const names = importsOf(path.join(compiler, machine)).flatMap(({ file, names }) =>
			file === path.join(compiler, "abi.ts") ? names : [],
		);
		expect(names).not.toEqual([]);
		expect([
			"INT32_CLASS",
			"OBJECT_LAYOUT_BITS",
			"OBJECT_LAYOUT_OFFSET",
			"STATIC_CLASS_HIGH",
			"STRING_CLASS",
			"Value",
			"doubleBits",
			"VM_ADDRESS_LOW",
			"VM_WORDS",
			"VM_WORDS_OFFSET",
		]).toEqual(expect.arrayContaining(names));
	});
});
