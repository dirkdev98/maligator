import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type * as OriginalFs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test, vi } from "vitest";
import { hashSlotsOffset } from "../bench/poc/publication/codesign.ts";
import { publish } from "../bench/poc/publication/publish.ts";
import type { PublishRequest } from "../bench/poc/publication/publish.ts";

const shortWrite = vi.hoisted(() => ({ position: -1, count: 0 }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof OriginalFs>();
	return {
		...fs,
		writeSync(
			descriptor: number,
			bytes: Uint8Array,
			offset: number,
			length: number,
			position: number,
		) {
			return fs.writeSync(
				descriptor,
				bytes,
				offset,
				position === shortWrite.position ? shortWrite.count : length,
				position,
			);
		},
	};
});

function fixture(directory: string): PublishRequest {
	const destination = path.join(directory, "app");
	const previous = Buffer.alloc(8192, 1);
	writeFileSync(destination, previous);
	const image = Buffer.from(previous);
	image.fill(2, 8, 12);
	return {
		path: "copy-reuse",
		destination,
		previous: destination,
		next: {
			image,
			directory: {
				identifier: "fixture",
				flags: 0,
				pageSizeLog2: 12,
				codeLimit: 4096,
				execSegBase: 0n,
				execSegLimit: 4096n,
				execSegFlags: 0n,
				signatureOffset: 4096,
				signatureSize: 4096,
			},
		} as PublishRequest["next"],
		dirty: [{ offset: 8, length: 4 }],
		toolchain: { ld: "unused", sdkPath: "unused", sdkVersion: "unused" },
		durable: false,
		reclaim: "inline",
	};
}

test.each([
	[0, 7],
	[8, 2],
	[8, 0],
	["signature", 0],
] as const)(
	"an incomplete publication write at %s preserves the previous file (%d bytes written)",
	(position, count) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-publication-write-"));
		try {
			const request = fixture(directory);
			shortWrite.position =
				position === "signature" ? hashSlotsOffset(request.next.directory) : position;
			shortWrite.count = count;
			expect(() => publish(request)).toThrow(/short publication write/);
			expect(readFileSync(request.destination)).toEqual(Buffer.alloc(8192, 1));
			expect(readdirSync(directory)).toEqual(["app"]);
		} finally {
			shortWrite.position = -1;
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("copy publication counts copied bytes separately from patch and signature writes", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-publication-write-"));
	try {
		const request = fixture(directory);
		expect(publish(request)).toMatchObject({
			bytesCopied: 8192,
			bytesWritten: 36,
			signatureBytesWritten: 32,
			writes: 2,
		});
		expect(readFileSync(request.destination)).toEqual(request.next.image);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
