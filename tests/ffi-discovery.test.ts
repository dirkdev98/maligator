import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { LibraryContract } from "../src/ffi/contract.ts";
import type { DiscoveryOptions } from "../src/ffi/discovery.ts";
import { resolveLibrary } from "../src/ffi/discovery.ts";
import { FfiInputs } from "../src/ffi/inputs.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

let root: string;
let starts: string;
let environment: NodeJS.ProcessEnv;
/** Stands for `/usr`, whose libraries pkg-config names without a directory. */
let system: { include: Array<string>; library: Array<string> };

/** A pkg-config that logs each start and prints the flags of the first file it finds. */
beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-discovery-"));
	starts = path.join(root, "starts");
	writeFileSync(starts, "");
	system = {
		include: [path.join(root, "include/triplet"), path.join(root, "include")],
		library: [path.join(root, "lib")],
	};
	for (const directory of ["early", "late", "bin", "lib", "include"])
		mkdirSync(path.join(root, directory));
	const program = path.join(root, "bin/pkg-config");
	writeExecutableFixture(
		program,
		`#!/bin/sh
echo start >> '${starts}'
case "$1" in
--variable=pc_path) echo '${path.join(root, "late")}'; exit;;
--modversion) field=Version;;
--cflags) field=Cflags;;
--static) field=Libs.private;;
*) field=Libs;;
esac
for name; do :; done
for directory in '${path.join(root, "early")}' '${path.join(root, "late")}'; do
	file="$directory/$name.pc"
	if test -f "$file"; then
		while IFS= read -r line; do
			case "$line" in "$field: "*) echo "\${line#*: }";; esac
		done < "$file"
		exit
	fi
done
echo "Package $name was not found" >&2
exit 1
`,
	);
	environment = {
		PATH: path.join(root, "bin"),
		PKG_CONFIG_PATH: path.join(root, "early"),
	};
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function describePackage(directory: string, name: string, text: string): void {
	writeFileSync(path.join(root, directory, `${name}.pc`), text);
}

function installLibrary(file: string, content = "library"): string {
	const installed = path.join(root, "lib", file);
	writeFileSync(installed, content);
	return installed;
}

function resolve(
	find: ReadonlyArray<Partial<LibraryContract["find"][number]>>,
	{ link, ...options }: Partial<DiscoveryOptions & Pick<LibraryContract, "link">> = {},
) {
	return resolveLibrary(
		{
			name: "gauge",
			headers: ["gauge.h"],
			link,
			find: find.map((entry) => ({
				includeDirs: [],
				defines: {},
				libraryDirs: [],
				libraries: [],
				frameworks: [],
				sources: [],
				...entry,
			})),
		} as unknown as LibraryContract,
		{
			environment,
			platform: "linux",
			cross: false,
			system,
			inputs: new FfiInputs(),
			...options,
		},
	);
}

/** How often `operation` started pkg-config. */
function startsDuring(operation: () => void): number {
	const count = () => readFileSync(starts, "utf8").split("\n").length;
	const before = count();
	operation();
	return count() - before;
}

test("an answer of pkg-config holds until a description it read changes", () => {
	installLibrary("libgauge.so");
	describePackage(
		"late",
		"gauge",
		"Version: 1.2\nCflags: -DGAUGE=1\nLibs: -lgauge\nRequires: dial >= 2.0, meter\n",
	);
	for (const name of ["dial", "meter"])
		describePackage("late", name, "Version: 2.1\nCflags:\nLibs:\n");
	const find = [{ pkgConfig: "gauge" }];
	expect(startsDuring(() => resolve(find))).toBeGreaterThan(0);
	expect(
		startsDuring(() => {
			const { version, compileArguments } = resolve(find);
			expect(version).toBe("1.2");
			expect(compileArguments).toContain("-DGAUGE=1");
		}),
	).toBe(0);

	describePackage("late", "meter", "Version: 2.2\nCflags:\nLibs:\n");
	expect(startsDuring(() => resolve(find))).toBeGreaterThan(0);
	expect(startsDuring(() => resolve(find))).toBe(0);
});

test("a description that comes earlier on the search path replaces a known answer", () => {
	installLibrary("libgauge.so");
	describePackage("late", "gauge", "Version: 1.2\nCflags:\nLibs: -lgauge\n");
	const find = [{ pkgConfig: "gauge" }];
	expect(resolve(find).version).toBe("1.2");
	describePackage("early", "gauge", "Version: 1.3\nCflags:\nLibs: -lgauge\n");
	expect(resolve(find).version).toBe("1.3");
});

test("a package that was missing is found once it is installed", () => {
	installLibrary("libgauge.so");
	const source = path.join(root, "gauge.c");
	writeFileSync(source, "");
	const find = [{ pkgConfig: "gauge" }, { sources: [source] }];
	expect(resolve(find).method).toBe("sources");
	expect(startsDuring(() => expect(resolve(find).method).toBe("sources"))).toBe(0);
	describePackage("early", "gauge", "Version: 1.2\nCflags:\nLibs: -lgauge\n");
	expect(resolve(find).method).toBe("pkg-config");
});

