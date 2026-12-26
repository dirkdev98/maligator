import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { deserialize } from "node:v8";
import type * as V8 from "node:v8";
import { expect, test, vi } from "vitest";
import { probeTransfer } from "../bench/poc/scaling/transfer.ts";
import { PACK_ABI_VERSION } from "../src/compiler/abi.ts";
import {
	linuxPackBaseline,
	PACK_HOST_IMPORT_SLOTS,
	PACK_MANIFEST_SCHEMA,
} from "../src/driver/pack.ts";

vi.mock("node:v8", async (importOriginal) => {
	const v8 = await importOriginal<typeof V8>();
	return { ...v8, deserialize: vi.fn(v8.deserialize) };
});

test.each([
	{
		packTarget: {
			target: "x86_64-unknown-linux-gnu",
			...linuxPackBaseline("x86_64-unknown-linux-gnu"),
		},
		format: "elf",
		machine: 62,
	},
	{
		packTarget: {
			target: "aarch64-unknown-linux-gnu",
			...linuxPackBaseline("aarch64-unknown-linux-gnu"),
		},
		format: "elf",
		machine: 183,
	},
	{
		packTarget: {
			target: "aarch64-apple-darwin",
			minimumOs: "15.0",
			sdk: { version: "15.4" },
		},
		format: "mach-o",
		machine: 0x0100000c,
	},
])(
	"transfer serializes native objects and lowered families for $packTarget.target",
	({ packTarget, format, machine }) => {
		const root = mkdtempSync(path.join(tmpdir(), "mal-probe-transfer-"));
		try {
			const source = "export function main(x) { return x + 1; } console.log(main(2));";
			const entry = path.join(root, "main.js");
			const pack = path.join(root, "pack.json");
			writeFileSync(entry, source);
			writeFileSync(
				pack,
				JSON.stringify({
					...packTarget,
					schema: PACK_MANIFEST_SCHEMA,
					abiVersion: PACK_ABI_VERSION,
					hostImportSlots: PACK_HOST_IMPORT_SLOTS,
					identity: "fictional-pack",
					linkInputs: [],
					linkArgs: [],
					installers: [],
					intlData: { path: "intl.json", size: 0, sha256: "0".repeat(64) },
					files: [],
				}),
			);
			const decoded = vi.mocked(deserialize);
			decoded.mockClear();
			probeTransfer(
				{ root, entry, files: ["main.js"], leaves: [], sourceBytes: source.length },
				pack,
			);
			const messages = decoded.mock.results.map(
				({ value }) =>
					value as {
						body?: { families?: ReadonlyArray<{ name: string; ir?: unknown }> };
						objects?: ReadonlyArray<Uint8Array>;
					},
			);
			const reply = messages.find(({ objects }) => objects !== undefined);
			const main = reply?.body?.families?.find(({ name }) => name === "main");
			expect(main?.ir).toBeDefined();
			expect(reply?.objects?.length).toBeGreaterThan(0);
			for (const bytes of reply!.objects!) {
				const object = Buffer.from(bytes);
				if (format === "elf") {
					expect(object.subarray(0, 4)).toEqual(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
					expect(object.readUInt16LE(18)).toBe(machine);
				} else {
					expect(object.readUInt32LE(0)).toBe(0xfeedfacf);
					expect(object.readUInt32LE(4)).toBe(machine);
				}
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);
