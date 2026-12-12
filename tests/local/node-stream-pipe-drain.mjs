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

// pipe() adds an ordinary 'data' listener, so it runs in registration order and counts.
async function pipesThroughAnOrdinaryDataListener() {
	const log = [];
	const source = new Readable({ read() {} });
	source.on("pause", () => log.push("pause"));
	source.on("data", (data) => log.push(`before ${data}`));
	const destination = heldWritable();
	source.pipe(destination.stream);
	source.on("data", (data) => log.push(`after ${data}`));
	const names = source.listeners("data").map((listener) => listener.name || "anonymous");
	log.push(`data listeners: ${source.listenerCount("data")} ${names.join(",")}`);
	source.push("x");
	source.push("y");
	await tick();
	log.push(`written ${destination.chunks.join("")}`);
	destination.callbacks.shift()();
	await tick();
	log.push(`written ${destination.chunks.join("")}`);
	source.unpipe(destination.stream);
	log.push(
		`unpiped: data=${source.listenerCount("data")} drain=${destination.stream.listenerCount("drain")}`,
	);
	console.log(log.join("\n"));
}

async function deliversToEveryPipeInOrder() {
	const log = [];
	const source = new Readable({ read() {} });
	const writable = (name) =>
		new Writable({
			write(chunk, encoding, callback) {
				log.push(`${name} ${chunk}`);
				callback();
			},
		});
	const first = writable("first");
	source.pipe(first);
	const between = (data) => log.push(`listener ${data}`);
	source.on("data", between);
	source.pipe(writable("second"));
	source.push("1");
	await tick();
	source.removeListener("data", between);
	source.push("2");
	await tick();
	source.unpipe();
	log.push(
		`unpiped all: data=${source.listenerCount("data")} flowing=${source.readableFlowing}`,
	);
	console.log(log.join("\n"));
}

async function drainAfterRemovingDataListeners(removeAll) {
	const source = new Readable({ read() {} });
	const destination = heldWritable();
	source.pipe(destination.stream);
	source.push("held");
	await tick();
	if (removeAll) source.removeAllListeners("data");
	else source.off("data", source.listeners("data")[0]);
	destination.callbacks.shift()();
	await tick();
	console.log("drain after listener removal", removeAll, source.isPaused());
	source.destroy();
	destination.stream.destroy();
}

function countsDataListenersAfterTheRemovalHook() {
	const source = new Readable({ read() {} });
	const listener = () => {};
	const count = source.listenerCount;
	const calls = [];
	source.on("data", listener);
	source.off("data", listener);
	source.on("data", listener);
	source.on("removeListener", (event) => {
		if (event === "data") {
			source.listenerCount = function (name) {
				const remaining = count.call(this, name);
				calls.push([this === source, name, remaining]);
				return remaining;
			};
		}
	});
	source.off("data", listener);
	assert.deepEqual(calls, [[true, "data", 0]]);
	source.destroy();
}

countsDataListenersAfterTheRemovalHook();
await drainAfterRemovingDataListeners(false);
await drainAfterRemovingDataListeners(true);
await drainBufferedChunks(false);
await drainBufferedChunks(true);
await keepsOneDrainListenerPerPipe();
await waitsForEveryDestination();
await pipesThroughAnOrdinaryDataListener();
await deliversToEveryPipeInOrder();
console.log("PASS");