test("requirements that pkg-config computes are asked for again", () => {
	installLibrary("libgauge.so");
	describePackage(
		"late",
		"gauge",
		"part=dial\nVersion: 1.2\nCflags:\nLibs: -lgauge\nRequires: ${part}\n",
	);
	const find = [{ pkgConfig: "gauge" }];
	resolve(find);
	expect(startsDuring(() => resolve(find))).toBeGreaterThan(0);
});

test("a package of the distribution is taken from the directories pkg-config leaves out", () => {
	const shared = installLibrary("libgauge.so");
	const archive = installLibrary("libgauge.a");
	const [triplet, include] = system.include;
	describePackage(
		"late",
		"gauge",
		`Version: 1.2\nCflags: -I${triplet} -I${include}/gauge-1\nLibs: -lgauge -lpthread\nLibs.private: -lgauge -lpthread -lm\n`,
	);
	const find = [{ pkgConfig: "gauge" }];
	expect(resolve(find, { link: "shared" })).toMatchObject({
		compileArguments: [
			`-I${include}/gauge-1`,
			"-idirafter",
			triplet,
			"-idirafter",
			include,
		],
		linkInputs: [
			{ kind: "shared", name: "gauge", path: shared },
			{ kind: "system", name: "pthread" },
		],
	});
	expect(resolve(find, { link: "static" }).linkInputs).toEqual([
		{ kind: "archive", path: archive },
		{ kind: "system", name: "pthread" },
		{ kind: "system", name: "m" },
	]);
});

test("paths to the distribution's directories come after the compiler's own", () => {
	installLibrary("libgauge.so");
	const [triplet, include] = system.include;
	const { compileArguments, linkInputs } = resolve([
		{ includeDirs: [include!], libraryDirs: system.library, libraries: ["gauge"] },
	]);
	expect(compileArguments).toEqual(["-idirafter", triplet, "-idirafter", include]);
	expect(linkInputs).toEqual([
		{ kind: "shared", name: "gauge", path: path.join(root, "lib/libgauge.so") },
	]);
});

test("a library links shared by default while its archive lacks a dependency", () => {
	installLibrary("libgauge.so");
	installLibrary("libgauge.a");
	describePackage(
		"late",
		"gauge",
		"Version: 1.2\nLibs: -lgauge\nLibs.private: -lgauge -ldial\n",
	);
	const find = [{ pkgConfig: "gauge" }];
	expect(resolve(find).link).toBe("shared");
	expect(() => resolve(find, { link: "static" })).toThrow("no library for -ldial in");
	installLibrary("libdial.a");
	expect(resolve(find).link).toBe("static");
});

test("each library links in the form that is there", () => {
	const archive = installLibrary("libgauge.a");
	const shared = installLibrary("libdial.so");
	const find = [{ libraries: ["gauge", "dial"] }];
	expect(resolve(find).linkInputs).toEqual([
		{ kind: "archive", path: archive },
		{ kind: "shared", name: "dial", path: shared },
	]);
	expect(() => resolve(find, { link: "shared" })).toThrow(
		"no shared library for -lgauge in",
	);
	expect(() => resolve(find, { link: "static" })).toThrow(
		"no static archive for libdial.a",
	);
});

test("frameworks of a package are linked however it spells them, weak only if all do", () => {
	const shared = installLibrary("libgauge.dylib");
	describePackage(
		"late",
		"gauge",
		[
			"Version: 1.2",
			"Libs: -lgauge -framework Anchor -Wl,-framework,Buoy -Wl,-weak_framework,Chart,-framework,Dock",
			"Libs.private: -weak_framework Ebb -Wl,-weak_framework,Anchor -Wl,-dead_strip",
			"",
		].join("\n"),
	);
	const { linkInputs } = resolve([{ pkgConfig: "gauge" }], { platform: "darwin" });
	expect(linkInputs).toEqual([
		{ kind: "shared", name: "gauge", path: shared },
		{ kind: "framework", name: "Anchor" },
		{ kind: "framework", name: "Buoy" },
		{ kind: "framework", name: "Chart", weak: true },
		{ kind: "framework", name: "Dock" },
		{ kind: "framework", name: "Ebb", weak: true },
		{ kind: "flag", value: "-Wl,-dead_strip" },
	]);
});

test("a linker script stands for the libraries it names", () => {
	installLibrary(
		"libgauge.so",
		"/* GNU ld script */\nINPUT(libgauge.so.6 AS_NEEDED(-ldial))\n",
	);
	const gauge = installLibrary("libgauge.so.6");
	const dial = installLibrary("libdial.so");
	expect(resolve([{ libraries: ["gauge"] }]).linkInputs).toEqual([
		{ kind: "shared", name: "libgauge.so.6", path: gauge },
		{ kind: "shared", name: "dial", path: dial },
	]);
});

test("a build for another target refuses what this machine installed", () => {
	installLibrary("libgauge.so");
	describePackage("late", "gauge", "Version: 1.2\nLibs: -lgauge\n");
	const remedy = "copy the target's headers and libraries into the project";
	for (const find of [
		{ pkgConfig: "gauge" },
		{ includeDirs: [`${system.include[1]}/gauge-1`], libraries: ["gauge"] },
		{ libraryDirs: system.library, libraries: ["gauge"] },
	])
		expect(() => resolve([find], { cross: true })).toThrow(remedy);
	expect(() => resolve([{ libraries: ["gauge"] }], { cross: true })).toThrow(
		"no library for -lgauge",
	);
});
