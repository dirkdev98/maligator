// Loops that read and write the bytes of a `DataView`, in every state of the view, the offsets
// and the values that the fast version of such a loop has to notice.
const LENGTH = 12;
const viewOf = (buffer = new ArrayBuffer(LENGTH * 4), ...where) => {
	const view = new DataView(buffer, ...where);
	for (let at = 0; at < view.byteLength; at++) view.setUint8(at, at * 7 + 1);
	return view;
};
const numbers = (from = 0) => Array.from({ length: LENGTH }, (_, index) => from + index);
const withAt = (list, at, value) => list.with(at, value);

function readAll(view, offsets) {
	let sum = 0;
	for (let index = 0; index < offsets.length; index++) {
		const little = (index & 1) === 0;
		sum += view.getInt16(offsets[index], little) + view.getUint32(offsets[index]) * 2;
	}
	return sum;
}
function readEach(view, offsets) {
	return offsets.map((offset) => view.getFloat32(offset, true)).join();
}
function writeAll(view, values) {
	for (let index = 0; index < values.length; index++) {
		view.setInt32(index * 4, values[index], true);
		view.setUint8(index * 4, values[index]);
	}
}
function writeAt(view, offsets) {
	for (let index = 0; index < offsets.length; index++)
		view.setUint16(offsets[index], index * 300);
}
function writeDoubles(view, values) {
	for (let index = 0; index < values.length; index++)
		view.setFloat64(index * 2, values[index] / 2);
}
function negate(view) {
	for (let at = 0; at < view.byteLength; at++) view.setInt8(at, -view.getInt8(at));
}
function readCaught(view, offsets) {
	let [sum, caught] = [0, 0];
	for (let index = 0; index < offsets.length; index++) {
		try {
			sum += view.getUint16(offsets[index]);
		} catch {
			caught++;
		}
	}
	return `${sum} ${caught}`;
}
const shared = viewOf();
function readShared(limit) {
	let sum = 0;
	for (let at = 0; at < limit; at++) sum += shared.getUint8(at);
	return sum;
}

// A call that met something else once may keep its loop from the fast version, so one process
// shows that version only the first state after its warm-up. STATE names it.
const { STATE } = process.env;
const WARM = "same view";
function runs(name) {
	if (STATE !== "names") return [undefined, WARM, name].includes(STATE) || name === WARM;
	if (name !== WARM) console.log(`state ${name}`);
	return false;
}

const attempt = (run) => {
	try {
		return String(run());
	} catch (error) {
		return `${error.constructor.name} ${error.message.length > 0}`;
	}
};
const bytesOf = (view) =>
	view?.buffer instanceof ArrayBuffer && !view.buffer.detached
		? new Uint8Array(view.buffer).join()
		: "no bytes";
// Called through an array, the loops aren't copied into the body of this module.
const loops = [readAll, readEach, readCaught, writeAll, writeAt, writeDoubles, negate];
// V8 throws for the `byteLength` of a view out of its bounds, which is 0 by the specification.
const withoutLength = loops.filter((run) => run !== negate);
const report = (
	name,
	make = () => viewOf(),
	listOf = () => numbers(),
	runsOf = loops,
) => {
	if (!runs(name)) return;
	console.log(name);
	for (const run of runsOf) {
		const view = make();
		const list = listOf(view);
		console.log(
			"",
			run.name,
			attempt(() => run(view, list)),
			bytesOf(view),
		);
	}
};

for (let round = 0; round < 3; round++) report(WARM);
report("later part", () => viewOf(new ArrayBuffer(80), 5, 60));
report("too short", () => viewOf(new ArrayBuffer(9)));
report("empty", () => viewOf(new ArrayBuffer(0)));
const detached = () => {
	const view = viewOf();
	view.buffer.transfer();
	return view;
};
report("detached", detached, undefined, withoutLength);
report("resizable", () => viewOf(new ArrayBuffer(48, { maxByteLength: 64 })));
const shrunk = () => {
	const view = viewOf(new ArrayBuffer(48, { maxByteLength: 64 }), 8, 40);
	view.buffer.resize(24);
	return view;
};
report("of a fixed length in a shrunk buffer", shrunk, undefined, withoutLength);
report("shared memory", () => viewOf(new SharedArrayBuffer(48)));
report("own accessors", () => {
	const view = viewOf();
	for (const name of ["getInt16", "getFloat32", "getUint16", "setInt32", "getInt8"])
		Object.defineProperty(view, name, { value: (at) => at * 3 });
	return view;
});
report("own length", () => Object.defineProperty(viewOf(), "byteLength", { value: 5 }));
report("subclass", () => {
	class Counting extends DataView {
		getInt16(at, little) {
			return super.getInt16(at, little) + 1000;
		}
		get byteLength() {
			return 7;
		}
	}
	return new Counting(new ArrayBuffer(48));
});
report("no prototype", () => Object.setPrototypeOf(viewOf(), null));
report("another object", () => {
	const read = (at, little) => at + (little ? 0.5 : 0);
	const write = () => undefined;
	return {
		byteLength: 4,
		getInt16: read,
		getUint16: read,
		getUint32: read,
		getFloat32: read,
		getInt8: read,
		setInt8: write,
		setInt32: write,
		setUint16: write,
	};
});
report("undefined", () => undefined);

const given = (name, value) => report(name, undefined, () => withAt(numbers(), 5, value));
given("negative number", -1);
given("fraction", 2.75);
given("minus zero", -0);
given("not a number", NaN);
given("last number for four bytes", 44);
given("number just past the end for four bytes", 45);
given("last number for two bytes", 46);
given("last byte", 47);
given("large number", 2 ** 31 + 5);
given("number past every index", 2 ** 53);
given("string", "3");
given("nothing", undefined);
given("big integer", 3n);
given("symbol", Symbol());

const running = (name, act) =>
	report(name, undefined, (view) => {
		let acted = 0;
		const valueOf = () => {
			if (acted++ === 0) act(view);
			return 4;
		};
		return withAt(numbers(), 5, { valueOf });
	});
running("object that detaches", (view) => view.buffer.transfer());
running("object that gives an accessor", (view) => {
	view.getInt16 = view.getUint8;
	view.setInt32 = view.setInt16;
	view.setFloat64 = view.setFloat32;
});
running("object that takes the prototype", (view) => Object.setPrototypeOf(view, null));

if (runs("variable of the module")) {
	console.log("variable of the module");
	for (const limit of [20, 48, 49])
		console.log(
			"",
			attempt(() => readShared(limit)),
		);
}
