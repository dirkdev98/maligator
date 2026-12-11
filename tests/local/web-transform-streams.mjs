async function collect(readable) {
	const chunks = [];
	for await (const chunk of readable) chunks.push(chunk);
	return chunks;
}

const upper = new TransformStream({
	start(controller) {
		console.log("start", typeof controller.enqueue, controller.desiredSize);
	},
	transform(chunk, controller) {
		controller.enqueue(String(chunk).toUpperCase());
	},
	flush(controller) {
		controller.enqueue("!");
	},
});
const writer = upper.writable.getWriter();
writer.write("a");
writer.write("b");
writer.close();
console.log(await collect(upper.readable));

const identity = new TransformStream();
const piped = new ReadableStream({
	start(controller) {
		controller.enqueue(1);
		controller.enqueue(2);
		controller.close();
	},
}).pipeThrough(identity);
console.log(await collect(piped));

// A microtask clock between the events shows the job each transform, write and read
// settles in, once both sides have started.
async function transformJobOrder() {
	const log = [];
	const stream = new TransformStream({
		transform(chunk, controller) {
			log.push(`transform:${chunk}`);
			if (chunk === "bad") throw new Error("bad");
			controller.enqueue(chunk);
			// Node returns a native promise result as is, two jobs earlier than the
			// reference implementation's bindings adopt it. Both adopt a thenable alike.
			if (chunk === "later") return { then: (resolve) => resolve() };
		},
	});
	const writer = stream.writable.getWriter();
	const reader = stream.readable.getReader();
	await new Promise((resolve) => setTimeout(resolve, 0));
	let tick = 0;
	(function clock() {
		if (tick === 12) return;
		log.push(tick++);
		Promise.resolve().then(clock);
	})();
	const read = () =>
		reader.read().then(
			({ value }) => log.push(`read:${value}`),
			(error) => log.push(`read:${error.message}`),
		);
	const write = (chunk) =>
		writer.write(chunk).then(
			() => log.push(`wrote:${chunk}`),
			(error) => log.push(`write ${chunk}:${error.message}`),
		);
	read();
	write("now");
	write("waiting");
	read();
	write("later");
	read();
	write("bad");
	read();
	await new Promise((resolve) => setTimeout(resolve, 0));
	console.log("job order", log.join(" "));
}
await transformJobOrder();

const failing = new TransformStream({
	transform() {
		throw new Error("bad chunk");
	},
});
const failingRead = failing.readable
	.getReader()
	.read()
	.catch((error) => `read rejected ${error.message}`);
const failingWriter = failing.writable.getWriter();
const failingWrite = failingWriter
	.write("x")
	.catch((error) => `write rejected ${error.message}`);
console.log(await failingWrite);
console.log(await failingRead);

const terminated = new TransformStream({
	transform(chunk, controller) {
		controller.enqueue(chunk);
		controller.terminate();
	},
});
const terminatedWriter = terminated.writable.getWriter();
terminatedWriter.write("only");
console.log(await collect(terminated.readable));
await terminatedWriter
	.write("late")
	.catch((error) => console.log("after terminate", error.constructor.name));

const backpressure = new TransformStream({}, undefined, { highWaterMark: 1 });
const bpWriter = backpressure.writable.getWriter();
console.log("desired", bpWriter.desiredSize);
bpWriter.write("x");
console.log("desired after write", bpWriter.desiredSize);

try {
	new TransformStream({ readableType: "bytes" });
} catch (error) {
	console.log(error.constructor.name);
}
console.log(
	Object.prototype.toString.call(new TransformStream()),
	typeof TransformStreamDefaultController,
);

const encoded = await collect(
	new ReadableStream({
		start(controller) {
			controller.enqueue("h\ud83d");
			controller.enqueue("\ude00!");
			controller.close();
		},
	}).pipeThrough(new TextEncoderStream()),
);
console.log(encoded.map((chunk) => [...chunk]));

const euro = new TextEncoder().encode("€uro");
const decoded = await collect(
	new ReadableStream({
		start(controller) {
			controller.enqueue(euro.subarray(0, 1));
			controller.enqueue(euro.subarray(1));
			controller.close();
		},
	}).pipeThrough(new TextDecoderStream()),
);
console.log(
	decoded,
	new TextDecoderStream("utf-8", { fatal: true }).fatal,
	new TextEncoderStream().encoding,
);

async function roundTrip(format) {
	const input = new TextEncoder().encode("hello hello hello compression ".repeat(20));
	const compressed = await collect(
		new ReadableStream({
			start(controller) {
				controller.enqueue(input);
				controller.close();
			},
		}).pipeThrough(new CompressionStream(format)),
	);
	const restored = await collect(
		new ReadableStream({
			start(controller) {
				for (const chunk of compressed) controller.enqueue(chunk);
				controller.close();
			},
		})
			.pipeThrough(new DecompressionStream(format))
			.pipeThrough(new TextDecoderStream()),
	);
	const total = compressed.reduce((sum, chunk) => sum + chunk.length, 0);
	console.log(
		format,
		total < input.length,
		restored.join("") === new TextDecoder().decode(input),
	);
}
await roundTrip("gzip");
await roundTrip("deflate");
await roundTrip("deflate-raw");

