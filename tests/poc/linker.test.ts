import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import { pinnedLinker } from "#driver/linker";
import { cliBuild } from "../../bench/poc/scaling/harness.ts";
import { macosSdk, sdkLinkArguments } from "../../src/apple-sdk.ts";
import { readElf } from "../../src/compiler/elf.ts";
import {
	buildsNative,
	linksMachO,
	preparedPack,
	removeProjects,
	scratchRoot,
} from "./support.ts";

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
		const updated = stub.replaceAll(/\barm64-macos\b/g, "arm64-macos, arm64e.x9-macos");
		if (name === "libSystem.tbd") expect(updated).toContain("arm64e.x9-macos");
		writeFileSync(path.join(directory, "usr/lib", name), updated);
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

test.skipIf(!buildsNative)("links C whose debugging information is compressed", () => {
	const directory = scratchRoot();
	const source = path.join(directory, "start.c");
	const fields = Array.from({ length: 200 }, (_, index) => `int harbor_${index};`);
	writeFileSync(
		source,
		`struct manifest { ${fields.join(" ")} } manifest;\nint _start(void) { return manifest.harbor_7; }\n`,
	);
	const arm64 = process.arch === "arm64";
	const target = process.platform === "darwin" ? ["-target", "aarch64-linux-gnu"] : [];
	const compressed = path.join(directory, "compressed.o");
	execFileSync("cc", [
		...target,
		"-ffreestanding",
		"-g",
		"-gz=zlib",
		"-c",
		source,
		"-o",
		compressed,
	]);
	const { sections } = readElf(readFileSync(compressed));
	const SHF_COMPRESSED = 0x800;
	expect(
		sections.some(
			({ name, flags }) => name.startsWith(".debug_") && (flags & SHF_COMPRESSED) !== 0,
		),
	).toBe(true);
	const linked = spawnSync(
		pinnedLinker().path,
		[
			"-flavor",
			"gnu",
			"-m",
			arm64 ? "aarch64linux" : "elf_x86_64",
			"--strip-debug",
			"-o",
			path.join(directory, "start"),
			compressed,
		],
		{ encoding: "utf8" },
	);
	expect(linked.stderr).toBe("");
	expect(linked.status).toBe(0);
});

test.skipIf(!buildsNative)(
	"links a program whose functions call each other in one long chain",
	() => {
		const directory = scratchRoot();
		const entry = path.join(directory, "chain.mjs");
		const output = path.join(directory, "chain");
		const length = 8000;
		const steps = Array.from(
			{ length },
			(_, step) =>
				`function step${step}(left) { return left === 0 ? ${step} : step${(step + 1) % length}(left - 1); }`,
		);
		writeFileSync(entry, [...steps, "console.log(step0(12));", ""].join("\n"));
		const built = cliBuild({
			entry,
			output,
			store: path.join(directory, "store"),
			pack: preparedPack(),
			traceFile: path.join(directory, "trace.json"),
		});
		expect(built.status, built.stderr).toBe(0);
		expect(execFileSync(output, { encoding: "utf8" })).toBe("12\n");
	},
	5 * 60_000,
);
