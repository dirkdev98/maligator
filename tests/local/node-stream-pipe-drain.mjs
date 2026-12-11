import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function drainBufferedChunks(objectMode) {
	let reads = 0;
	const source = new Readable({
		objectMode,
		read() {
			reads++;
		},
	});
	const chunks = [];
	let completeWrite;
	const destination = new Writable({
		objectMode,
		highWaterMark: 1,
		write(chunk, encoding, callback) {
			chunks.push(objectMode ? chunk.value : String(chunk));
			completeWrite = callback;
		},
	});
	for (const value of ["first", "second", "third"]) {
		source.push(objectMode ? { value } : value);
	}
	source.pipe(destination);
	await tick();
	assert.deepEqual(chunks, ["first"]);
	assert.equal(reads, 1);
	assert.equal(source.isPaused(), true);
	completeWrite();
	await tick();
	assert.deepEqual(chunks, ["first", "second"]);
	assert.equal(reads, 1);
	completeWrite();
	await tick();
	assert.deepEqual(chunks, ["first", "second", "third"]);
	assert.equal(reads, 1);
	completeWrite();
	await tick();
	assert.equal(source.readableLength, 0);
	assert.equal(reads, 1);
	const finished = new Promise((resolve) => destination.once("finish", resolve));
	source.push(null);
	await finished;
}

function heldWritable() {
	const destination = { chunks: [], callbacks: [] };
	destination.stream = new Writable({
		highWaterMark: 1,
		write(chunk, encoding, callback) {
			destination.chunks.push(String(chunk));
			destination.callbacks.push(callback);
		},
	});
	return destination;
}

async function keepsOneDrainListenerPerPipe() {
	const source = new Readable({ read() {} });
	const destination = heldWritable();
	source.pipe(destination.stream);
	for (const value of ["a", "b", "c"]) source.push(value);
	await tick();
	assert.equal(destination.stream.listenerCount("drain"), 1);
	while (destination.callbacks.length > 0) {
		destination.callbacks.shift()();
		await tick();
	}
	assert.deepEqual(destination.chunks, ["a", "b", "c"]);
	assert.equal(destination.stream.listenerCount("drain"), 1);
	source.unpipe(destination.stream);
	assert.equal(destination.stream.listenerCount("drain"), 0);
}

async function waitsForEveryDestination() {
	const source = new Readable({ read() {} });
	const fast = heldWritable();
	const slow = heldWritable();
	source.pipe(fast.stream);
	source.pipe(slow.stream);
	source.push("one");
	source.push("two");
	await tick();
	assert.deepEqual([fast.chunks, slow.chunks], [["one"], ["one"]]);
	fast.callbacks.shift()();
	await tick();
	assert.deepEqual(fast.chunks, ["one"]);
	assert.equal(source.isPaused(), true);
	slow.callbacks.shift()();
	await tick();
	assert.deepEqual(
		[fast.chunks, slow.chunks],
		[
			["one", "two"],
			["one", "two"],
		],
	);
}

await drainBufferedChunks(false);
await drainBufferedChunks(true);
await keepsOneDrainListenerPerPipe();
await waitsForEveryDestination();
console.log("PASS");
