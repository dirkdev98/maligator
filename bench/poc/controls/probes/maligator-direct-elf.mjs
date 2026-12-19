/**
 * node maligator-direct-elf.mjs    (Node 20+, Linux x86-64, executable temp directory)
 * A self-test for direct emission and reuse. The input is two fixed u32 operations.
 * No JS parser, Maligator runtime, platform libraries, external toolchain or JIT.
 * The private store has one writer. Never run machine code from an untrusted cache.
 */
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Worker,
	isMainThread,
	parentPort,
	threadId,
	workerData,
} from "node:worker_threads";

const self = new URL(import.meta.url);
const digest = (data) => createHash("sha256").update(data).digest("hex");
const hex = (s) => Buffer.from(s.replaceAll(" ", ""), "hex");

// SysV register convention for both leaf functions. Input edi, result eax.
// The +1 form deliberately makes the next function move by one byte on edit.
function emit({ op, k }) {
	if (op === "u32.mul" && k === 2) return hex("8d043f c3"); // lea eax,[rdi+rdi] / ret
	if (op === "u32.add" && k === 1) return hex("89f8 ffc0 c3"); // mov eax,edi / inc eax / ret
	if (op === "u32.add" && k === 3) return hex("89f8 83c003 c3"); // mov eax,edi / add eax,3 / ret
	throw Error("Unsupported operation");
}

// Minimal ELF64 static PIE. One read/execute segment and a non-executable stack.
// All addresses below are relative to the image base. The kernel supplies argv.
function image(left, right) {
	const header = Buffer.alloc(64 + 2 * 56);
	const u16 = (p, x) => header.writeUInt16LE(x, p);
	const u32 = (p, x) => header.writeUInt32LE(x, p);
	const u64 = (p, x) => header.writeBigUInt64LE(BigInt(x), p);
	hex("7f454c46 02 01 01").copy(header);
	u16(16, 3); // ET_DYN
	u16(18, 62); // EM_X86_64
	u32(20, 1);
	u64(24, header.length);
	u64(32, 64);
	u16(52, 64);
	u16(54, 56);
	u16(56, 2);
	u32(64, 1); // PT_LOAD
	u32(68, 5);
	u64(112, 4096);
	u32(120, 0x6474e551); // PT_GNU_STACK
	u32(124, 6);
	u64(168, 16);

	// @name reserves a signed 32-bit displacement from the end of the field.
	// Never write a resolved address back into a cached function.
	const blocks = [
		[
			"start",
			"48833c24 02 0f85",
			"@bad", // argc must be 2
			"488b442410 0fb738 83ef30 83ff09 0f87",
			"@bad", // argv[1] must be one digit
			"4883ec10 89fd e8",
			"@left", // reserve 16 bytes, save n in ebp
			"89c3 89ef e8",
			"@right", // save left result in ebx, restore n
			"488d74240f c6060a e8",
			"@digits", // fill output backwards from newline
			"48ffce c60620 89d8 e8",
			"@digits", // space and left result
			"488d542410 4829f2 b801000000 89c7 0f05", // write(1, rsi, end-rsi)
			"4839d0 0f85",
			"@bad",
			"31ff",
		],
		["exit", "b83c000000 0f05"],
		["bad", "bf02000000 e9", "@exit"],
		["digits", "b90a000000"],
		["loop", "31d2 f7f1 80c230 48ffce 8816 85c0 0f85", "@loop", "c3"],
		["left", left],
		["right", right],
	];
	const offsets = new Map(),
		fixups = [],
		parts = [header];
	let size = header.length;
	for (const [name, ...pieces] of blocks) {
		assert(!offsets.has(name));
		offsets.set(name, size);
		for (const piece of pieces) {
			let bytes = piece;
			if (typeof piece === "string" && piece.startsWith("@")) {
				fixups.push([size, piece.slice(1)]);
				bytes = Buffer.alloc(4);
			} else if (typeof piece === "string") bytes = hex(piece);
			size += bytes.length;
			parts.push(bytes);
		}
	}
	u64(96, size);
	u64(104, size);
	const file = Buffer.concat(parts);
	for (const [at, name] of fixups) {
		assert(offsets.has(name));
		file.writeInt32LE(offsets.get(name) - (at + 4), at);
	}
	const [call] = fixups.find(([, name]) => name === "right");
	return { file, offset: offsets.get("right"), displacement: file.readInt32LE(call) };
}

