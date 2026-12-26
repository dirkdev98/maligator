import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import {
	archiveMemberSections,
	verifyMachObjects,
	withoutEmbeddedBitcode,
} from "../src/runtime-pack/mach-objects.ts";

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
function objectWithSection(segment: string, name = "__section"): Buffer {
	const header = arm64Object();
	const command = Buffer.alloc(152);
	header.writeUInt32LE(1, 16);
	header.writeUInt32LE(command.length, 20);
	command.writeUInt32LE(0x19, 0);
	command.writeUInt32LE(command.length, 4);
	command.writeUInt32LE(1, 64);
	command.write(name, 72);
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

test("accepts the call counts by which the linker orders functions", () => {
	const file = path.join(directory, "ordered.o");
	writeFileSync(file, objectWithSection("__LLVM", "__cg_profile"));
	expect(verifyMachObjects(file)).toBe(1);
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
		archiveMemberSections(file).map(({ name, sections }) => [
			name,
			sections.map(({ segment }) => segment),
		]),
	).toEqual([
		["plain.o", []],
		["debug.o", ["__DWARF"]],
		["bitcode.o", ["__LLVM"]],
	]);
});

const appleSilicon = process.platform === "darwin" && process.arch === "arm64";

/** Compiles a C object with Apple clang's embedded bitcode and debug info. */
function objectWithEmbeddedBitcode(directory: string): string {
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

describe.skipIf(!appleSilicon)("stripping Apple clang objects", () => {
	let scratch: string;
	let original: string;
	let stripped: string;

	beforeAll(() => {
		scratch = mkdtempSync(path.join(os.tmpdir(), "maligator-embedded-bitcode-"));
		original = objectWithEmbeddedBitcode(scratch);
		stripped = path.join(scratch, "stripped.o");
		writeFileSync(
			stripped,
			withoutEmbeddedBitcode(readFileSync(original), original) ?? "",
		);
	});
	afterAll(() => {
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	});

	test("removing embedded bitcode keeps every other symbol in its section", () => {
		const expected = symbolSections(original).filter(
			(line) => !line.includes("(__LLVM,"),
		);
		expect(symbolSections(stripped)).toEqual(expected);
		expect(verifyMachObjects(stripped)).toBe(1);
	});

	test("an object without its embedded bitcode links and runs", () => {
		const main = path.join(directory, "main.c");
		const executable = path.join(directory, "labels");
		writeFileSync(
			main,
			"#include <stdio.h>\nconst char *label(int);\nint main(void) { puts(label(1)); return 0; }\n",
		);

		execFileSync("/usr/bin/clang", [main, stripped, "-o", executable]);
		expect(execFileSync(executable, { encoding: "utf8" })).toBe("basalt\n");
	});
});
