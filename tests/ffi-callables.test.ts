import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { planBindings } from "../src/ffi/binding-plan.ts";
import { extractCModel } from "../src/ffi/c-extract.ts";
import type { CModel } from "../src/ffi/c-model.ts";
import { loadLibraryContract } from "../src/ffi/contract.ts";
import { generateDeclarations } from "../src/ffi/declarations.ts";
import type { MaligatorFfiValueFacts } from "../src/public-api.d.ts";
import contract from "./fixtures/ffi-callables/callables.ffi.ts";
import { literalDefinitionHost } from "./helpers/definition-host.ts";

describe("returned C function contracts", () => {
	let model: CModel;
	beforeAll(() => {
		const compiler = process.env.CC ?? "clang";
		const version = spawnSync(compiler, ["--version"], { encoding: "utf8" });
		expect(version.status, version.stderr).toBe(0);
		model = extractCModel({
			compiler: { path: compiler, version: version.stdout.split("\n")[0]! },
			environment: process.env,
			headers: ["callables.h"],
			compileArguments: [
				"-I",
				path.resolve(import.meta.dirname, "fixtures/ffi-callables"),
			],
		});
	});
	it.each([
		"export function callable_choose(mode: number): ((arg1: number) => number) | null;",
		"export function callable_choose_async(mode: number): Promise<((arg1: number) => number) | null>;",
		"export function callable_bytes(): ((arg1: ArrayBufferLike | ArrayBufferView) => number) | null;",
		"export function callable_out(): ((arg1: number) => { result: number; arg2: number }) | null;",
		"export function callable_factory(): ((arg1: number) => ((arg1: number) => number) | null) | null;",
	])("declares the callable ABI %s", (signature) => {
		const plan = planBindings(model, { types: {}, functions: contract.functions });
		const declarations = [...generateDeclarations([{ name: "callables", plan }])].join(
			"",
		);
		expect(declarations).toContain(signature);
	});
	it("leaves a function pointer unbound without a lifetime assertion", () => {
		const plan = planBindings(model, { types: {}, functions: {} });
		expect(plan.unbound.some(({ name }) => name === "callable_choose")).toBe(true);
	});
	it("declares callable table fields with their C signatures", () => {
		const plan = planBindings(model, {
			types: contract.types,
			functions: contract.functions,
		});
		const declarations = [...generateDeclarations([{ name: "callables", plan }])].join(
			"",
		);
		expect(declarations).toContain(
			"readonly self: ((arg1: CallableTable, arg2: number) => number) | null;",
		);
		expect(declarations).toContain("readonly fixed: ((arg2: number) => number) | null;");
	});
	it("rejects an owner lifetime on a returned function without an owner", () => {
		expect(() =>
			planBindings(model, {
				types: {},
				functions: {
					callable_choose: { returns: { callable: { lifetime: "owner" } } },
				},
			}),
		).toThrow("owner lifetime requires a function-table field");
	});
	it("rejects an owner lifetime introduced by a library-lifetime function", () => {
		expect(() =>
			planBindings(model, {
				types: {},
				functions: {
					callable_factory: {
						returns: {
							callable: {
								lifetime: "library",
								returns: { callable: { lifetime: "owner" } },
							},
						},
					},
				},
			}),
		).toThrow("owner lifetime requires a function-table field");
	});
	it("rejects a callable field absent from the header", () => {
		expect(() =>
			planBindings(model, {
				types: {
					CallableTable: {
						handle: {},
						fields: { absent: { callable: { lifetime: "owner" } } },
					},
				},
				functions: {},
			}),
		).toThrow("the handle has no such field");
	});
	it("declares callable fields in a view family", () => {
		const plan = planBindings(model, {
			types: {
				CallableTable: {
					handle: { views: ["CallableState"] },
					fields: { transform: { callable: { lifetime: "owner" } } },
				},
				CallableState: { handle: {} },
			},
			functions: {},
		});
		const declarations = [...generateDeclarations([{ name: "callables", plan }])].join(
			"",
		);
		const table = declarations.match(
			/export interface CallableTable extends CallableState \{([\s\S]*?)\n\t\}/,
		)?.[1];
		expect(table).toMatch(/\btransform:\s*\(\(\w+: number\) => number\) \| null/);
	});
	it("rejects callable facts on an input", () => {
		expect(() =>
			planBindings(model, {
				types: {},
				functions: {
					callable_choose: { params: { mode: { callable: { lifetime: "library" } } } },
				},
			}),
		).toThrow("applies to returned function pointers");
	});
	it("rejects a parameter position outside the pointed-to signature", () => {
		expect(() =>
			planBindings(model, {
				types: {},
				functions: {
					callable_choose: {
						returns: { callable: { lifetime: "library", params: { "2": {} } } },
					},
				},
			}),
		).toThrow("function pointer has no such parameter");
	});
	it.each<MaligatorFfiValueFacts>([
		{ borrowed: true },
		{ fresh: true },
		{ free: "release" },
		{ string: true },
		{ callback: {} },
	])("rejects conflicting callable facts %j", (facts) => {
		expect(() =>
			planBindings(model, {
				types: {},
				functions: {
					callable_choose: {
						returns: { ...facts, callable: { lifetime: "library" } },
					},
				},
			}),
		).toThrow("cannot accompany another value representation");
	});
	it("leaves a variadic function pointer unbound without a fixed signature", () => {
		const plan = planBindings(model, {
			types: {},
			functions: {
				callable_variadic: { returns: { callable: { lifetime: "library" } } },
			},
		});
		expect(plan.unbound.find(({ name }) => name === "callable_variadic")?.gaps).toEqual([
			{
				at: "return",
				code: "unsupported",
				reason: "a callable function pointer needs a fixed signature",
			},
		]);
	});
	it.each([
		[{}, /callable\.lifetime.*library.*owner/],
		[{ lifetime: "call" }, /callable\.lifetime.*library.*owner/],
		[{ lifetime: "library", params: { value: {} } }, /callable\.params\.value.*1-based/],
		[{ lifetime: "library", params: { "0": {} } }, /callable\.params\.0.*1-based/],
	] as const)("rejects an incomplete callable contract %j", async (callable, reason) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-callable-facts-"));
		try {
			writeFileSync(
				path.join(directory, "library.ffi.ts"),
				`export default ${JSON.stringify({
					headers: ["callables.h"],
					find: [{ includeDirs: ["."], sources: ["callables.c"] }],
					functions: { callable_choose: { returns: { callable } } },
				})};`,
			);
			await expect(
				loadLibraryContract(
					"callables",
					{ contract: "library.ffi.ts" },
					literalDefinitionHost(directory),
				),
			).rejects.toThrow(reason);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
