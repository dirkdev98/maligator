import fs from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = fs.mkdtempSync(join(tmpdir(), "mal-write-overloads-"));
const file = join(directory, "data");
const cases = [
	[],
	[undefined],
	[null],
	[2],
	[undefined, undefined],
	[undefined, null],
	[undefined, "hex"],
	[null, undefined],
	[null, null],
	[null, "hex"],
	[2, undefined],
	[2, null],
	[2, "hex"],
	["hex"],
	["hex", "hex"],
	[-2, "hex"],
	[2.9, "hex"],
	[2n, "hex"],
	[2, "bogus"],
	[2, 7],
	[2, "HEX"],
	[2, ""],
	[2, true],
];
const report = (error) => console.log(error.constructor.name, error.code, error.message);
try {
	for (const kind of ["sync", "callback", "handle"]) {
		for (const [data, operands] of [
			...cases.map((args) => ["4142", args]),
			["123", [null, "HEX"]],
			[3, []],
		]) {
			fs.writeFileSync(file, "......");
			const handle = await open(file, "r+");
			try {
				fs.readSync(handle.fd, Buffer.alloc(1));
				const size =
					kind === "sync"
						? fs.writeSync(handle.fd, data, ...operands)
						: kind === "handle"
							? (await handle.write(data, ...operands)).bytesWritten
							: await new Promise((resolve, reject) =>
									fs.write(handle.fd, data, ...operands, (error, count) =>
										error ? reject(error) : resolve(count),
									),
								);
				console.log(kind, size, fs.readFileSync(file, "utf8"));
			} catch (error) {
				report(error);
			} finally {
				await handle.close();
			}
		}
	}
	for (const operands of [[], [undefined], [null], [2], ["2"], [-2], [2.9], [NaN]]) {
		for (const kind of ["sync", "callback", "handle"]) {
			fs.writeFileSync(file, "......");
			const handle = await open(file, "r+");
			const buffers = [Buffer.from("x")];
			try {
				fs.readSync(handle.fd, Buffer.alloc(1));
				const size =
					kind === "sync"
						? fs.writevSync(handle.fd, buffers, ...operands)
						: kind === "handle"
							? (await handle.writev(buffers, ...operands)).bytesWritten
							: await new Promise((resolve, reject) =>
									fs.writev(handle.fd, buffers, ...operands, (error, count) =>
										error ? reject(error) : resolve(count),
									),
								);
				console.log("writev", kind, size, fs.readFileSync(file, "utf8"));
			} catch (error) {
				report(error);
			} finally {
				await handle.close();
			}
		}
	}
	fs.writeFileSync(file, "abcdef");
	console.log("empty", fs.writevSync(null, []), fs.readSync(null, Buffer.alloc(0)));
	const writeFd = fs.openSync(file, "r+");
	try {
		fs.write(writeFd, "4142", null, "hex", null);
	} catch (error) {
		report(error);
	} finally {
		fs.closeSync(writeFd);
	}
	for (const operands of [
		[],
		[undefined],
		[null],
		[2],
		[undefined, undefined],
		[null, 2, 0],
		[{ offset: 1 }],
		[{ length: null }],
		[0, 2, 0n],
	]) {
		const fd = fs.openSync(file, "r+");
		const buffer = Buffer.alloc(3, 46);
		try {
			console.log("readSync", fs.readSync(fd, buffer, ...operands), buffer.toString());
		} catch (error) {
			report(error);
		} finally {
			fs.closeSync(fd);
		}
	}
} finally {
	fs.rmSync(directory, { recursive: true, force: true });
}
