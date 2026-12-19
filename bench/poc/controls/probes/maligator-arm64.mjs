/**
 * node maligator-arm64.mjs [--keep]   (Node 20+)
 * Writes arm64 Mach-O objects with no C compiler or assembler. On an arm64 Mac (macOS 15+),
 * Apple's ld and a macOS SDK from Command Line Tools or Xcode link the objects.
 * Other hosts check the object structures only. --keep preserves a new temp dir.
 * Fixed unsigned arithmetic, no JS parser, runtime, GC, debug or unwind tables.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const align8 = (n) => Math.ceil(n / 8) * 8;

// Each object contains one external definition. String operands are BL targets.
function object(name, code) {
	const calls = code.flatMap((x, i) =>
		typeof x === "string" ? [{ target: x, pc: 4 * i }] : [],
	);
	const names = [name, ...new Set(calls.map((c) => c.target))];
	const strings = "\0" + names.join("\0") + "\0";
	const commands = 152 + 24 + 24 + 80;
	const text = 32 + commands,
		size = 4 * code.length;
	const rel = align8(text + size),
		sym = rel + 8 * calls.length;
	const str = sym + 16 * names.length;
	const b = Buffer.alloc(str + align8(strings.length));
	const words = (pos, ...values) =>
		values.forEach((v, i) => b.writeUInt32LE(v, pos + 4 * i));

	// MH_OBJECT, CPU_TYPE_ARM64, MH_SUBSECTIONS_VIA_SYMBOLS
	words(0, 0xfeedfacf, 0x0100000c, 0, 1, 4, commands, 0x2000, 0);
	words(32, 0x19, 152); // LC_SEGMENT_64, one section
	words(56, 0, 0, size, 0, text, 0, size, 0, 7, 7, 1, 0);
	b.write("__text", 104);
	b.write("__TEXT", 120);
	words(136, 0, 0, size, 0, text, 2, calls.length ? rel : 0, calls.length, 0x80000400);
	words(184, 0x32, 24, 1, 15 << 16, 0, 0); // LC_BUILD_VERSION, macOS 15
	words(208, 2, 24, sym, names.length, str, b.length - str); // LC_SYMTAB
	words(232, 0xb, 80, 0, 0, 0, 1, 1, names.length - 1); // LC_DYSYMTAB

	words(text, ...code.map((x) => (typeof x === "string" ? 0x94000000 : x)));
	// Descending addresses. ARM64_RELOC_BRANCH26, external, length 4, PC-relative.
	calls
		.reverse()
		.forEach(({ pc, target }, i) =>
			words(rel + 8 * i, pc, 0x2d000000 + names.indexOf(target)),
		);
	names.forEach((s, i) => {
		const at = sym + 16 * i;
		words(at, strings.indexOf("\0" + s + "\0") + 1);
		b[at + 4] = i === 0 ? 0x0f : 1; // N_SECT | N_EXT or N_UNDF | N_EXT
		b[at + 5] = i === 0 ? 1 : 0;
	});
	b.write(strings, str);
	return b;
}

// Return (left(7) << 4) + right(7) through main's exit status.
// Keep the first result on the stack across the second call.
const main = object("_main", [
	0xa9be7bfd,
	0x910003fd, // stp x29,x30,[sp,#-32]! / mov x29,sp
	0x528000e0,
	"_left", // mov w0,#7 / bl _left
	0xb90013e0, // str w0,[sp,#16]
	0x528000e0,
	"_right", // mov w0,#7 / bl _right
	0xb94013e1,
	0x0b011000, // ldr w1,[sp,#16] / add w0,w0,w1,lsl #4
	0xa8c27bfd,
	0xd65f03c0, // ldp x29,x30,[sp],#32 / ret
]);
const right = object("_right", [0x0b000000, 0xd65f03c0]); // add w0,w0,w0 / ret
const left = (k) => object("_left", [0x11000000 + k * 1024, 0xd65f03c0]); // add w0,w0,#k / ret

// Read back the symbols, code boundaries and branch records from disk.
function verify(b, name, expected) {
	const u = (off) => b.readUInt32LE(off);
	assert.deepEqual([u(0), u(4), u(12)], [0xfeedfacf, 0x0100000c, 1]);
	const commands = new Map();
	let p = 32;
	for (let i = 0; i < u(16); i++) {
		commands.set(u(p), p);
		p += u(p + 4);
	}
	assert.equal(p, 32 + u(20));
	const sec = commands.get(0x19) + 72,
		table = commands.get(2);
	const text = u(sec + 48),
		size = u(sec + 40),
		rel = u(sec + 56),
		count = u(sec + 60);
	const sym = u(table + 8),
		n = u(table + 12),
		str = u(table + 16);
	assert.equal(text, p);
	assert.equal(u(text + size - 4), 0xd65f03c0);
	assert.equal(sym, align8(text + size) + 8 * count);
	assert.equal(sym + 16 * n, str);
	assert.equal(str + u(table + 20), b.length);
	const symbols = Array.from({ length: n }, (_, i) => {
		const at = sym + 16 * i,
			start = str + u(at);
		assert.equal(b.readUInt16LE(at + 4), i === 0 ? 0x010f : 1);
		return b.toString("ascii", start, b.indexOf(0, start));
	});
	assert.deepEqual(symbols, [name, ...expected.map(([, target]) => target).reverse()]);
	const records = Array.from({ length: count }, (_, i) => {
		const pc = u(rel + i * 8),
			info = u(rel + i * 8 + 4);
		assert(pc < size && pc % 4 === 0);
		assert.equal(u(text + pc), 0x94000000);
		assert.equal(info >>> 24, 0x2d);
		return [pc, symbols[info & 0xffffff]];
	});
	assert.deepEqual(records, expected);
}

const host = process.platform === "darwin" && process.arch === "arm64";
const sdk = (...args) =>
	execFileSync("/usr/bin/xcrun", ["--sdk", "macosx", ...args], {
		encoding: "utf8",
	}).trim();
const ld = host ? sdk("--find", "ld") : null;
const dir = mkdtempSync(join(tmpdir(), "maligator-arm64-"));
const keep = process.argv.includes("--keep");
try {
	const save = (name, data) => writeFileSync(join(dir, name), data, { flag: "wx" });
	const load = (name) => readFileSync(join(dir, name));
	save("main.o", main);
	save("right.o", right);
	for (const k of [1, 3]) {
		const changed = "left-" + k + ".o";
		save(changed, left(k));
		assert.deepEqual(load("main.o"), main);
		assert.deepEqual(load("right.o"), right);
		verify(load("main.o"), "_main", [
			[24, "_right"],
			[12, "_left"],
		]);
		verify(load("right.o"), "_right", []);
		verify(load(changed), "_left", []);
		assert.equal(load(changed).readUInt32LE(312), k === 1 ? 0x11000400 : 0x11000c00);
		if (host) {
			const out = join(dir, "app-" + k);
			execFileSync(
				ld,
				[
					"-arch",
					"arm64",
					"-platform_version",
					"macos",
					"15.0",
					sdk("--show-sdk-version"),
					"-syslibroot",
					sdk("--show-sdk-path"),
					"-e",
					"_main",
					"-o",
					out,
					"main.o",
					changed,
					"right.o",
					"-lSystem",
				],
				{ cwd: dir, stdio: "inherit" },
			);
			const run = spawnSync(out);
			if (run.error) throw run.error;
			assert.equal(run.status, ((7 + k) << 4) + 14);
			console.log("PASS", run.status >> 4, run.status & 15, "(exit " + run.status + ")");
		}
	}
	console.log("PASS  Four Mach-O objects, two external BRANCH26 records in main.o");
	if (!host)
		console.log("SKIP  Linking and execution require native arm64 Node on macOS");
} finally {
	if (keep) console.log(dir);
	else rmSync(dir, { recursive: true, force: true });
}