function concat(chunks) {
	const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

function source(chunks) {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

async function largeRoundTrip() {
	const text = "0123456789abcdef".repeat(62_500);
	const input = new TextEncoder().encode(text);
	const compressed = concat(
		await collect(source([input]).pipeThrough(new CompressionStream("gzip"))),
	);
	const half = compressed.length >> 1;
	const restored = concat(
		await collect(
			source([compressed.subarray(0, half), compressed.subarray(half)]).pipeThrough(
				new DecompressionStream("gzip"),
			),
		),
	);
	console.log("large", restored.length, new TextDecoder().decode(restored) === text);
}
await largeRoundTrip();
try {
	new CompressionStream("brotli-ish");
} catch (error) {
	console.log(error.constructor.name);
}
const broken = new DecompressionStream("gzip");
const brokenWriter = broken.writable.getWriter();
brokenWriter.write(new Uint8Array([1, 2, 3])).catch(() => {});
await broken.readable
	.getReader()
	.read()
	.catch((error) => console.log("bad gzip", error.constructor.name));

async function enqueueAfterCancelAndError() {
	let controller;
	const canceled = new TransformStream({
		start(c) {
			controller = c;
		},
	});
	const cancel = canceled.readable.cancel("reason");
	try {
		controller.enqueue("x");
	} catch (error) {
		console.log("enqueue after cancel", error.constructor.name);
	}
	await cancel.then(() => console.log("cancel resolved"));
	const errored = new TransformStream({
		start(c) {
			controller = c;
		},
	});
	controller.error(new Error("first"));
	console.log("desiredSize after error", controller.desiredSize);
	try {
		controller.enqueue("x");
	} catch (error) {
		console.log("enqueue after error", error.constructor.name);
	}
}
await enqueueAfterCancelAndError();

async function readResultKeys() {
	const stream = new TransformStream();
	const writer = stream.writable.getWriter();
	writer.write("k");
	writer.close();
	const reader = stream.readable.getReader();
	console.log(
		"read result keys",
		Object.keys(await reader.read()),
		Object.keys(await reader.read()),
	);
	const bytes = new ReadableStream({
		type: "bytes",
		start(c) {
			c.enqueue(new Uint8Array([1]));
			c.close();
		},
	}).getReader({ mode: "byob" });
	const chunk = await bytes.read(new Uint8Array(2));
	console.log(
		"byob result keys",
		Object.keys(chunk),
		Object.keys(await bytes.read(new Uint8Array(2))),
	);
}
await readResultKeys();

// A page that replaces the controllers' methods changes its own calls, but a
// TransformStream errors, closes and measures its sides through the abstract operations.
async function patchedControllers() {
	const calls = [];
	const restore = [];
	const patch = (prototype, name) => {
		const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
		restore.push(() => Object.defineProperty(prototype, name, descriptor));
		const key = descriptor.get ? "get" : "value";
		Object.defineProperty(prototype, name, {
			...descriptor,
			[key]() {
				calls.push(`${prototype.constructor.name}.${name}`);
				throw new Error("patched");
			},
		});
	};
	for (const name of ["close", "error", "desiredSize"]) {
		patch(ReadableStreamDefaultController.prototype, name);
	}
	patch(WritableStreamDefaultController.prototype, "error");
	try {
		const flushed = new TransformStream({
			transform(chunk, c) {
				c.enqueue(`${chunk}:${c.desiredSize}`);
			},
		});
		const writer = flushed.writable.getWriter();
		writer.write("a");
		writer.close();
		console.log("flushed", await collect(flushed.readable));

		const errored = new TransformStream({
			start(c) {
				c.error(new Error("errored"));
			},
		});
		await errored.writable
			.getWriter()
			.closed.catch((error) => console.log("errored writable", error.message));
		await errored.readable
			.getReader()
			.closed.catch((error) => console.log("errored readable", error.message));

		const terminated = new TransformStream({
			start(c) {
				c.terminate();
			},
		});
		await terminated.writable
			.getWriter()
			.closed.catch((error) =>
				console.log("terminated writable", error.constructor.name),
			);
		await terminated.readable
			.getReader()
			.closed.then(() => console.log("terminated readable closed"));

		const aborted = new TransformStream();
		await aborted.writable.abort(new Error("aborted"));
		await aborted.readable
			.getReader()
			.closed.catch((error) => console.log("aborted readable", error.message));
	} finally {
		for (const undo of restore) undo();
	}
	console.log("patched calls", calls);
}
await patchedControllers();
