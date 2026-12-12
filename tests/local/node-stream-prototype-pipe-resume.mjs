import { once } from "node:events";
import { Duplex, PassThrough, Readable, Transform, Writable } from "node:stream";

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function prototypes() {
	for (const [type, hooks] of [
		[Readable, ["_read"]],
		[Writable, ["_write"]],
		[Transform, ["_write", "_transform", "_final"]],
	]) {
		for (const hook of hooks) {
			const d = Object.getOwnPropertyDescriptor(type.prototype, hook);
			console.log(
				type.name,
				hook,
				d?.value.name,
				d?.value.length,
				d?.enumerable,
				d?.writable,
				d?.configurable,
			);
		}
	}
	console.log("duplex write", Duplex.prototype._write === Writable.prototype._write);
	for (const [stream, hook] of [
		[new Readable(), "_read"],
		[new Writable(), "_write"],
		[new Transform(), "_transform"],
	]) {
		try {
			stream[hook]();
		} catch (error) {
			console.log(error instanceof Error, error.code, String(error));
		}
	}
	const sink = new Writable({
		writev(entries, callback) {
			console.log(
				"writev",
				entries.length,
				String(entries[0].chunk),
				entries[0].encoding,
			);
			callback();
		},
	});
	Writable.prototype._write.call(sink, Buffer.from("x"), "buffer", () =>
		console.log("writev done"),
	);
}

async function transformOverrides() {
	class OverrideWrite extends PassThrough {
		_write(chunk, encoding, callback) {
			console.log("override write", String(chunk), encoding);
			super._write(Buffer.from("override"), encoding, callback);
		}
		_transform(chunk, encoding, callback) {
			console.log("override transform", String(chunk), encoding);
			callback(null, Buffer.from("transformed"));
		}
		_final(callback) {
			console.log("override final");
			callback();
		}
		_flush(callback) {
			console.log("override flush");
			callback(null, Buffer.from("flushed"));
		}
	}
	class OverridePush extends PassThrough {
		push(chunk) {
			if (Buffer.isBuffer(chunk))
				return super.push(Buffer.from(String(chunk).toUpperCase()));
			return super.push(chunk);
		}
	}
	class WriteAccessor extends PassThrough {
		get _write() {
			console.log("write getter");
			return function (chunk, encoding, callback) {
				this.push(Buffer.from("from getter"));
				callback();
			};
		}
		_transform() {
			throw new Error("The write accessor owns dispatch");
		}
	}
	for (const stream of [new OverrideWrite(), new OverridePush(), new WriteAccessor()]) {
		stream.on("data", (chunk) => console.log("data", String(chunk)));
		const ended = once(stream, "end");
		stream.end(Buffer.from("input"));
		await ended;
	}

	const ending = new Transform({
		transform(chunk, encoding, callback) {
			this.push(null);
			callback();
		},
	});
	ending.on("end", () => console.log("readable end"));
	ending.resume();
	ending.write(Buffer.from("EOF"), () => console.log("write completed"));
	console.log("writable length before EOF tick", ending.writableLength);
	await tick();
}

async function pipeLifecycle() {
	const counts = (source, sink) =>
		[
			source.listenerCount("end"),
			source.listenerCount("data"),
			...["unpipe", "error", "close", "finish", "drain"].map((event) =>
				sink.listenerCount(event),
			),
		].join(",");
	for (const endEvent of ["unpipe", "error", "close", "finish", "end"]) {
		const source = new Readable({ read() {} });
		const sink = new Writable({
			write(chunk, encoding, callback) {
				callback();
			},
		});
		sink.on("unpipe", (readable, info) =>
			console.log("before cleanup", readable === source, info.hasUnpiped),
		);
		if (endEvent === "error")
			sink.on("error", (error) =>
				console.log(error.message, source.listenerCount("data")),
			);
		source.pipe(sink, { end: endEvent !== "end" });
		sink.on("unpipe", (readable, info) =>
			console.log("after cleanup", readable === source, info.hasUnpiped),
		);
		console.log(endEvent, counts(source, sink));
		if (endEvent === "unpipe") source.unpipe(sink);
		else if (endEvent === "end") source.push(null);
		else sink.emit(endEvent, new Error("pipe error"));
		await tick();
		console.log("detached", counts(source, sink), sink.writableEnded);
	}
	const source = new Readable({ read() {} });
	const sink = new Writable({
		write(chunk, encoding, callback) {
			callback();
		},
	});
	source.pipe(sink);
	source.pipe(sink);
	source.unpipe(sink);
	console.log("one pipe remains", counts(source, sink));
	source.unpipe();

	const flowing = new Readable({ read() {} });
	const output = new Writable({
		write(chunk, encoding, callback) {
			console.log("piped", String(chunk));
			callback();
		},
	});
	flowing.pipe(output);
	await tick();
	const originalEmit = flowing.emit;
	flowing.emit = function (event, ...args) {
		if (event === "data") console.log("custom emit", String(args[0]));
		return originalEmit.call(this, event, ...args);
	};
	flowing.push(Buffer.from("custom"));
	flowing.unpipe(output);
}

async function resumeTiming() {
	let pushed = false;
	const source = new Readable({
		objectMode: true,
		read() {
			if (!pushed) {
				pushed = true;
				console.log("read");
				this.push("chunk");
			}
		},
	});
	source.on("resume", () => console.log("resume"));
	source.pause();
	source.on("data", (chunk) => console.log("data", chunk));
	console.log("before resume", source.isPaused());
	source.resume();
	source.resume();
	console.log("after resume", source.isPaused());
	source.pause();
	process.nextTick(() => console.log("next tick"));
	await tick();
	source.resume();
	await tick();

	const readable = new Readable({ read() {} });
	readable.on("readable", () => {});
	readable.on("resume", () =>
		console.log("readable-only resume", readable.readableFlowing),
	);
	readable.resume();
	console.log("readable-only synchronous");
	await tick();
}

async function readAheadWhilePaused() {
	let reads = 0;
	const source = new Readable({
		highWaterMark: 1,
		read() {
			reads++;
			if (reads === 1) setImmediate(() => this.push(Buffer.from("a")));
			else if (reads === 2) this.push(Buffer.from("b"));
			else this.push(null);
		},
	});
	let releaseWrite;
	const chunks = [];
	const { promise: firstWrite, resolve: markFirstWrite } = Promise.withResolvers();
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(String(chunk));
			if (chunks.length === 1) {
				releaseWrite = callback;
				markFirstWrite();
			} else {
				callback();
			}
		},
	});
	const finished = once(sink, "finish");
	source.pipe(sink);
	await firstWrite;
	await tick();
	console.log(
		"awaiting drain",
		reads,
		source.readableLength,
		source.isPaused(),
		chunks.join(""),
	);
	releaseWrite();
	await finished;
	console.log("finished", chunks.join(""));
}

const cases = {
	prototypes,
	transformOverrides,
	pipeLifecycle,
	resumeTiming,
	readAheadWhilePaused,
};
await cases[process.env.STREAM_PARITY_CASE]();
