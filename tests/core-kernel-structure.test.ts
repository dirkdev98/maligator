import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript-v6-api";
import { describe, expect, it } from "vitest";

const CORE_DIRECTORY = "src/compiler/core";
const TARGET_DIRECTORY = "src/compiler/target";
const EXCLUDED_CORE_SOURCES = new Set(["core-debug-view.ts", "core-format.ts"]);

function productionSources(): ReadonlyArray<string> {
	const core = readdirSync(CORE_DIRECTORY, { withFileTypes: true })
		.filter(
			(entry) =>
				entry.isFile() &&
				entry.name.endsWith(".ts") &&
				!EXCLUDED_CORE_SOURCES.has(entry.name),
		)
		.map((entry) => path.join(CORE_DIRECTORY, entry.name));
	const target = readdirSync(TARGET_DIRECTORY, { withFileTypes: true })
		.filter(
			(entry) =>
				entry.isFile() &&
				entry.name.endsWith(".ts") &&
				(entry.name.startsWith("lower-") || entry.name.startsWith("verify-")),
		)
		.map((entry) => path.join(TARGET_DIRECTORY, entry.name));
	return [...core, ...target].sort();
}

function sourcePosition(source: ts.SourceFile, node: ts.Node): string {
	const location = source.getLineAndCharacterOfPosition(node.getStart(source));
	return `${source.fileName}:${location.line + 1}:${location.character + 1}`;
}

describe("Core kernel source structure", () => {
	it("keeps allocating Core snapshots out of production optimization and lowering", () => {
		const violations: Array<string> = [];
		for (const sourcePath of productionSources()) {
			const source = ts.createSourceFile(
				sourcePath,
				readFileSync(sourcePath, "utf8"),
				ts.ScriptTarget.Latest,
			);
			for (const statement of source.statements) {
				if (
					ts.isImportDeclaration(statement) &&
					ts.isStringLiteral(statement.moduleSpecifier) &&
					statement.moduleSpecifier.text.endsWith("/core-debug-view.ts")
				) {
					violations.push(`${sourcePosition(source, statement)} imports core-debug-view`);
				}
			}
		}
		expect(violations).toEqual([]);
	});
});
