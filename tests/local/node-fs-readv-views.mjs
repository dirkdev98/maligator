import {
	closeSync,
	mkdtempSync,
	openSync,
	readv,
	readvSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "mal-fs-readv-views-"));
const file = join(root, "data");
writeFileSync(file, "abcdefgh");
const text = (view) =>
	JSON.stringify(
		Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("latin1"),
	);

// Each read starts with views [first, second] and swaps in two others right after the
// call, before the read completes. Node 26 has no immutable ArrayBuffer, so only the
// Maligator-only case swaps one in.
function views(immutable = false) {
	const first = Buffer.alloc(3, "-");
	const second = Buffer.alloc(5, "-");
	const replacements = [
		Buffer.alloc(3, "-"),
		immutable
			? new Uint8Array(new ArrayBuffer(5).transferToImmutable())
			: Buffer.alloc(5, "-"),
	];
	const buffers = [first, second];
	const swap = () => buffers.splice(0, 2, ...replacements);
	const report = (bytesRead, given) =>
		console.log(
			bytesRead,
			given === buffers,
			[first, second, ...replacements].map(text).join(" "),
		);
	return { buffers, swap, report };
}

async function callbackRead(immutable) {
	const fd = openSync(file, "r");
	const { buffers, swap, report } = views(immutable);
	const done = new Promise((resolve, reject) =>
		readv(fd, buffers, 0, (error, bytesRead, given) => {
			if (error) reject(error);
			else resolve(report(bytesRead, given));
		}),
	);
	swap();
	await done;
	closeSync(fd);
}

const cases = {
	callback: () => callbackRead(false),
	immutable: () => callbackRead(true),
	async fileHandle() {
		const handle = await open(file, "r");
		const { buffers, swap, report } = views();
		const pending = handle.readv(buffers, 0);
		swap();
		const { bytesRead, buffers: given } = await pending;
		report(bytesRead, given);
		await handle.close();
	},
	async sharedSync() {
		const fd = openSync(file, "r");
		const first = new Uint8Array(new SharedArrayBuffer(3));
		const second = new Uint8Array(new SharedArrayBuffer(5));
		console.log(readvSync(fd, [first, second], 0), text(first), text(second));
		closeSync(fd);
	},
};
try {
	await cases[process.env.MAL_TEST_FS_READV_CASE]();
} finally {
	rmSync(root, { recursive: true, force: true });
}
