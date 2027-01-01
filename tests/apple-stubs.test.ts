import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { readStub, visibleExports, writeStub } from "../src/apple-stubs.ts";
import { systemStubs } from "../src/runtime-pack/system-stubs.ts";

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(path.join(os.tmpdir(), "maligator-stubs-test-"));
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

/** An umbrella library that passes on `libdepot`, as `libSystem` does with its parts. */
const UMBRELLA = `--- !tapi-tbd
tbd-version:     4
targets:         [ x86_64-macos, arm64e-macos,
                   arm64e.x9-macos ]
install-name:    '/usr/lib/libharbor.dylib'
current-version: 12.4
reexported-libraries:
  - targets:         [ x86_64-macos, arm64e-macos, arm64e.x9-macos ]
    libraries:       [ '/usr/lib/system/libdepot.dylib' ]
exports:
  - targets:         [ x86_64-macos ]
    symbols:         [ _harbor_legacy ]
  - targets:         [ x86_64-macos, arm64e-macos, arm64e.x9-macos ]
    symbols:         [ _harbor_open, '$ld$previous$harbor' ]
    weak-symbols:    [ __Znwm ]
    objc-classes:    [ HarborMaster ]
--- !tapi-tbd
tbd-version:     4
targets:         [ x86_64-macos, arm64e-macos, arm64e.x9-macos ]
install-name:    '/usr/lib/system/libdepot.dylib'
exports:
  - targets:         [ arm64e-macos, arm64e.x9-macos ]
    symbols:         [ _depot_load ]
    thread-local-symbols: [ _depot_errno ]
...
`;

test("a program sees the exports for its architecture, passed-on libraries included", () => {
	const seen = visibleExports(readStub(UMBRELLA, "libharbor.tbd"));
	expect([...seen.symbols].sort()).toEqual([
		"$ld$previous$harbor",
		"_depot_load",
		"_harbor_open",
	]);
	expect([...seen.weak]).toEqual(["__Znwm"]);
	expect([...seen.threadLocal]).toEqual(["_depot_errno"]);
	expect([...seen.objcClasses]).toEqual(["HarborMaster"]);
});

test("a written stub describes the same libraries for arm64 alone", () => {
	const libraries = readStub(UMBRELLA, "libharbor.tbd");
	const written = writeStub(libraries);
	expect(readStub(written, "copy.tbd")).toEqual(libraries);
	expect(written).not.toMatch(/x86_64|arm64e/);
});

test("a list as long as a large framework's is read in seconds", () => {
	const names = Array.from({ length: 100_000 }, (_, index) => `_harbor_berth_${index}`);
	const text = `--- !tapi-tbd
tbd-version: 4
targets: [ arm64-macos ]
install-name: '/usr/lib/libharbor.dylib'
exports:
  - targets: [ arm64-macos ]
    symbols: [ ${names.join(",\n               ")} ]
...
`;
	const [library] = readStub(text, "libharbor.tbd");
	expect(library!.exports.symbols.size).toBe(names.length);
}, 5_000);

test("rejects a file in another version of the format", () => {
	expect(() => readStub("--- !tapi-tbd-v3\narchs: [ arm64 ]\n...\n", "old.tbd")).toThrow(
		/(?=.*old\.tbd)(?=.*\bstub\b)/i,
	);
	expect(() => readStub("--- !tapi-tbd\ntbd-version: 5\n...\n", "new.tbd")).toThrow(
		/(?=.*new\.tbd)(?=.*\bversion\b)/i,
	);
});

/** An arm64 object that only leaves `names` to other link inputs. */
function objectImporting(names: ReadonlyArray<string>): Buffer {
	const header = Buffer.from(
		"cffaedfe0c000001000000000100000001000000180000000000000000000000",
		"hex",
	);
	const command = Buffer.alloc(24);
	const symbols = Buffer.alloc(names.length * 16);
	let strings = "\0";
	names.forEach((name, index) => {
		symbols.writeUInt32LE(strings.length, index * 16);
		symbols.writeUInt8(1, index * 16 + 4);
		strings += `${name}\0`;
	});
	const symbolOffset = header.length + command.length;
	const fields = [2, command.length, symbolOffset, names.length];
	fields.push(symbolOffset + symbols.length, strings.length);
	fields.forEach((field, index) => command.writeUInt32LE(field, index * 4));
	return Buffer.concat([header, command, symbols, Buffer.from(strings, "latin1")]);
}

function stubsFor(names: ReadonlyArray<string>) {
	const libraries = path.join(directory, "usr/lib");
	mkdirSync(libraries, { recursive: true });
	writeFileSync(path.join(libraries, "libSystem.B.tbd"), UMBRELLA);
	writeFileSync(
		path.join(libraries, "libc++.1.tbd"),
		UMBRELLA.replaceAll("harbor", "cpp").replaceAll("depot", "abi"),
	);
	const object = path.join(directory, "runtime.o");
	writeFileSync(object, objectImporting(names));
	return systemStubs([object], directory);
}

test("a pack's stubs hold the names its files import and nothing else", () => {
	const stubs = stubsFor(["_harbor_open", "_depot_load", "_mal_program", "_cpp_open"]);
	const names = Object.fromEntries(
		stubs.map(({ name, text }) => [
			name,
			[...visibleExports(readStub(text, name)).symbols].sort(),
		]),
	);
	expect(names).toEqual({
		"libc++.1.tbd": ["_cpp_open"],
		"libSystem.B.tbd": ["_depot_load", "_harbor_open"],
	});
});

test("preparing stubs fails on an import that no system library has for arm64", () => {
	expect(() => stubsFor(["_harbor_open", "_harbor_legacy"])).toThrow(
		/no macOS system library exports .*: _harbor_legacy$/,
	);
});
