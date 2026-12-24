import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
	assertReleaseNotices,
	missingReleaseLicenses,
} from "../scripts/release-licenses.ts";
import packFiles from "./fixtures/release-licenses/pack-files.json" with { type: "json" };

// The x86-64 capture omits its training-only Clang profile archive.
test.each(Object.entries(packFiles))(
	"records the pack inputs for %s",
	(_target, files) => {
		expect(missingReleaseLicenses(files)).toEqual([]);
	},
);

test("records staged variant files and release metadata", () => {
	expect(
		missingReleaseLicenses([
			"lib/mutable-realms-eval/libmal_runtime.a",
			"objects/locked-realms/pack_main.o",
			"intl/index.json",
			"intl/date/en.postcard",
			"locked-realms-eval.json",
			"runtime.json",
			"node_modules/@maligator/runtime-linux-x64/package.json",
			"node_modules/@maligator/runtime-linux-x64/lib/locked-realms/libmal_runtime.a",
			"package.json",
			"artifact.json",
			"SHA256SUMS",
			"bin/maligator",
			"bin/maligator.js",
			"libexec/maligator-ld",
			"THIRD_PARTY_NOTICES.md",
			"LICENSE",
		]),
	).toEqual([]);
});

test("refuses a new library beside a recorded variant file", () => {
	const unknown = "lib/mutable-realms-eval/libfable.a";
	expect(
		missingReleaseLicenses(["lib/mutable-realms-eval/libmal_runtime.a", unknown]),
	).toEqual([unknown]);
});

test("refuses notices with a missing release component", () => {
	const notices = readFileSync("THIRD_PARTY_NOTICES.md", "utf8");
	expect(() => assertReleaseNotices(notices)).not.toThrow();
	expect(() => assertReleaseNotices(notices.replace("## Zig compiler-rt\n", ""))).toThrow(
		"Zig compiler-rt",
	);
});
