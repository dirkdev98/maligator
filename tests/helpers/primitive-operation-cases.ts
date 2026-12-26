import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import type { PrimordialPolicy } from "../../src/driver/pack.ts";
import { buildBackendPairs, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "./node-reference.ts";

interface PrimitiveCase {
	name: string;
	file: string;
	expected?: string;
	environments?: ReadonlyArray<NodeJS.ProcessEnv>;
}

const stressWithHostGc = { ...STRESS_ENV, MAL_HOST_GC: "1" };
const cases: ReadonlyArray<PrimitiveCase> = [
	{
		name: "preserves primitive constructor inputs",
		file: "primitive-constructor-inputs.mjs",
		environments: [stressWithHostGc],
	},
	{
		name: "preserves wrapper property keys, identity, and object observations",
		file: "primitive-wrapper-observations.mjs",
	},
	{
		name: "preserves primitive wrapper flow and identity",
		file: "primitive-wrapper-flow.mjs",
	},
	{
		name: "preserves inherited toLocaleString dispatch and argument order",
		file: "inherited-wrapper-tolocalestring.mjs",
	},
	{
		name: "preserves inherited Object valueOf boxing, identity, and argument effects",
		file: "inherited-wrapper-valueof.mjs",
	},
	{
		name: "preserves primitive slots and own-property state at materialization",
		file: "primitive-wrapper-state.mjs",
	},
	{
		name: "preserves immutable wrapper payloads, identity, and coercion effects",
		file: "primitive-wrapper-payloads.mjs",
	},
	{
		name: "preserves Boolean text, boxed receivers, and mutable callee identity",
		file: "boolean-text.mjs",
	},
	{
		name: "preserves typed character kernels, lazy strings, and coercion order",
		file: "typed-string-characters.mjs",
	},
	{
		name: "preserves primitive parameter specialization and cell effects",
		file: "primitive-cell-parameters.mjs",
	},
	{
		name: "preserves immutable Symbol data, registry effects, and cell identity",
		file: "symbol-cell-consumers.mjs",
	},
	{
		name: "preserves observation-point primitive folds and effects",
		file: "observed-primitive-consumers.mjs",
	},
	{
		name: "preserves primitive cell initialization and immutable payloads",
		file: "primitive-cell-consumers.mjs",
	},
	{
		name: "preserves String argument wrapper coercions and effects",
		file: "wrapper-string-arguments-consumers.mjs",
	},
	{
		name: "preserves primitive argument wrapper coercions and effects",
		file: "wrapper-primitive-arguments-consumers.mjs",
	},
	{
		name: "preserves numeric Math wrapper coercions and effects",
		file: "wrapper-math-consumers.mjs",
	},
	{
		name: "preserves wrapper coercion consumers and identity boundaries",
		file: "wrapper-coercion-consumers.mjs",
	},
	{
		name: "preserves wrapper predicate consumers and conversion boundaries",
		file: "wrapper-predicate-consumers.mjs",
		expected: "wrapper predicate consumers passed\n",
	},
	{
		name: "preserves Boolean result profiles",
		file: "boolean-result-profiles.mjs",
		environments: [{}, stressWithHostGc],
	},
	{
		name: "preserves primitive function identities and rejected construction",
		file: "static-primitive-identities.mjs",
		expected: "primitive identities passed\n",
		environments: [{}, stressWithHostGc],
	},
	{
		name: "preserves exact sum and iterator closing",
		file: "static-math-sum.mjs",
		expected: "1\n-0\n-0\nTypeError\ninr\n",
		environments: [STRESS_ENV],
	},
	{
		name: "preserves values and coercion order",
		file: "static-primitive-operations.mjs",
		environments: [{}, stressWithHostGc],
	},
];

const localFixture = (file: string) => path.resolve("tests/local", file);

export function describePrimitiveOperations(primordials: PrimordialPolicy): void {
	describe(`${primordials} primordials`, () => {
		let outDir: string | undefined;
		let products: ReturnType<typeof buildBackendPairs>;
		beforeAll(() => {
			outDir = mkdtempSync(path.join(os.tmpdir(), "mal-primitive-operations-"));
			products = buildBackendPairs(
				cases.map(({ file }) => ({
					fixture: localFixture(file),
					name: path.basename(file, ".mjs"),
				})),
				{ config: resolveBuildConfig({ engine: { primordials } }), outDir },
			);
		}, 600_000);

		afterAll(() => {
			if (outDir !== undefined) rmSync(outDir, { recursive: true, force: true });
		});

		it.each(cases)(
			"$name",
			({ file, expected, environments = [{}, STRESS_ENV] }) => {
				const pair = products[cases.findIndex((entry) => entry.file === file)]!;
				const stdout = expected ?? nodeReferenceOutput([localFixture(file)]);
				for (const binary of [pair.compiled, pair.interpreted]) {
					for (const env of environments) {
						expect(runToStdout(binary, { env })).toBe(stdout);
					}
				}
			},
			600_000,
		);
	});
}
