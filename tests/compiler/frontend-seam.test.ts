import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseModule } from "meriyah";
import { beforeAll, expect, test } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { stripCompactTypes } from "../../src/compiler/compact-type-strip.ts";
import { BodyReader, Header } from "../../src/compiler/frontend/hir.ts";
import { lowerBody } from "../../src/compiler/frontend/lower.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { locate, optimizeDeclaration } from "../../src/compiler/lowered-declaration.ts";
import type {
	LoweredDeclaration,
	OptimizeDeclarationInputs,
} from "../../src/compiler/lowered-declaration.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import { compareFrontends, MODULE, SLOPPY, withoutReceiver } from "./frontend-testing.ts";
import { repositoryRoot, sha256 } from "./program.ts";

interface Excerpt {
	readonly at: string;
	readonly source: string;
}

function topLevelDeclarations(): Array<Excerpt> {
	const root = path.join(repositoryRoot, "src");
	const excerpts: Array<Excerpt> = [];
	for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
		if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
		const text = stripCompactTypes(readFileSync(path.join(root, file), "utf8"), file);
		for (const statement of parseModule(text, { ranges: true, next: true }).body) {
			const declaration =
				statement.type === "ExportNamedDeclaration" ||
				statement.type === "ExportDefaultDeclaration"
					? statement.declaration
					: statement;
			if (declaration?.type !== "FunctionDeclaration") continue;
			// The candidate accepts standalone bodies. Keep the declaration's spelling after erasure.
			excerpts.push({
				at: `${file}:${declaration.start}`,
				source: text.slice(declaration.start, declaration.end),
			});
		}
	}
	return excerpts;
}

function candidateDeclarations(
	program: ParsedProgram,
	inputs: OptimizeDeclarationInputs,
	identity: string,
): ReadonlyArray<LoweredDeclaration> {
	return program.functions.map(({ body, start }) => {
		const reader = new BodyReader(body, program.names);
		const name = reader.name(reader.header(Header.name));
		const { ir, names, initializers } = lowerBody(body, program.names, {
			family: name,
			origin: start,
			fixedBuiltins: !inputs.mutablePrimordials,
		});
		return {
			name,
			identity,
			origin: locate(inputs.lineStarts, start),
			start,
			end: start + reader.header(Header.length),
			families: new Map([[name, { ir, owner: null, exported: false, initializers }]]),
			names,
		};
	});
}

function beforeDifferences(candidate: LoweredDeclaration, control: LoweredDeclaration) {
	const { families: actual } = candidate;
	const { families: expected } = control;
	const differences: Array<string> = (
		["name", "identity", "origin", "start", "end"] as const
	).filter((key) => !isDeepStrictEqual(candidate[key], control[key]));
	for (const kind of Object.values(PositionName))
		if (!isDeepStrictEqual(candidate.names[kind], control.names[kind]))
			differences.push(`names[${kind}]`);
	if (!isDeepStrictEqual([...actual.keys()], [...expected.keys()]))
		differences.push("families");
	for (const [family, { ir, ...metadata }] of actual) {
		const reference = expected.get(family);
		if (reference === undefined) continue;
		const { ir: expectedIr, ...expectedMetadata } = reference;
		for (const key of ["owner", "exported", "initializers"] as const)
			if (!isDeepStrictEqual(metadata[key], expectedMetadata[key]))
				differences.push(`${family}.${key}`);
		// Not `sameBody`: it tells two revisions of one family apart by the identity of their
		// table entries, and these two were lowered independently.
		if (!isDeepStrictEqual(ir, expectedIr)) differences.push(`${family}.ir`);
	}
	return differences;
}

/**
 * The control's record without a receiver that the function never uses, which only the
 * control makes; see `withoutReceiver`.
 */
function withoutUnusedReceiver(declaration: LoweredDeclaration): LoweredDeclaration {
	const root = declaration.families.get(declaration.name)!;
	const ir = withoutReceiver(root.ir);
	if (ir === root.ir) return declaration;
	const families = new Map(declaration.families).set(declaration.name, { ...root, ir });
	return { ...declaration, families };
}

function controlDeclarations(source: string, options: ParseOptions) {
	return lowerModuleDeclarations("main.js", "dependency", source, {
		digest: sha256,
		...(options.goal === "script"
			? { script: options.strict ? "strict" : "sloppy" }
			: {}),
	});
}

let excerpts: Array<Excerpt>;
beforeAll(() => {
	excerpts = topLevelDeclarations();
});

test.for([
	["Module", MODULE],
	["sloppy Script", SLOPPY],
] as const)(
	"the %s declaration records and optimized results match the control",
	([, options]) => {
		let accepted = 0;
		let withoutReceivers = 0;
		let mentionsOfReceiver = 0;
		const differences: Array<unknown> = [];
		for (const { at, source } of excerpts) {
			const program = parseProgram(source, options);
			if (program instanceof Rejection) continue;
			const { declarations, inputs, describesCalls } = controlDeclarations(
				source,
				options,
			);
			const controls = declarations.filter(
				({ name, families }) => families.get(name)?.ir.kind === "function",
			);
			const candidates = candidateDeclarations(
				program,
				inputs,
				controls[0]?.identity ?? "",
			);
			accepted++;
			if (candidates.length !== 1 || controls.length !== 1) {
				differences.push({
					at,
					source,
					fields: [`declarations: ${candidates.length} vs ${controls.length}`],
				});
				continue;
			}
			const candidate = candidates[0]!;
			const control = withoutUnusedReceiver(controls[0]!);
			if (control !== controls[0]) withoutReceivers++;
			if (options === SLOPPY && /this|super/.test(source)) mentionsOfReceiver++;
			const before = beforeDifferences(candidate, control);
			const actual = optimizeDeclaration(candidate, inputs, describesCalls);
			const expected = optimizeDeclaration(control, inputs, describesCalls);
			const after = (
				["summaries", "lowered", "positions", "callSites", "revisits", "growth"] as const
			).filter((key) => !isDeepStrictEqual(actual[key], expected[key]));
			if (before.length > 0 || after.length > 0) {
				const { withoutReceiver, misreadDecimal } = compareFrontends(source, options);
				differences.push({ at, source, before, after, withoutReceiver, misreadDecimal });
			}
		}
		expect(differences).toEqual([]);
		expect(accepted).toBeGreaterThan(0);
		// The candidate rejects a real use of `this` or `super`, so every accepted mention is
		// in a string, a comment or a longer name, where only the control makes the receiver.
		expect(withoutReceivers).toBe(mentionsOfReceiver);
	},
);
