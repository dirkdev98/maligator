import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import { probeTransfer } from "../bench/poc/scaling/transfer.ts";
import { PACK_ABI_VERSION } from "../src/compiler/abi.ts";
import {
	linuxPackBaseline,
	PACK_HOST_IMPORT_SLOTS,
	PACK_MANIFEST_SCHEMA,
} from "../src/driver/pack.ts";

test.each([
	{
		target: "x86_64-unknown-linux-gnu",
		...linuxPackBaseline("x86_64-unknown-linux-gnu"),
	},
	{
		target: "aarch64-unknown-linux-gnu",
		...linuxPackBaseline("aarch64-unknown-linux-gnu"),
	},
	{ target: "aarch64-apple-darwin", minimumOs: "15.0", sdk: { version: "15.4" } },
])("transfer probes can emit one module for $target", (target) => {
	const root = mkdtempSync(path.join(tmpdir(), "mal-probe-transfer-"));
	try {
		const source = "export function main(x) { return x + 1; } console.log(main(2));";
		const entry = path.join(root, "main.js");
		const pack = path.join(root, "pack.json");
		writeFileSync(entry, source);
		writeFileSync(
			pack,
			JSON.stringify({
				...target,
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
		const result = probeTransfer(
			{ root, entry, files: ["main.js"], leaves: [], sourceBytes: source.length },
			pack,
		);
		expect(result.modules).toBe(1);
		expect(result.bodies.objectBytes).toBeGreaterThan(0);
		expect(result.bodies.bodyBytes).toBeGreaterThan(Buffer.byteLength(source));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
