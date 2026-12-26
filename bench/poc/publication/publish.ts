import { execFileSync } from "node:child_process";
import {
	closeSync,
	constants,
	copyFileSync,
	fstatSync,
	fsyncSync,
	linkSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import * as path from "node:path";
import { type Generation, link, type RuntimePack, type Toolchain } from "./build.ts";
import type { CloneService } from "./clone-service.ts";
import {
	type CodeDirectory,
	pageCount,
	pagesOf,
	rehashPages,
	writeSignature,
} from "./codesign.ts";
import type { Range } from "./layout.ts";

/**
 * Ways to turn the next generation into the executable at `destination`. Every
 * path writes a sibling temporary and renames it into place, so a running
 * previous generation keeps its inode and the destination is always complete.
 *
 * - `link-relocatable`: ld resolves every call from prepared objects and signs.
 * - `link-prepared`: ld copies pre-resolved text and relocates helper calls only.
 * - `write-full`: sequential write of the in-memory image, every page hashed.
 * - `write-reuse`: the same write, rehashing only dirty pages and reusing the
 *   retained hashes of verified unchanged pages.
 * - `write-codesign`: sequential write, then a `codesign -s - -f` launch.
 * - `clone-reuse`: APFS clone (clonefile) of the previous image, pwrite of dirty
 *   ranges and of their page hash slots.
 * - `clone-codesign`: the same clone and dirty writes, then a `codesign` launch.
 * - `copy-reuse`: the clone path with a forced byte copy instead of a clone, as on
 *   a filesystem without clones.
 */
export const PATHS = [
	"link-relocatable",
	"link-prepared",
	"write-full",
	"write-reuse",
	"write-codesign",
	"clone-reuse",
	"clone-codesign",
	"copy-reuse",
] as const;
export type PathName = (typeof PATHS)[number];

export interface PublishRequest {
	readonly path: PathName;
	readonly destination: string;
	/** The previous generation's file, the clone or copy source. */
	readonly previous: string;
	/** The new generation; everything before the signature is final in memory. */
	readonly next: Generation;
	/** File ranges that differ from `previous`, signature excluded. */
	readonly dirty: ReadonlyArray<Range>;
	/** Prepared objects for the link paths, written before the clock starts. */
	readonly linkInputs?: ReadonlyArray<string>;
	readonly toolchain: Toolchain;
	readonly runtime?: RuntimePack;
	readonly clone?: CloneService;
	/** Flush file and directory with fsync before reporting success. */
	readonly durable: boolean;
	/**
	 * Renaming over the previous generation frees its blocks inside rename(2).
	 * `deferred` first links the previous generation to `retired`, so the caller
	 * frees it after activation.
	 */
	readonly reclaim: "inline" | "deferred";
	readonly retired?: string;
}

export interface PublishResult {
	readonly path: PathName;
	readonly totalMs: number;
	readonly steps: Record<string, number>;
	readonly cpuMicros: number;
	readonly bytesWritten: number;
	readonly bytesCopied: number;
	readonly bytesHashed: number;
	readonly signatureBytesWritten: number;
	readonly writes: number;
	/** True when the in-process signature is byte-identical to the in-memory image. */
	readonly inProcessImage: boolean;
}

const COPY_CHUNK = 8 * 1024 * 1024;

function writeSpan(
	descriptor: number,
	bytes: Uint8Array,
	bufferOffset: number,
	length: number,
	fileOffset: number,
): number {
	const count = writeSync(descriptor, bytes, bufferOffset, length, fileOffset);
	if (count !== length) {
		throw new Error(
			`short publication write at ${fileOffset}: ${count} of ${length} bytes`,
		);
	}
	return count;
}

function copyBytes(source: string, destination: string, mode?: number): number {
	const from = openSync(source, "r");
	try {
		const to = openSync(destination, "wx", mode);
		try {
			const chunk = Buffer.allocUnsafe(COPY_CHUNK);
			let offset = 0;
			for (;;) {
				const read = readSync(from, chunk, 0, COPY_CHUNK, offset);
				if (read === 0) return offset;
				offset += writeSpan(to, chunk, 0, read, offset);
			}
		} finally {
			closeSync(to);
		}
	} finally {
		closeSync(from);
	}
}

/**
 * Dirty ranges a few bytes apart share pages anyway; writing the unchanged bytes
 * between them (identical in memory and in the source) saves syscalls.
 */
function coalesce(ranges: ReadonlyArray<Range>, gap: number): Array<Range> {
	const out: Array<Range> = [];
	for (const range of ranges) {
		const last = out.at(-1);
		if (last !== undefined && range.offset - (last.offset + last.length) <= gap) {
			last.length = range.offset + range.length - last.offset;
		} else {
			out.push({ offset: range.offset, length: range.length });
		}
	}
	return out;
}

function incrementalSign(
	image: Buffer,
	directory: CodeDirectory,
	dirty: ReadonlyArray<Range>,
) {
	const pages = pagesOf(dirty, directory);
	const slots = rehashPages(image, directory, pages);
	return { pages: pages.length, slots };
}

export function publish(request: PublishRequest): PublishResult {
	const { next, destination } = request;
	const image = next.image;
	const directory = next.directory;
	const pageBytes = 2 ** directory.pageSizeLog2;
	const temporary = path.join(
		path.dirname(destination),
		`.${path.basename(destination)}.${process.pid}.${request.path}.tmp`,
	);
	const steps: Record<string, number> = {};
	let bytesWritten = 0;
	let bytesCopied = 0;
	let bytesHashed = 0;
	let signatureBytesWritten = 0;
	let writes = 0;
	let inProcessImage = true;
	let mark = performance.now();
	const step = (name: string) => {
		const now = performance.now();
		steps[name] = (steps[name] ?? 0) + (now - mark);
		mark = now;
	};
	const cpu = process.cpuUsage();
	const started = mark;

	const writeAll = (fd: number) => {
		for (let offset = 0; offset < image.length;) {
			const count = writeSync(fd, image, offset, image.length - offset, offset);
			if (count === 0) throw new Error(`empty publication write at ${offset}`);
			offset += count;
			writes++;
		}
		bytesWritten += image.length;
	};
	const writeRanges = (fd: number, ranges: ReadonlyArray<Range>) => {
		for (const range of ranges) {
			writeSpan(fd, image, range.offset, range.length, range.offset);
			bytesWritten += range.length;
			writes++;
		}
	};
	const codesign = () => {
		execFileSync("/usr/bin/codesign", ["-s", "-", "-f", temporary], { stdio: "ignore" });
		inProcessImage = false;
		bytesHashed += directory.codeLimit;
		step("codesign");
	};
	const finish = (fd: number) => {
		if (request.durable) {
			fsyncSync(fd);
			step("fsync");
		}
		close(fd);
		step("close");
	};

	const openFiles = new Set<number>();
	const open = (file: string, flags: string, mode?: number) => {
		const descriptor = openSync(file, flags, mode);
		openFiles.add(descriptor);
		return descriptor;
	};
	const close = (descriptor: number) => {
		openFiles.delete(descriptor);
		closeSync(descriptor);
	};
	let activated = false;
	try {
		switch (request.path) {
			case "link-relocatable":
			case "link-prepared": {
				if (request.linkInputs === undefined)
					throw new Error(`${request.path} needs link inputs`);
				link(request.toolchain, request.linkInputs, temporary, request.runtime);
				inProcessImage = false;
				step("link");
				const fd = open(temporary, "r");
				bytesWritten += fstatSync(fd).size;
				bytesHashed += fstatSync(fd).size;
				finish(fd);
				break;
			}
			case "write-full":
			case "write-reuse":
			case "write-codesign": {
				if (request.path === "write-full") {
					writeSignature(image, directory);
					bytesHashed += directory.codeLimit;
					signatureBytesWritten += 32 * pageCount(directory);
					step("sign");
				} else if (request.path === "write-reuse") {
					const signed = incrementalSign(image, directory, request.dirty);
					bytesHashed += signed.pages * pageBytes;
					signatureBytesWritten += 32 * signed.pages;
					step("sign");
				}
				const fd = open(temporary, "wx", 0o755);
				writeAll(fd);
				step("write");
				if (request.path === "write-codesign") {
					close(fd);
					codesign();
					const reopened = open(temporary, "r");
					finish(reopened);
				} else {
					finish(fd);
				}
				break;
			}
			case "clone-reuse":
			case "clone-codesign":
			case "copy-reuse": {
				if (request.path === "copy-reuse") {
					bytesCopied = copyBytes(request.previous, temporary, 0o755);
					step("copy");
				} else {
					if (request.clone === undefined)
						throw new Error(`${request.path} needs the clone service`);
					request.clone.clone(request.previous, temporary);
					step("clone");
				}
				const fd = open(temporary, "r+");
				writeRanges(fd, coalesce(request.dirty, pageBytes));
				step("write");
				if (request.path === "clone-codesign") {
					close(fd);
					codesign();
					finish(open(temporary, "r"));
				} else {
					const signed = incrementalSign(image, directory, request.dirty);
					bytesHashed += signed.pages * pageBytes;
					step("sign");
					for (const slot of signed.slots) {
						writeSpan(fd, image, slot.offset, slot.length, slot.offset);
						signatureBytesWritten += slot.length;
						bytesWritten += slot.length;
						writes++;
					}
					step("write");
					finish(fd);
				}
				break;
			}
		}
		if (request.reclaim === "deferred") {
			if (request.retired === undefined)
				throw new Error("deferred reclaim needs a retired path");
			try {
				linkSync(destination, request.retired);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			step("retire");
		}
		renameSync(temporary, destination);
		activated = true;
		step("rename");
		if (request.durable) {
			const directoryFd = open(path.dirname(destination), "r");
			fsyncSync(directoryFd);
			close(directoryFd);
			step("fsync");
		}
		const usage = process.cpuUsage(cpu);
		return {
			path: request.path,
			totalMs: performance.now() - started,
			steps,
			cpuMicros: usage.user + usage.system,
			bytesWritten,
			bytesCopied,
			bytesHashed,
			signatureBytesWritten,
			writes,
			inProcessImage,
		};
	} finally {
		for (const descriptor of openFiles) close(descriptor);
		if (!activated) rmSync(temporary, { force: true });
	}
}

/**
 * Times clonefile(2), Node's `COPYFILE_FICLONE` and a forced byte copy of the same
 * file. A clone costs a metadata update regardless of size; on this host copyfile's
 * clone flag costs as much as the copy, which is why the clone paths use clonefile.
 */
export function cloneProbe(
	source: string,
	directory: string,
	service: CloneService,
): { clonefileMs: number; copyfileFicloneMs: number; copyMs: number } {
	const clone = path.join(directory, `.clone-probe.${process.pid}`);
	const ficlone = path.join(directory, `.ficlone-probe.${process.pid}`);
	const copy = path.join(directory, `.copy-probe.${process.pid}`);
	try {
		let started = performance.now();
		service.clone(source, clone);
		const clonefileMs = performance.now() - started;
		started = performance.now();
		copyFileSync(source, ficlone, constants.COPYFILE_FICLONE);
		const copyfileFicloneMs = performance.now() - started;
		started = performance.now();
		copyBytes(source, copy);
		return { clonefileMs, copyfileFicloneMs, copyMs: performance.now() - started };
	} finally {
		for (const file of [clone, ficlone, copy]) rmSync(file, { force: true });
	}
}
