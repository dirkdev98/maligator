import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import { readCloneReply } from "../bench/poc/publication/clone-service.ts";

function decodeReply(bytes: Buffer): number {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-clone-reply-"));
	const file = path.join(directory, "reply");
	writeFileSync(file, bytes);
	const descriptor = openSync(file, "r");
	try {
		return readCloneReply(descriptor, Buffer.alloc(4));
	} finally {
		closeSync(descriptor);
		rmSync(directory, { recursive: true, force: true });
	}
}

test.each([0, 2])(
	"rejects EOF after only %d errno bytes from the clone helper",
	(length) => {
		expect(() => decodeReply(Buffer.alloc(length))).toThrow(/closed its reply/);
	},
);

test.each([0, 28])("decodes a complete errno reply (%d)", (errno) => {
	const bytes = Buffer.alloc(4);
	bytes.writeInt32LE(errno);
	expect(decodeReply(bytes)).toBe(errno);
});
