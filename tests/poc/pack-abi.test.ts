import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as abiModule from "../../src/compiler/abi.ts";
import type * as irModule from "../../src/compiler/ir.ts";
import { buildsNative } from "./support.ts";

// Preparation compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;

type Abi = typeof abiModule;
type Ir = typeof irModule;

describe.skipIf(!buildsNative)("preparing a pack for a compiler", () => {
	let store: string;

	beforeAll(() => {
		store = mkdtempSync(path.join(os.tmpdir(), "mal-pack-abi-"));
	});

	afterEach(() => {
		vi.doUnmock("../../src/compiler/abi.ts");
		vi.doUnmock("../../src/compiler/ir.ts");
		vi.resetModules();
	});

	afterAll(() => {
		if (store !== undefined) rmSync(store, { recursive: true, force: true });
	});

	async function prepareFor(change: {
		readonly abi?: (abi: Abi) => object;
		readonly ir?: (ir: Ir) => object;
	}) {
		vi.resetModules();
		const { abi, ir } = change;
		if (abi !== undefined)
			vi.doMock("../../src/compiler/abi.ts", async (original) => {
				const module = await original<Abi>();
				return { ...module, ...abi(module) };
			});
		if (ir !== undefined)
			vi.doMock("../../src/compiler/ir.ts", async (original) => {
				const module = await original<Ir>();
				return { ...module, ...ir(module) };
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
				ir: ({ RUNTIME: [first, second, ...others] }) => ({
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
			{ ir: ({ RUNTIME }) => ({ RUNTIME: RUNTIME.slice(0, -1) }) },
			"MAL_POC_RUNTIME_COUNTED_CALL",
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
