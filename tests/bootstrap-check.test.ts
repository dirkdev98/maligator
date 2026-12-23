import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { comparePackTiming } from "../scripts/bootstrap-check.ts";
import {
	archiveMemberSegments,
	verifyMachObjects,
	withoutEmbeddedBitcode,
} from "../src/runtime-pack/mach-objects.ts";

test.each([
	["within-limit", 44_599, [], false],
	["within-limit", 46_828.95, [], false],
	["regression", 46_829, [], true],
	["indicative", 46_829, ["host load was not matched"], true],
] as const)(
	"reports %s for a cold pack sample of %f ms with mismatch %j",
	(status, wallMs, mismatch, overLimit) => {
		expect(comparePackTiming(wallMs, 44_599, mismatch)).toMatchObject({
			status,
			overLimit,
		});
	},
);

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(path.join(os.tmpdir(), "maligator-pack-test-"));
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

function arm64Object(): Buffer {
	// A header-only MH_OBJECT has no sections or symbols.
	return Buffer.from(
		"cffaedfe0c000001000000000100000000000000000000000000000000000000",
		"hex",
	);
}

/** A header-only object plus one segment command holding a section of `segment`. */
function objectWithSection(segment: string): Buffer {
	const header = arm64Object();
	const command = Buffer.alloc(152);
	header.writeUInt32LE(1, 16);
	header.writeUInt32LE(command.length, 20);
	command.writeUInt32LE(0x19, 0);
	command.writeUInt32LE(command.length, 4);
	command.writeUInt32LE(1, 64);
	command.write("__section", 72);
	command.write(segment, 88);
	return Buffer.concat([header, command]);
}

function archive(...members: Array<readonly [string, Buffer]>): Buffer {
	return Buffer.concat([
		Buffer.from("!<arch>\n"),
		...members.flatMap(([name, data]) => [
			Buffer.from(
				`${name.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"644".padEnd(8)}${String(data.length).padEnd(10)}\`\n`,
			),
			data,
			...(data.length % 2 === 0 ? [] : [Buffer.from("\n")]),
		]),
	]);
}

test("counts the arm64 objects in a static archive", () => {
	const file = path.join(directory, "seed.a");
	writeFileSync(
		file,
		archive(
			["__.SYMDEF", Buffer.alloc(8)],
			["first.o", arm64Object()],
			["second.o", arm64Object()],
		),
	);
	expect(verifyMachObjects(file)).toBe(2);
});

test("rejects bitcode even when an archive begins with a native object", () => {
	const file = path.join(directory, "seed.a");
	writeFileSync(
		file,
		archive(["first.o", arm64Object()], ["bitcode.o", Buffer.from("4243c0de", "hex")]),
	);
	expect(() => verifyMachObjects(file)).toThrow(/bitcode/);
});

test("rejects an object compiled for x86-64", () => {
	const file = path.join(directory, "wrong-target.o");
	const x64Object = arm64Object();
	x64Object.writeUInt32LE(0x01000007, 4);
	writeFileSync(file, x64Object);
	expect(() => verifyMachObjects(file)).toThrow(/expected an arm64 Mach-O object/);
});

test("rejects the LLVM segment of an otherwise native Mach-O object", () => {
	const file = path.join(directory, "embedded.o");
	writeFileSync(file, objectWithSection("__LLVM"));
	expect(() => verifyMachObjects(file)).toThrow("embedded LLVM bitcode is unsupported");
});

test("lists archive members in order with the segments their sections belong to", () => {
	const file = path.join(directory, "seed.a");
	writeFileSync(
		file,
		archive(
			["__.SYMDEF", Buffer.alloc(8)],
			["plain.o", arm64Object()],
			["debug.o", objectWithSection("__DWARF")],
			["bitcode.o", objectWithSection("__LLVM")],
		),
	);
	expect(
		archiveMemberSegments(file).map(({ name, segments }) => [name, [...segments]]),
	).toEqual([
		["plain.o", []],
		["debug.o", ["__DWARF"]],
		["bitcode.o", ["__LLVM"]],
	]);
});

const appleSilicon = process.platform === "darwin" && process.arch === "arm64";

/** Compiles a C object with Apple clang's embedded bitcode and debug info. */
function objectWithEmbeddedBitcode(): string {
	const source = path.join(directory, "label.c");
	const object = path.join(directory, "label.o");
	writeFileSync(
		source,
		'static const char *names[] = {"amber", "basalt"};\nconst char *label(int index) { return names[index & 1]; }\n',
	);
	execFileSync("/usr/bin/clang", [
		"-fembed-bitcode",
		"-g",
		"-O1",
		"-c",
		source,
		"-o",
		object,
	]);
	return object;
}

/** Each symbol with the segment and section it is defined in, as `nm` reports it. */
function symbolSections(object: string): Array<string> {
	return execFileSync("/usr/bin/nm", ["-m", "--no-llvm-bc", object], { encoding: "utf8" })
		.trim()
		.split("\n");
}

test.skipIf(!appleSilicon)(
	"removing embedded bitcode keeps every other symbol in its section",
	() => {
		const object = objectWithEmbeddedBitcode();
		const expected = symbolSections(object).filter((line) => !line.includes("(__LLVM,"));
		writeFileSync(object, withoutEmbeddedBitcode(readFileSync(object), object) ?? "");

		expect(symbolSections(object)).toEqual(expected);
		expect(verifyMachObjects(object)).toBe(1);
	},
);

test.skipIf(!appleSilicon)(
	"an object without its embedded bitcode links and runs",
	() => {
		const object = objectWithEmbeddedBitcode();
		const main = path.join(directory, "main.c");
		const executable = path.join(directory, "labels");
		writeFileSync(object, withoutEmbeddedBitcode(readFileSync(object), object) ?? "");
		writeFileSync(
			main,
			"#include <stdio.h>\nconst char *label(int);\nint main(void) { puts(label(1)); return 0; }\n",
		);

		execFileSync("/usr/bin/clang", [main, object, "-o", executable]);
		expect(execFileSync(executable, { encoding: "utf8" })).toBe("basalt\n");
	},
);
