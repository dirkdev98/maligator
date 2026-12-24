import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { LibraryContract } from "../src/ffi/contract.ts";
import { resolveLibrary } from "../src/ffi/discovery.ts";
import { FfiInputs } from "../src/ffi/inputs.ts";

let root: string;
let starts: string;
let environment: NodeJS.ProcessEnv;

/** A pkg-config that logs each start and prints the flags of the first file it finds. */
beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-discovery-"));
	starts = path.join(root, "starts");
	writeFileSync(starts, "");
	for (const directory of ["early", "late", "bin"]) mkdirSync(path.join(root, directory));
	const program = path.join(root, "bin/pkg-config");
	writeFileSync(
		program,
		`#!/bin/sh
echo start >> '${starts}'
case "$1" in
--variable=pc_path) echo '${path.join(root, "late")}'; exit;;
--modversion) field=Version;;
--cflags) field=Cflags;;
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
		{ mode: 0o755 },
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

function resolve(find: ReadonlyArray<Partial<LibraryContract["find"][number]>>) {
	return resolveLibrary(
		{
			name: "gauge",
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
		{ environment, platform: process.platform, cross: false, inputs: new FfiInputs() },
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
		startsDuring(() =>
			expect(resolve(find)).toMatchObject({
				version: "1.2",
				compileArguments: ["-DGAUGE=1"],
			}),
		),
	).toBe(0);

	describePackage("late", "meter", "Version: 2.2\nCflags:\nLibs:\n");
	expect(startsDuring(() => resolve(find))).toBeGreaterThan(0);
	expect(startsDuring(() => resolve(find))).toBe(0);
});

test("a description that comes earlier on the search path replaces a known answer", () => {
	describePackage("late", "gauge", "Version: 1.2\nCflags:\nLibs: -lgauge\n");
	const find = [{ pkgConfig: "gauge" }];
	expect(resolve(find).version).toBe("1.2");
	describePackage("early", "gauge", "Version: 1.3\nCflags:\nLibs: -lgauge\n");
	expect(resolve(find).version).toBe("1.3");
});

test("a package that was missing is found once it is installed", () => {
	const source = path.join(root, "gauge.c");
	writeFileSync(source, "");
	const find = [{ pkgConfig: "gauge" }, { sources: [source] }];
	expect(resolve(find).method).toBe("sources");
	expect(startsDuring(() => expect(resolve(find).method).toBe("sources"))).toBe(0);
	describePackage("early", "gauge", "Version: 1.2\nCflags:\nLibs: -lgauge\n");
	expect(resolve(find).method).toBe("pkg-config");
});

test("requirements that pkg-config computes are asked for again", () => {
	describePackage(
		"late",
		"gauge",
		"part=dial\nVersion: 1.2\nCflags:\nLibs: -lgauge\nRequires: ${part}\n",
	);
	const find = [{ pkgConfig: "gauge" }];
	resolve(find);
	expect(startsDuring(() => resolve(find))).toBeGreaterThan(0);
});
