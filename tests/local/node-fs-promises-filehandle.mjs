import { EventEmitter, once } from "node:events";
import {
	createReadStream,
	createWriteStream,
	mkdtempSync,
	read,
	readFileSync,
	readSync,
	rmSync,
	stat,
	writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import readlinePromises from "node:readline/promises";
import { Readable } from "node:stream";

const root = mkdtempSync(path.join(tmpdir(), "fs-filehandle-"));
const file = path.join(root, "letters");
writeFileSync(file, "abcdefghijklmnopqrstuvwxyz");
const large = path.join(root, "large");
const largeText = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join("\r\n");
writeFileSync(large, largeText);
const tick = () => new Promise((resolve) => setImmediate(resolve));

const print = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`);
const text = (view) =>
	Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("latin1");
const failure = (error) => ({
	name: error.name,
	code: error.code,
	syscall: error.syscall,
	keys: Object.keys(error),
});
const settle = (promise) =>
	promise.then(
		(value) => ({ value }),
		(error) => failure(error),
	);

async function closeWaitsForOperations() {
	const handle = await fsp.open(file);
	const events = [];
	// The read and the stat run concurrently on the threadpool, so either may settle
	// first, in Node too; only their settling before the close is ordered.
	const settled = [];
	handle.on("close", () => events.push("close event"));
	const read = handle.read(Buffer.alloc(4), 0, 4, 0).then(({ bytesRead }) => {
		settled.push(`read ${bytesRead}`);
	});
	const closed = handle
		.close()
		.then(() => events.push(`closed after ${settled.sort().join(", ")}`));
	events.push(`descriptor open during close: ${handle.fd >= 0}`);
	events.push(`close is shared: ${handle.close() === handle.close()}`);
	const stat = handle
		.stat()
		.then((stats) => settled.push(`stat during close ${stats.size}`));
	await Promise.all([read, closed, stat]);
	events.push(`descriptor after close: ${handle.fd}`);
	print("close waits for operations in flight", events);
}

async function closedHandleRejects() {
	const handle = await fsp.open(file, "r+");
	await handle.close();
	const calls = {
		read: () => handle.read(),
		readv: () => handle.readv([Buffer.alloc(1)]),
		write: () => handle.write("x"),
		writev: () => handle.writev([Buffer.from("x")]),
		stat: () => handle.stat(),
		truncate: () => handle.truncate(),
		sync: () => handle.sync(),
		datasync: () => handle.datasync(),
		readFile: () => handle.readFile(),
		writeFile: () => handle.writeFile("x"),
		appendFile: () => handle.appendFile("x"),
		chmod: () => handle.chmod(0o644),
		chown: () => handle.chown(-1, -1),
		utimes: () => handle.utimes(1, 1),
	};
	const results = {};
	for (const [name, call] of Object.entries(calls)) results[name] = await settle(call());
	print("closed handle methods reject as Node's fsCall", results);
	const read = await settle(fsp.readFile(handle));
	const write = await settle(fsp.writeFile(handle, "x"));
	print("closed handle as a promises file is an invalid descriptor", [
		read.name,
		read.code,
		write.name,
		write.code,
	]);
	print("closing a closed handle resolves", await handle.close());
}

async function readOverloads() {
	const handle = await fsp.open(file);
	const reads = [
		await handle.read({ buffer: Buffer.alloc(10), offset: 2, position: 0 }),
		await handle.read({ buffer: Buffer.alloc(10), offset: 2, length: 3, position: 0 }),
		await handle.read(Buffer.alloc(10), { offset: 1, length: 2, position: 5 }),
		await handle.read(Buffer.alloc(10), 3, 2, 0),
	];
	print(
		"read accepts Node's promise overloads",
		reads.map(({ bytesRead, buffer }) => [bytesRead, text(buffer).replaceAll("\0", ".")]),
	);
	const allocated = await handle.read();
	print("read without arguments allocates a 16 KiB Buffer", [
		allocated.bytesRead,
		allocated.buffer.length,
		Buffer.isBuffer(allocated.buffer),
	]);
	const empty = Buffer.alloc(0);
	const early = [
		await handle.read(Buffer.alloc(4), 0, 0),
		await handle.write(empty),
		await handle.writev([]),
	];
	print(
		"empty reads and writes settle without I/O",
		early.map((result) => [Object.getPrototypeOf(result), Object.keys(result)]),
	);
	print("an empty write returns its buffer", early[1].buffer === empty);
	const rejected = [];
	for (const options of [[], () => {}, 5]) {
		await handle
			.read(options)
			.catch((error) => rejected.push(`${error.code}: ${error.message}`));
	}
	print("read rejects options that are not plain objects", rejected);
	await handle.close();
}

// Like Node's, a read writes into the buffer's memory, which a transfer hands on.
async function readsFillTransferredStores() {
	const handle = await fsp.open(file);
	const view = new Uint8Array(26);
	const reading = handle.read(view, 0, 26, 0);
	const moved = new Uint8Array(view.buffer.transfer());
	const { bytesRead, buffer } = await reading;
	const cloned = new Uint8Array(8);
	const cloning = handle.read(cloned, 0, 8, 0);
	const clone = new Uint8Array(
		structuredClone(cloned.buffer, { transfer: [cloned.buffer] }),
	);
	await cloning;
	const dropped = new Uint8Array(1024);
	const dropping = handle.read(dropped, 0, 1024, 0);
	dropped.buffer.transfer();
	const droppedRead = await dropping;
	const callback = new Uint8Array(4);
	const called = new Promise((resolve) =>
		read(handle.fd, callback, 0, 4, 2, (error, count, target) =>
			resolve([error, count, target === callback, target.length]),
		),
	);
	const callbackMoved = new Uint8Array(callback.buffer.transfer());
	print("reads fill a buffer's store after it is transferred", [
		bytesRead,
		buffer === view,
		view.length,
		text(moved),
		text(clone),
		droppedRead.bytesRead,
		await called,
		text(callbackMoved),
	]);
	await handle.close();
}

async function readValidationMatchesNode() {
	const handle = await fsp.open(file);
	const cases = [
		["offset string", (b) => [b, "1", 1, 0]],
		["offset null", (b) => [b, null, 1, 0]],
		["offset NaN", (b) => [b, NaN, 1, 0]],
		["offset past 2^53", (b) => [b, 2 ** 53, 1, 0]],
		["offset past the buffer", (b) => [b, 2 ** 33, 1, 0]],
		["length string", (b) => [b, 0, "2", 0]],
		["length fraction", (b) => [b, 0, 1.5, 0]],
		["length undefined", (b) => [b, 0, undefined, 0]],
		["length null", (b) => [b, 0, null, 0]],
		["length negative", (b) => [b, 0, -1, 0]],
		["length wraps", (b) => [b, 0, 2 ** 32 + 1, 0]],
		["length too long", (b) => [b, 1, 4, 0]],
		["empty buffer", () => [Buffer.alloc(0), 0, 1, 0]],
		["position string", (b) => [b, 0, 1, "1"]],
		["position fraction", (b) => [b, 0, 1, 1.5]],
		["position below -1", (b) => [b, 0, 1, -2]],
		["position bigint", (b) => [b, 0, 1, 3n]],
		["position bigint below -1", (b) => [b, 0, 1, -2n]],
		["position bigint past 2^63", (b) => [b, 0, 1, 2n ** 63n]],
		["options offset at the end", (b) => [b, { offset: 4 }]],
		["options offset string", (b) => [b, { offset: "1" }]],
		["options bigint position", (b) => [b, { position: 2n, length: 2 }]],
		["options array", (b) => [b, []]],
	];
	const outcome = (buffer, count) => `${count} ${text(buffer).replaceAll("\0", ".")}`;
	const rejection = (error) => `${error.name} ${error.code} ${error.message}`;
	const results = [];
	for (const [label, make] of cases) {
		const promised = Buffer.alloc(4);
		const synced = Buffer.alloc(4);
		const called = Buffer.alloc(4);
		const row = [label];
		row.push(
			await handle
				.read(...make(promised))
				.then(({ bytesRead, buffer }) => outcome(buffer, bytesRead), rejection),
		);
		try {
			row.push(outcome(synced, readSync(handle.fd, ...make(synced))));
		} catch (error) {
			row.push(rejection(error));
		}
		row.push(
			await new Promise((resolve, reject) =>
				read(handle.fd, ...make(called), (error, count) =>
					error ? reject(error) : resolve(count),
				),
			).then((count) => outcome(called, count), rejection),
		);
		results.push(row);
	}
	print("read validation matches Node's codes and messages", results);
	await handle.close();
}

async function vectorsAndMetadata() {
	const vectorFile = path.join(root, "vectors");
	const handle = await fsp.open(vectorFile, "w+");
	const buffers = [Buffer.from("one "), Buffer.from("two")];
	const written = await handle.writev(buffers, 0);
	const targets = [Buffer.alloc(3), Buffer.alloc(4)];
	const read = await handle.readv(targets, 0);
	print("writev and readv return their buffers", [
		written.bytesWritten,
		written.buffers === buffers,
		read.bytesRead,
		read.buffers === targets,
		targets.map((target) => text(target)),
	]);
	await handle.truncate(3);
	const stats = await handle.stat({ bigint: true });
	print("stat honours bigint after truncate", [typeof stats.size, String(stats.size)]);
	await handle.chmod(0o600);
	await handle.utimes(1_000, 2_000);
	const plain = await handle.stat();
	print("chmod and utimes apply to the descriptor", [
		(plain.mode & 0o777).toString(8),
		plain.mtimeMs,
	]);
	await handle.write("+", null);
	await handle.writeFile("[file]");
	await handle.appendFile("[append]");
	print(
		"whole-file writes continue at the descriptor offset",
		readFileSync(vectorFile, "latin1"),
	);
	const read2 = await fsp.open(vectorFile);
	await read2.read(Buffer.alloc(2), 0, 2);
	print(
		"readFile continues from the descriptor offset",
		await fsp.readFile(read2, "latin1"),
	);
	await read2.close();
	await handle.close();
}

async function handleShape() {
	const handle = await fsp.open(file);
	const prototype = Object.getPrototypeOf(handle);
	print("FileHandle is an EventEmitter with an own close", [
		handle instanceof EventEmitter,
		Object.getOwnPropertyDescriptor(handle, "close")?.enumerable,
		handle.close.length,
	]);
	print(
		"FileHandle methods keep Node's lengths",
		Object.fromEntries(
			[
				"appendFile",
				"chmod",
				"chown",
				"datasync",
				"sync",
				"read",
				"readv",
				"readFile",
				"stat",
				"truncate",
				"utimes",
				"write",
				"writev",
				"writeFile",
			].map((name) => [name, prototype[name].length]),
		),
	);
	let closes = 0;
	handle.on("close", () => closes++);
	print("asyncDispose resolves with undefined", await handle[Symbol.asyncDispose]());
	await handle.close();
	print("close emits once and asyncDispose closes", [closes, handle.fd]);
}

async function promisesMatchCallbackErrors() {
	const missing = path.join(root, "missing", "entry");
	const calls = {
		readFile: () => fsp.readFile(missing),
		writeFile: () => fsp.writeFile(missing, "x"),
		appendFile: () => fsp.appendFile(missing, "x"),
		stat: () => fsp.stat(missing),
		lstat: () => fsp.lstat(missing),
		readdir: () => fsp.readdir(missing),
		opendir: () => fsp.opendir(missing),
		mkdir: () => fsp.mkdir(missing),
		readlink: () => fsp.readlink(missing),
		realpath: () => fsp.realpath(missing),
		rm: () => fsp.rm(missing),
		rmdir: () => fsp.rmdir(missing),
		chmod: () => fsp.chmod(missing, 0o644),
		utimes: () => fsp.utimes(missing, 1, 1),
		link: () => fsp.link(missing, `${missing}2`),
		symlink: () => fsp.symlink(file, missing),
		open: () => fsp.open(missing),
	};
	const results = {};
	for (const [name, call] of Object.entries(calls)) {
		const error = await call().then(
			() => undefined,
			(caught) => caught,
		);
		results[name] = `${error.code} ${error.message.replaceAll(root, "<root>")}`;
	}
	print("promise operations reject with Node's errors", results);
	print("rm rejects a directory without recursive", (await settle(fsp.rm(root))).code);
}

async function burstsWaitForThePool() {
	const callbackStat = () =>
		new Promise((resolve, reject) =>
			stat(file, (error, stats) => (error ? reject(error) : resolve(stats))),
		);
	const settled = await Promise.allSettled([
		...Array.from({ length: 600 }, () => fsp.stat(file)),
		...Array.from({ length: 600 }, callbackStat),
	]);
	print(
		"a burst beyond the pool's queue settles every operation",
		settled.filter(({ status }) => status === "fulfilled").length,
	);
	const burst = path.join(root, "burst");
	await fsp.mkdir(burst);
	const written = await Promise.allSettled(
		Array.from({ length: 1200 }, (_, i) =>
			fsp.writeFile(path.join(burst, `${i}`), i % 2 ? "text" : Buffer.from("bytes")),
		),
	);
	print(
		"a burst of writes beyond the pool's queue waits instead of failing",
		written.filter(({ status }) => status === "fulfilled").length,
	);
}

async function webStreamChunks() {
	const handle = await fsp.open(large);
	const reader = handle.readableWebStream().getReader();
	const chunks = [];
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	print(
		"readableWebStream yields 16 KiB byte chunks",
		chunks.map((chunk) => [
			chunk.constructor.name,
			chunk.length,
			chunk.buffer.byteLength,
		]),
	);
	print(
		"readableWebStream reads the whole file",
		Buffer.concat(chunks).toString("latin1") === largeText,
	);
	print("readableWebStream keeps the handle open", handle.fd >= 0);
	await handle.close();
}

async function webStreamByob() {
	const handle = await fsp.open(file);
	const reader = handle.readableWebStream().getReader({ mode: "byob" });
	const reads = [];
	for (;;) {
		const { value, done } = await reader.read(new Uint8Array(10));
		if (done) {
			reads.push(["done", value.length]);
			break;
		}
		reads.push(text(value));
	}
	print("readableWebStream fills BYOB views", reads);
	await handle.close();
}

async function webStreamLifecycle() {
	const auto = await fsp.open(file);
	for await (const chunk of auto.readableWebStream({ autoClose: true })) void chunk;
	await tick();
	print("autoClose closes the handle at the end", auto.fd);

	const closing = await fsp.open(file);
	const reader = closing.readableWebStream().getReader();
	const pending = reader.read();
	const closed = closing.close();
	print("closing a handle cancels its stream", [
		closing.fd,
		(await pending).done,
		await closed,
	]);

	const cancelled = await fsp.open(file);
	await cancelled.readableWebStream({ autoClose: true }).cancel("reason");
	print("cancel with autoClose closes the handle", cancelled.fd);

	const kept = await fsp.open(file);
	await kept.readableWebStream().cancel();
	const states = [kept.fd >= 0];
	const state = (call) => {
		try {
			call();
		} catch (error) {
			states.push(`${error.code}: ${error.message}`);
		}
	};
	state(() => kept.readableWebStream());
	const closingKept = kept.close();
	state(() => kept.readableWebStream());
	await closingKept;
	print("cancel releases the handle but keeps it locked", states);

	const busy = await fsp.open(file);
	const read = busy.read();
	const closingBusy = busy.close();
	state(() => busy.readableWebStream());
	await Promise.all([read, closingBusy]);
	print("a closing handle refuses a stream", states.at(-1));

	const invalid = await fsp.open(file);
	state(() => invalid.readableWebStream(null));
	state(() => invalid.readableWebStream());
	await invalid.close();
	const invalidAutoClose = await fsp.open(file);
	state(() => invalidAutoClose.readableWebStream({ autoClose: 1 }));
	await invalidAutoClose.close();
	print("invalid options throw after locking", states.slice(-3));

	const warnings = [];
	const onWarning = (warning) => warnings.push([warning.name, warning.message]);
	process.on("warning", onWarning);
	const typed = await fsp.open(file);
	await typed.readableWebStream({ type: "default", autoClose: true }).cancel();
	await tick();
	process.off("warning", onWarning);
	print("a non-bytes type warns", warnings);
}

async function nodeStreams() {
	const reading = await fsp.open(large);
	const stream = reading.createReadStream({ encoding: "latin1", start: 6, end: 11 });
	const streamClosed = once(stream, "close");
	let content = "";
	for await (const chunk of stream) content += chunk;
	await streamClosed;
	print("createReadStream reads a range and closes the handle", [
		typeof stream.fd,
		content,
		reading.fd,
	]);

	const target = path.join(root, "written");
	const writing = await fsp.open(target, "w");
	const writer = writing.createWriteStream();
	const writerClosed = once(writer, "close");
	writer.write("first ");
	writer.end("second");
	await writerClosed;
	print("createWriteStream writes and closes the handle", [
		readFileSync(target, "latin1"),
		writing.fd,
	]);

	const kept = await fsp.open(file);
	const keptStream = kept.createReadStream({ autoClose: false });
	keptStream.resume();
	await once(keptStream, "end");
	const keptOpen = kept.fd >= 0;
	await kept.close();
	await tick();
	print("closing the handle destroys a stream without autoClose", [
		keptOpen,
		keptStream.destroyed,
		kept.fd,
	]);

	const lines = await fsp.open(large);
	const read = [];
	const reader = lines.readLines();
	const base = Object.getPrototypeOf(reader);
	print("readLines returns the Interface both readline modules extend", [
		reader instanceof readline.Interface,
		reader instanceof readlinePromises.Interface,
		reader instanceof EventEmitter,
		typeof reader.question,
		Object.getPrototypeOf(readline.Interface.prototype) === base,
		Object.getPrototypeOf(readlinePromises.Interface.prototype) === base,
		base.constructor.name,
	]);
	for await (const line of reader) read.push(line);
	await tick();
	print("readLines splits CRLF lines and closes the handle", [
		read.length,
		read[0],
		read.at(-1),
		lines.fd,
	]);

	const closed = await fsp.open(file);
	await closed.close();
	try {
		closed.createReadStream();
	} catch (error) {
		print("createReadStream refuses a closed handle", [error.name, error.code]);
	}
}

async function argumentsMayCloseTheHandle() {
	const target = path.join(root, "closing");
	const operations = {
		"writeFile signal": (handle, close) =>
			handle.writeFile("new", {
				get signal() {
					return close();
				},
			}),
		"writeFile aborted": (handle, close) =>
			handle.writeFile("new", {
				signal: {
					get aborted() {
						close();
						return false;
					},
				},
			}),
		"writeFile throwing getter": (handle, close) =>
			handle.writeFile("new", {
				get encoding() {
					close();
					throw new RangeError("encoding");
				},
			}),
		"appendFile encoding": (handle, close) =>
			handle.appendFile("new", {
				get encoding() {
					return close();
				},
			}),
		"readFile encoding": (handle, close) =>
			handle.readFile({
				get encoding() {
					close();
					return "utf8";
				},
			}),
		"promises.readFile": (handle, close) =>
			fsp.readFile(handle, {
				get signal() {
					return close();
				},
			}),
		"promises.writeFile": (handle, close) =>
			fsp.writeFile(handle, "new", {
				get signal() {
					return close();
				},
			}),
		"read position": async (handle, close) => {
			const { bytesRead } = await handle.read({
				get position() {
					close();
					return 0;
				},
			});
			return bytesRead;
		},
		"write offset": async (handle, close) => {
			const { bytesWritten } = await handle.write(Buffer.from("new"), {
				get offset() {
					close();
					return 0;
				},
			});
			return bytesWritten;
		},
		"stat bigint": async (handle, close) => {
			const { size } = await handle.stat({
				get bigint() {
					close();
					return false;
				},
			});
			return size;
		},
		createReadStream: (fd, close) =>
			createReadStream(null, {
				fd,
				get start() {
					close();
					return 0;
				},
			}),
		createWriteStream: (fd, close) =>
			createWriteStream(null, {
				fd,
				get start() {
					close();
					return 0;
				},
			}),
	};
	for (const [name, start] of Object.entries(operations)) {
		writeFileSync(target, "content");
		const handle = await fsp.open(target, "r+");
		let closing;
		const outcome = await settle(
			(async () => start(handle, () => void (closing ??= handle.close())))(),
		);
		await closing;
		print(`${name} may close the handle`, [
			outcome,
			handle.fd,
			readFileSync(target, "utf8"),
		]);
	}
}

async function iterablesAreWrittenChunkByChunk() {
	const target = path.join(root, "chunks");
	const withHandle = (use) => async (data, options) => {
		const handle = await fsp.open(target, "r+");
		try {
			return await use(handle, data, options);
		} finally {
			await handle.close();
		}
	};
	const writers = {
		"FileHandle.writeFile": withHandle((handle, ...rest) => handle.writeFile(...rest)),
		"FileHandle.appendFile": withHandle((handle, ...rest) => handle.appendFile(...rest)),
		"writeFile of a FileHandle": withHandle((...input) => fsp.writeFile(...input)),
		writeFile: (...input) => fsp.writeFile(target, ...input),
		appendFile: (...input) => fsp.appendFile(target, ...input),
	};
	for (const [name, write] of Object.entries(writers)) {
		const events = [];
		// The file before each chunk shows that the one before it was written.
		async function* chunks(...values) {
			try {
				for (const value of values) {
					events.push(readFileSync(target, "latin1"));
					yield typeof value === "function" ? value() : value;
				}
			} finally {
				events.push("closed");
			}
		}
		const show = async (label, start) => {
			writeFileSync(target, "");
			const { value, name: error, code } = await settle(start());
			const outcome = error === undefined ? { value } : { error, code };
			print(`${name} ${label}`, [
				outcome,
				readFileSync(target, "latin1"),
				events.splice(0),
			]);
		};
		await show("takes strings and views", () =>
			write(["a", "", Buffer.from("b"), new Uint16Array([0x4343]), Promise.resolve("d")]),
		);
		await show("waits for each write", () =>
			write(chunks("a", "b", "c"), { flush: true }),
		);
		await show("takes a stream", () => write(Readable.from(["a", Buffer.from("b")])));
		await show("decodes strings with the encoding", () => write(["6162", "63"], "hex"));
		await show("takes what Buffer.from() takes", () =>
			write([[65, 66], new Uint8Array([67]).buffer]),
		);
		await show("closes the iterator on a bad chunk", () => write(chunks("a", 5, "b")));
		await show("reports the iterator's error", () =>
			write(
				chunks("a", () => {
					throw new RangeError("source");
				}),
			),
		);
		await show("refuses what isn't iterable", () => write({ [Symbol.iterator]: 1 }));
		const controller = new AbortController();
		await show("stops between chunks", () =>
			write(
				chunks("a", () => {
					controller.abort();
					return "b";
				}),
				{ signal: controller.signal },
			),
		);
		await show("reads nothing for an aborted signal", () =>
			write(chunks("a"), { signal: controller.signal }),
		);
	}
	const handle = await fsp.open(target, "r+");
	let closing;
	await handle.writeFile(
		(function* () {
			yield "a";
			closing = handle.close();
			yield "b";
		})(),
	);
	await closing;
	print("the handle stays open for all chunks", readFileSync(target, "utf8"));
	const missing = path.join(root, "absent", "file");
	print("a missing directory", await settle(fsp.writeFile(missing, ["a"])));
}

await closeWaitsForOperations();
await iterablesAreWrittenChunkByChunk();
await argumentsMayCloseTheHandle();
await closedHandleRejects();
await readOverloads();
await readsFillTransferredStores();
await readValidationMatchesNode();
await vectorsAndMetadata();
await handleShape();
await promisesMatchCallbackErrors();
await burstsWaitForThePool();
await webStreamChunks();
await webStreamByob();
await webStreamLifecycle();
await nodeStreams();
rmSync(root, { recursive: true });
