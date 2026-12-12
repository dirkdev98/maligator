// Streams hand byte views other than Buffers to _write, _writev, _transform and
// readers as Buffers over the same memory, as Node's _uint8ArrayToBuffer does.
import { PassThrough, Readable, Transform, Writable } from "node:stream";

const describe = (chunk) =>
	`${Buffer.isBuffer(chunk) ? "Buffer" : chunk.constructor.name}(${chunk.length}@${chunk.byteOffset})`;
const backing = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const views = () => [
	backing.subarray(2, 5),
	new Uint16Array(backing.buffer, 2, 2),
	new DataView(backing.buffer, 1, 3),
	Buffer.from(backing.buffer, 4, 2),
];

{
	const seen = [];
	const writable = new Writable({
		highWaterMark: 1024,
		write(chunk, encoding, callback) {
			seen.push(`${describe(chunk)} ${encoding}`);
			chunk[0] = 0xee;
			setImmediate(callback);
		},
	});
	for (const view of views()) writable.write(view);
	console.log(`writableLength: ${writable.writableLength}`);
	await new Promise((resolve) => writable.end(resolve));
	console.log(`_write: ${seen.join(", ")}`);
	console.log(`shares memory: ${Array.from(backing).join(",")}`);
}

{
	const seen = [];
	const writable = new Writable({
		writev(chunks, callback) {
			seen.push(chunks.map(({ chunk }) => describe(chunk)).join(" "));
			callback();
		},
	});
	writable.cork();
	for (const view of views()) writable.write(view);
	writable.uncork();
	console.log(`_writev: ${seen.join(" | ")}`);
}

{
	const seen = [];
	const transform = new Transform({
		transform(chunk, encoding, callback) {
			seen.push(describe(chunk));
			callback(null, chunk);
		},
	});
	for (const view of views()) transform.write(view);
	console.log(`_transform: ${seen.join(", ")}`);
}

{
	const readable = new Readable({ read() {} });
	for (const view of views()) readable.push(view);
	console.log(`readableLength: ${readable.readableLength}`);
	const flowing = new PassThrough();
	const received = [];
	flowing.on("data", (chunk) => received.push(describe(chunk)));
	flowing.push(new Uint8Array(backing.buffer, 3, 2));
	console.log(`pushed: ${describe(readable.read(1))} data: ${received.join(", ")}`);
}

{
	const objects = [];
	const writable = new Writable({
		objectMode: true,
		write(chunk, encoding, callback) {
			objects.push(chunk.constructor.name);
			callback();
		},
	});
	writable.write(new Uint8Array(2));
	console.log(`objectMode keeps: ${objects.join(", ")}`);
}

{
	const input = Buffer.alloc(8);
	const alternative = new Uint8Array([0, 3, 5, 7, 11, 13]);
	const calls = [];
	const transform = new Transform({
		transform(chunk, encoding, callback) {
			callback(null, chunk.subarray(1, 3));
		},
	});
	const views = [];
	transform.on("data", (chunk) => views.push(chunk));
	transform.write(input);
	Object.defineProperties(input, {
		buffer: {
			get() {
				calls.push("buffer");
				return alternative.buffer;
			},
		},
		byteOffset: {
			get() {
				calls.push("offset");
				return 2;
			},
		},
	});
	transform.write(input);
	console.log(
		"overridden view getters",
		calls.join(","),
		views[1][0],
		views[1].byteOffset,
		views[1].buffer === alternative.buffer,
		Buffer.isBuffer(views[1]),
	);

	input.subarray = function (start, end) {
		throw new Error(`view ${start}..${end}`);
	};
	try {
		transform.write(input);
	} catch (error) {
		console.log("transform threw", error.message);
	}
	try {
		input.slice(2, 4);
	} catch (error) {
		console.log("slice threw", error.message);
	}
}
