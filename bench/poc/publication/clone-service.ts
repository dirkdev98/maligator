import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, readSync, writeFileSync, writeSync } from "node:fs";
import * as path from "node:path";
import * as a from "./arm64.ts";
import { type Toolchain } from "./build.ts";
import { RELOC, SECTION_FLAGS, writeObject } from "./macho-object.ts";

/**
 * clonefile(2) for a Node publisher. Node's `COPYFILE_FICLONE` reaches copyfile(3),
 * which copies every byte on this host, and `COPYFILE_FICLONE_FORCE` is ENOSYS on
 * macOS. Spawning `cp -c` per clone costs a process launch. A resident native
 * helper costs one pipe round trip on top of the syscall, which is what an
 * in-process native publisher would pay for the syscall alone.
 *
 * Protocol over two FIFOs: the request is `source\0destination\0` in a single
 * write (shorter than PIPE_BUF, so it arrives in one read); the reply is the
 * 4-byte errno, zero on success.
 */

const PIPE_BUF = 512;

export function readCloneReply(descriptor: number, reply: Buffer): number {
	for (let offset = 0; offset < reply.length;) {
		const count = readSync(descriptor, reply, offset, reply.length - offset, null);
		if (count === 0)
			throw new Error("clone helper closed its reply before sending errno");
		offset += count;
	}
	return reply.readInt32LE(0);
}

/** `clone-helper <requests> <replies>` as an arm64 object. */
function helperObject(): Buffer {
	const words: Array<number> = [];
	const relocations: Array<{
		offset: number;
		symbol: string;
		type: number;
		pcrel: boolean;
		length: 2;
	}> = [];
	const labels = new Map<string, number>();
	const pending: Array<{
		at: number;
		label: string;
		encode: (from: number, to: number) => number;
	}> = [];
	const pc = () => words.length * 4;
	const put = (...values: Array<number>) => words.push(...values);
	const call = (symbol: string) => {
		relocations.push({
			offset: pc(),
			symbol,
			type: RELOC.branch26,
			pcrel: true,
			length: 2,
		});
		put(a.BL_BASE);
	};
	const branch = (label: string, encode: (from: number, to: number) => number) => {
		pending.push({ at: pc(), label, encode });
		put(0);
	};
	put(
		a.stpPre(29, 30, a.SP, -48),
		a.movFromSp(29),
		a.stp(19, 20, a.SP, 16),
		a.stp(21, 22, a.SP, 32),
	);
	put(a.subImm(a.SP, a.SP, 2048, true), a.subImm(a.SP, a.SP, 2048, true));
	put(a.movReg(19, 1, true));
	put(a.ldrImm(0, 19, 8), a.movz(1, 0));
	call("_open");
	put(a.movReg(20, 0));
	put(a.ldrImm(0, 19, 16), a.movz(1, 1));
	call("_open");
	put(a.movReg(21, 0));
	labels.set("loop", pc());
	put(a.movReg(0, 20), a.movFromSp(1), a.movz(2, 4096, 0, true));
	call("_read");
	put(a.cmpImm(0, 0, true));
	branch("exit", (f, t) => a.bCond(a.COND.le, f, t));
	put(a.movFromSp(9));
	labels.set("nul", pc());
	put(a.ldrbImm(10, 9, 0), a.addImm(9, 9, 1, true));
	branch("nul", (f, t) => a.cbnz(10, f, t));
	put(a.movFromSp(0), a.movReg(1, 9, true), a.movz(2, 0));
	call("_clonefile");
	branch("reply", (f, t) => a.cbz(0, f, t));
	call("___error");
	put(a.ldrImm(0, 0, 0, false));
	labels.set("reply", pc());
	put(
		a.strImm(0, a.SP, 0, false),
		a.movReg(0, 21),
		a.movFromSp(1),
		a.movz(2, 4, 0, true),
	);
	call("_write");
	branch("loop", a.b);
	labels.set("exit", pc());
	put(a.addImm(a.SP, a.SP, 2048, true), a.addImm(a.SP, a.SP, 2048, true));
	put(a.ldp(19, 20, a.SP, 16), a.ldp(21, 22, a.SP, 32), a.ldpPost(29, 30, a.SP, 48));
	put(a.movz(0, 0), a.RET);
	for (const { at, label, encode } of pending)
		words[at / 4] = encode(at, labels.get(label)!);
	const text = Buffer.alloc(words.length * 4);
	for (const [index, word] of words.entries()) text.writeUInt32LE(word >>> 0, index * 4);
	return writeObject({
		sections: [
			{
				segment: "__TEXT",
				name: "__text",
				alignLog2: 2,
				flags: SECTION_FLAGS.pureInstructions,
				data: text,
				relocations,
			},
		],
		symbols: [
			{ name: "_main", section: 0, offset: 0, external: true },
			...["_open", "_read", "_write", "_clonefile", "___error"].map((name) => ({
				name,
				external: true,
			})),
		],
		subsectionsViaSymbols: true,
		minimumOs: [15, 0],
	});
}

export class CloneService {
	readonly #requests: number;
	readonly #replies: number;
	readonly #reply = Buffer.alloc(4);

	private constructor(requests: number, replies: number) {
		this.#requests = requests;
		this.#replies = replies;
	}

	static start(directory: string, toolchain: Toolchain): CloneService {
		const object = path.join(directory, "clone-helper.o");
		const helper = path.join(directory, "clone-helper");
		const requests = path.join(directory, "clone-requests");
		const replies = path.join(directory, "clone-replies");
		writeFileSync(object, helperObject());
		execFileSync(toolchain.ld, [
			"-arch",
			"arm64",
			"-platform_version",
			"macos",
			"15.0",
			toolchain.sdkVersion,
			"-syslibroot",
			toolchain.sdkPath,
			"-o",
			helper,
			object,
			"-lSystem",
		]);
		execFileSync("/usr/bin/mkfifo", [requests, replies]);
		// The helper opens requests, then replies; opening in the same order here
		// cannot deadlock.
		spawn(helper, [requests, replies], { stdio: "ignore", detached: false }).unref();
		return new CloneService(openSync(requests, "w"), openSync(replies, "r"));
	}

	clone(source: string, destination: string): void {
		const request = Buffer.from(`${source}\0${destination}\0`);
		if (request.length >= PIPE_BUF) throw new Error("clone request exceeds PIPE_BUF");
		writeSync(this.#requests, request);
		let errno: number;
		try {
			errno = readCloneReply(this.#replies, this.#reply);
		} catch (error) {
			throw new Error(`clonefile ${source} -> ${destination}: ${String(error)}`, {
				cause: error,
			});
		}
		if (errno !== 0)
			throw new Error(`clonefile ${source} -> ${destination}: errno ${errno}`);
	}

	stop(): void {
		closeSync(this.#requests);
		closeSync(this.#replies);
	}
}
