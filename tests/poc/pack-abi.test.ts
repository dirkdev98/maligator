import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as abiModule from "../../src/compiler/abi.ts";
import type * as operationsModule from "../../src/compiler/runtime-operations.ts";
import { RUNTIME } from "../../src/compiler/runtime-operations.ts";
import { runtimeEnumerator } from "../../src/runtime-pack/compiler-abi.ts";
import { buildsNative } from "./support.ts";

// Preparation compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;

type Abi = typeof abiModule;
type Operations = typeof operationsModule;

describe.skipIf(!buildsNative)("preparing a pack for a compiler", () => {
	let store: string;

	beforeAll(() => {
		store = mkdtempSync(path.join(os.tmpdir(), "mal-pack-abi-"));
	});

	afterEach(() => {
		vi.doUnmock("../../src/compiler/abi.ts");
		vi.doUnmock("../../src/compiler/runtime-operations.ts");
		vi.resetModules();
	});

	afterAll(() => {
		if (store !== undefined) rmSync(store, { recursive: true, force: true });
	});

	async function prepareFor(change: {
		readonly abi?: (abi: Abi) => object;
		readonly operations?: (operations: Operations) => object;
	}) {
		vi.resetModules();
		const { abi, operations } = change;
		if (abi !== undefined)
			vi.doMock("../../src/compiler/abi.ts", async (original) => {
				const module = await original<Abi>();
				return { ...module, ...abi(module) };
			});
		if (operations !== undefined)
			vi.doMock("../../src/compiler/runtime-operations.ts", async (original) => {
				const module = await original<Operations>();
				return { ...module, ...operations(module) };
			});
		const { prepareHostPack } = await import("./support.ts");
		return prepareHostPack({ store });
	}

	it.each<[string, Parameters<typeof prepareFor>[0], string]>([
		[
			"reads a field at another offset",
			{ abi: (abi) => ({ VM_ISOLATE_OFFSET: abi.VM_ISOLATE_OFFSET + 8 }) },
			"VM_ISOLATE_OFFSET",
		],
		[
			"reads a definition row field at another offset",
			{
				abi: ({ DefinitionField }) => ({
					DefinitionField: { ...DefinitionField, siteCount: DefinitionField.keyCount },
				}),
			},
			"DefinitionField.siteCount",
		],
		[
			"numbers two runtime operations the other way around",
			{
				operations: ({ RUNTIME: [first, second, ...others] }) => ({
					RUNTIME: [second, first, ...others],
				}),
			},
			"RUNTIME.constructSpread",
		],
		[
			"has a constant that nothing relates to the header",
			{ abi: () => ({ VM_UNKNOWN_OFFSET: 8 }) },
			"VM_UNKNOWN_OFFSET",
		],
		[
			"lacks a runtime operation of the header",
			{ operations: ({ RUNTIME }) => ({ RUNTIME: RUNTIME.slice(0, -1) }) },
			runtimeEnumerator(RUNTIME.at(-1)!.name),
		],
	])(
		"fails and publishes nothing when the compiler %s",
		async (_, change, named) => {
			await expect(prepareFor(change)).rejects.toThrow(named);
			expect(readdirSync(store)).toEqual([]);
		},
		PREPARE_TIMEOUT_MS,
	);
});
