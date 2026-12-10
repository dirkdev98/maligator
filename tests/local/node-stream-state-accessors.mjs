// Node keeps stream state flags behind accessors on ReadableState.prototype and
// WritableState.prototype; only its data fields are own properties of a state. The
// streams' end flags are getters on the stream prototypes that read those states.
import { Duplex, Readable, Writable } from "node:stream";

const publicFields = [
	"highWaterMark",
	"buffer",
	"bufferIndex",
	"length",
	"pipes",
	"corked",
	"flowing",
	"objectMode",
	"ended",
	"endEmitted",
	"reading",
	"sync",
	"needReadable",
	"destroyed",
	"errored",
	"decoder",
	"encoding",
	"needDrain",
	"ending",
	"finished",
	"writing",
	"closeEmitted",
	"decodeStrings",
];
const ownPublic = (state) =>
	Object.keys(state).filter((key) => publicFields.includes(key));
const accessor = (prototype, key) => {
	const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
	return `${key}:${typeof descriptor.get}/${typeof descriptor.set}/${descriptor.enumerable}/${descriptor.configurable}`;
};

{
	const readable = new Readable({ read() {} });
	const writable = new Writable({
		write(chunk, encoding, callback) {
			callback();
		},
	});
	console.log("readable own:", ownPublic(readable._readableState).join(","));
	console.log("writable own:", ownPublic(writable._writableState).join(","));
	const duplex = new Duplex({
		read() {},
		write(chunk, encoding, callback) {
			callback();
		},
	});
	console.log(
		"duplex own:",
		ownPublic(duplex._readableState).join(","),
		"|",
		ownPublic(duplex._writableState).join(","),
	);
}

{
	const { ReadableState } = Readable;
	const { WritableState } = Writable;
	const readable = new Readable({ read() {} });
	const writable = new Writable({
		write(chunk, encoding, callback) {
			callback();
		},
	});
	console.log(
		"constructors:",
		`${ReadableState.name}/${ReadableState.length}`,
		`${WritableState.name}/${WritableState.length}`,
		readable._readableState instanceof ReadableState,
		writable._writableState instanceof WritableState,
		readable._readableState instanceof WritableState,
	);
	console.log(
		"readable accessors:",
		["objectMode", "flowing", "ended", "errored", "decoder", "encoding", "paused"]
			.map((key) => accessor(ReadableState.prototype, key))
			.join(" "),
	);
	console.log(
		"writable accessors:",
		["objectMode", "needDrain", "ending", "writing", "errored"]
			.map((key) => accessor(WritableState.prototype, key))
			.join(" "),
	);
	const constructed = new WritableState({ objectMode: true, highWaterMark: 3 });
	console.log(
		"new WritableState:",
		constructed.objectMode,
		constructed.highWaterMark,
		constructed.length,
	);
}

{
	const readable = new Readable({ read() {} });
	const state = readable._readableState;
	state.highWaterMark = 5;
	state.objectMode = true;
	console.log(
		"assigned readable:",
		readable.readableHighWaterMark,
		readable.readableObjectMode,
	);
	state.flowing = false;
	console.log("flowing:", state.flowing, readable.readableFlowing, readable.isPaused());
	state.flowing = null;
	console.log("flowing reset:", state.flowing, readable.readableFlowing);
	readable.setEncoding("hex");
	console.log(
		"encoding:",
		state.encoding,
		readable.readableEncoding,
		typeof state.decoder,
	);
}

{
	const writable = new Writable({
		highWaterMark: 4,
		write(chunk, encoding, callback) {
			setImmediate(callback);
		},
	});
	const state = writable._writableState;
	console.log(
		"write over mark:",
		writable.write("abcdef"),
		state.needDrain,
		writable.writableNeedDrain,
		state.writing,
		state.length,
	);
	state.needDrain = false;
	console.log("cleared needDrain:", writable.writableNeedDrain);
	writable.end();
	console.log(
		"ending:",
		state.ending,
		state.ended,
		state.finished,
		writable.writableEnded,
	);
	writable.on("finish", () =>
		console.log("finished:", state.finished, writable.writableFinished),
	);
}

{
	console.log(
		"stream accessors:",
		[
			[Readable.prototype, "readableEnded"],
			[Writable.prototype, "writableEnded"],
			[Writable.prototype, "writableFinished"],
			[Duplex.prototype, "writableEnded"],
			[Duplex.prototype, "writableFinished"],
		]
			.map(([prototype, key]) => accessor(prototype, key))
			.join(" "),
	);
	const disabled = new Duplex({ readable: false, writable: false });
	console.log(
		"own end flags:",
		Object.keys(disabled).filter((key) => /Ended|Finished/.test(key)).length,
	);
}
