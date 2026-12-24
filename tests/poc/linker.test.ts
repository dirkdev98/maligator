import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import { pinnedLinker } from "#driver/linker";
import { macosSdk, sdkLinkArguments } from "../../src/apple-sdk.ts";
import { linksMachO, removeProjects, scratchRoot } from "./support.ts";

afterAll(removeProjects);

/** Compiles a C program and links the object with the shipped linker. */
function linkC(source: string, flags: ReadonlyArray<string>, sdk: string) {
	const directory = scratchRoot();
	const file = path.join(directory, "main.c");
	const object = path.join(directory, "main.o");
	const output = path.join(directory, "main");
	writeFileSync(file, source);
	execFileSync("cc", ["-arch", "arm64", "-O1", ...flags, "-c", file, "-o", object]);
	const linked = spawnSync(
		pinnedLinker().path,
		[
			"-flavor",
			"darwin",
			"-arch",
			"arm64",
			"-platform_version",
			"macos",
			"14.0",
			"14.0",
			"-o",
			output,
			object,
			...sdkLinkArguments(sdk, path.join(directory, "stubs")),
		],
		{ encoding: "utf8" },
	);
	return { linked, output };
}

/** The SDK's system libraries, offered for one more architecture than any linker knows. */
function sdkOfTomorrow(): string {
	const directory = path.join(scratchRoot(), "sdk");
	const installed = macosSdk(process.env).path;
	mkdirSync(path.join(directory, "usr/lib"), { recursive: true });
	for (const name of ["libSystem.tbd", "libc++.tbd", "libc++abi.tbd"]) {
		const stub = readFileSync(path.join(installed, "usr/lib", name), "utf8");
		writeFileSync(
			path.join(directory, "usr/lib", name),
			stub.replaceAll(/\barm64e-macos\b/g, "arm64e-macos, arm64e.x9-macos"),
		);
	}
	return directory;
}

test.skipIf(!linksMachO)("links C against an SDK that names a newer architecture", () => {
	const { linked, output } = linkC(
		'#include <stdio.h>\nint main(void) { return puts("from tomorrow") < 0; }\n',
		[],
		sdkOfTomorrow(),
	);
	expect(linked.status, linked.stderr).toBe(0);
	expect(execFileSync(output, { encoding: "utf8" })).toBe("from tomorrow\n");
});

test.skipIf(!linksMachO)("refuses an object compiled for link-time optimization", () => {
	const { linked } = linkC(
		"int main(void) { return 0; }\n",
		["-flto"],
		macosSdk(process.env).path,
	);
	expect(linked.status).not.toBe(0);
	expect(linked.stderr).toContain("compile it without link-time optimization");
});
