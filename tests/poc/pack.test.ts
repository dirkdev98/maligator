import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileCApplication, linkWithPack } from "../../bench/poc/pack/link.ts";
import type { PackLink } from "../../bench/poc/pack/link.ts";
import {
	formatProfile,
	parseProfile,
	RUNTIME_PROFILE_FILE,
} from "../../src/native-profile.ts";
import { preparePack } from "../../src/runtime-pack/prepare.ts";
import type { PreparedPack } from "../../src/runtime-pack/prepare.ts";
import { hostTarget } from "./support.ts";

const pocDirectory = path.resolve(import.meta.dirname, "../../bench/poc");
const twoFunctionProgram = path.join(pocDirectory, "fixtures/two-function/main.js");
const runtimeDirectory = path.resolve(import.meta.dirname, "../../runtime");
const testApplication = path.join(pocDirectory, "pack/test-app/app.c");
// Preparation compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;

function nodeOutput(args: ReadonlyArray<string>): string {
	return execFileSync(process.execPath, [twoFunctionProgram, ...args], {
		encoding: "utf8",
	});
}

// A C application compiled against the pack's header and linked with Apple `ld`.
describe.skipIf(hostTarget !== "aarch64-apple-darwin")(
	"aarch64-apple-darwin runtime pack",
	() => {
		let scratch: string;
		let store: string;
		let prepared: PreparedPack;
		let link: PackLink;
		let executable: string;

		beforeAll(() => {
			scratch = mkdtempSync(path.join(os.tmpdir(), "mal-poc-pack-test-"));
			store = path.join(scratch, "packs");
			prepared = preparePack({ store });
			const object = path.join(scratch, "app.o");
			compileCApplication(prepared, testApplication, object);
			executable = path.join(scratch, "app");
			link = linkWithPack(prepared.pack, [object], executable);
		}, PREPARE_TIMEOUT_MS);

		afterAll(() => {
			if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
		});

		it("links with ld from pack.json alone, without diagnostics", () => {
			expect(link.stderr).toBe("");
		});

		it("prints 8 14 for 7", () => {
			expect(execFileSync(executable, ["7"], { encoding: "utf8" })).toBe("8 14\n");
		});

		it.each([["1.5"], ["-0"], ["1e308"], [""]])(
			"matches Node for the number %j",
			(argument) => {
				expect(execFileSync(executable, [argument], { encoding: "utf8" })).toBe(
					nodeOutput([argument]),
				);
			},
		);

		it.each([[["abc"]], [[]]])("prints NaN NaN for non-numeric arguments %j", (args) => {
			expect(execFileSync(executable, args, { encoding: "utf8" })).toBe("NaN NaN\n");
		});

		it("refuses to release a pack that compiles without its profile", () => {
			expect(() =>
				preparePack({ store, release: true, clangProfile: { kind: "none" } }),
			).toThrow("must compile with the runtime's Clang profile");
		});

		it(
			"refuses to release a default pack with a function that changed since training",
			() => {
				const changed = "mal_vm_binary_op";
				const profile = path.join(scratch, "stale.proftext");
				writeFileSync(
					profile,
					formatProfile(
						parseProfile(
							readFileSync(path.join(runtimeDirectory, RUNTIME_PROFILE_FILE), "utf8"),
						).map((entry) => (entry.name === changed ? { ...entry, hash: "1" } : entry)),
					),
				);
				expect(() =>
					preparePack({
						store,
						release: true,
						clangProfile: { kind: "use", path: profile },
					}),
				).toThrow(new RegExp(`is older than the runtime[^]* ${changed}(?:\\n|$)`));
				// The counts are judged after the whole runtime is compiled.
			},
			PREPARE_TIMEOUT_MS,
		);

		it("reuses the prepared pack for an unchanged runtime", () => {
			const again = preparePack({ store });
			expect(again.hit).toBe(true);
			expect(again.packJson).toBe(prepared.packJson);
		});
	},
);