async function reply(producer) {
	let result;
	producer.once("message", (data) => {
		result = data;
	});
	const [code] = await once(producer, "exit");
	assert.equal(code, 0);
	assert(result);
	return result;
}

// Each invocation runs inside a fresh Node process. Only disk artifacts survive.
async function build({ delta, allowed, pack }) {
	const version = digest(readFileSync(self));
	const key = (ir) => digest(JSON.stringify([version, ir]));
	const bodies = { left: { op: "u32.add", k: delta }, right: { op: "u32.mul", k: 2 } };
	const product = key(bodies) + ".elf";
	if (existsSync(product)) return { product, emitted: [], hit: true };
	assert(pack, "Unexpected repack");
	const jobs = await Promise.all(
		Object.entries(bodies).map(async ([name, ir]) => {
			const path = key(ir) + ".code";
			if (existsSync(path)) return { name, bytes: readFileSync(path) };
			assert(allowed.includes(name), "Unexpected code generation for " + name);
			const { id, bytes } = await reply(new Worker(self, { workerData: ir }));
			writeFileSync(path, bytes, { flag: "wx" });
			return { name, bytes, id };
		}),
	);
	const [left, right] = jobs;
	const { file, offset, displacement } = image(left.bytes, right.bytes);
	writeFileSync(product + ".tmp", file, { mode: 0o700, flag: "wx" });
	renameSync(product + ".tmp", product);
	const emitted = jobs.filter((j) => j.id).map((j) => j.name);
	assert.equal(new Set(jobs.filter((j) => j.id).map((j) => j.id)).size, emitted.length);
	return {
		product,
		emitted,
		hit: false,
		offset,
		displacement,
		right: digest(right.bytes),
	};
}

async function check(cwd, label, delta, allowed, pack = true) {
	const child = fork(self, ["--build"], { cwd });
	const result = reply(child);
	child.send({ delta, allowed, pack });
	const r = await result;
	assert.deepEqual(r.emitted, allowed);
	assert.equal(r.hit, !pack);
	const path = join(cwd, r.product);
	for (let n = 0; n < 10; n++) {
		const p = spawnSync(path, [String(n)], { encoding: "utf8" });
		if (p.error) throw p.error;
		assert.equal(p.status, 0);
		assert.equal(p.stdout, `${n + delta} ${n * 2}\n`);
		if (n === 7) {
			const location = r.hit
				? "whole product hit"
				: `right at ${r.offset}, rel32 +${r.displacement}`;
			console.log(
				`${label} | emitted ${r.emitted.join(" + ") || "none"} | ${location} | ${p.stdout.trim()}`,
			);
		}
	}
	for (const args of [[], [""], ["10"], ["x"], ["1", "2"]]) {
		const p = spawnSync(path, args);
		assert.equal(p.status, 2);
		assert.equal(p.stdout.length, 0);
	}
	return { ...r, path, file: readFileSync(path) };
}

async function test() {
	assert(process.platform === "linux" && process.arch === "x64", "Requires Linux x86-64");
	const root = mkdtempSync(join(tmpdir(), "maligator-direct-"));
	try {
		const fresh = join(root, "fresh");
		mkdirSync(fresh);
		const both = ["left", "right"];
		const cold = await check(root, "cold", 1, both);
		const hit = await check(root, "restart", 1, [], false);
		assert.deepEqual(hit.file, cold.file);
		rmSync(cold.path);
		const repacked = await check(root, "evicted executable", 1, []);
		assert.deepEqual(repacked.file, cold.file);
		const changed = await check(root, "edit", 3, ["left"]);
		assert.equal(changed.right, cold.right);
		assert.equal(changed.offset, cold.offset + 1);
		assert.equal(changed.displacement, cold.displacement + 1);
		const clean = await check(fresh, "independent rebuild", 3, both);
		assert.deepEqual(changed.file, clean.file);
		console.log(
			"PASS  5 builds, 50 correct outputs, 25 invalid inputs rejected, byte-identical rebuilds",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

if (!isMainThread) parentPort.postMessage({ id: threadId, bytes: emit(workerData) });
else if (process.send && process.argv[2] === "--build") {
	const [request] = await once(process, "message");
	process.send(await build(request));
} else await test();
