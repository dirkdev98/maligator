// Loops that store to fields of the objects of an array, in every state of an object that the
// fast version of such a loop has to notice.
class Row {
	constructor(value) {
		this.sum = 0;
		this.value = value;
		this.last = null;
	}
}
class Wide extends Row {
	constructor(value) {
		super(value);
		this.extra = value;
	}
}
const LENGTH = 12;
// The compiler sees one use of each name here, and learns of any other as the program runs.
const SUM = process.argv[9] ?? "sum";
const rowsOf = (make = (index) => new Row(index)) =>
	Array.from({ length: LENGTH }, (_, index) => make(index));

function add(list) {
	for (let index = 0; index < list.length; index++) {
		const row = list[index];
		row.sum += row.value * 2;
	}
}
function addStrictly(list) {
	"use strict";
	for (let index = 0; index < list.length; index++) {
		const row = list[index];
		row.sum += row.value * 2;
	}
}
function addOfEach(list) {
	for (const row of list) {
		row.value -= 1;
		row.sum = row.value * 2;
	}
}
function addInCallback(list) {
	list.forEach((row, index) => {
		row.sum = index;
	});
}
function keep(list, value) {
	for (let index = 0; index < list.length; index++) list[index].last = value;
}
function addTo(total, list) {
	for (let index = 0; index < list.length; index++) {
		const row = list[index];
		total.sum += row.value * 2;
		row.sum = total.sum;
		row.value = total.value;
	}
}
function resize(list, values) {
	for (let index = 0; index < values.length; index++) list[index].length = values[index];
}

// A read or a store that met objects of two shapes keeps its loop from the fast version, so
// one process shows that version only the first state after its warm-up. STATE names it.
const { STATE } = process.env;
const WARM = "same class";
function runs(name) {
	if (STATE !== "names") return [undefined, WARM, name].includes(STATE) || name === WARM;
	if (name !== WARM) console.log(`state ${name}`);
	return false;
}

// A direct call may be replaced by the body, and the module has no room for all those loops.
const loops = [addTo, keep, resize];

const attempt = (run) => {
	try {
		run();
		return "ok";
	} catch (error) {
		return `${error.constructor.name} ${error.message.length > 0}`;
	}
};
const shown = (list) =>
	list
		.map((row) => (Object(row) === row ? `${row.sum}/${row.value}` : String(row)))
		.join(" ");
const report = (name, make) => {
	if (!runs(name)) return;
	console.log(name);
	for (const run of [add, addStrictly, addOfEach, addInCallback]) {
		const list = make();
		console.log(
			"",
			run.name,
			attempt(() => run(list)),
			shown(list),
		);
	}
};
const with_ = (value, at = 9) => {
	const list = rowsOf();
	list[at] = value;
	return list;
};

for (let round = 0; round < 3; round++) report(WARM, () => rowsOf());
report("none", () => []);
report("subclass", () => rowsOf((index) => new Wide(index)));
report("subclass among others", () => with_(new Wide(9)));
report("frozen", () => with_(Object.freeze(new Row(9))));
report("sealed", () => with_(Object.seal(new Row(9))));
report("read only", () =>
	with_(Object.defineProperty(new Row(9), SUM, { writable: false })),
);
report("accessor", () => {
	const row = new Row(9);
	let held = 100;
	return with_(
		Object.defineProperty(row, SUM, { get: () => held, set: (sum) => (held = sum * 2) }),
	);
});
report("no setter", () =>
	with_(Object.defineProperty(new Row(9), SUM, { get: () => 5 })),
);
report("inherited", () => with_(Object.create(new Row(9))));
report("inherited and read only", () => with_(Object.create(Object.freeze(new Row(9)))));
report("inherited setter", () => {
	const seen = [];
	const from = {
		value: 3,
		get sum() {
			return seen.length;
		},
		set sum(sum) {
			seen.push(sum);
		},
	};
	return with_(Object.create(from));
});
report("no such field", () => with_({ value: 4 }));
report("deleted field", () => {
	const row = new Row(9);
	delete row[SUM];
	return with_(row);
});
report("many fields", () =>
	with_(
		Object.assign(
			new Row(9),
			Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`p${at}`, at])),
		),
	),
);
report("null", () => with_(null));
report("number", () => with_(7));
report("text", () => with_("seven"));
report("hole", () => {
	const list = rowsOf();
	delete list[9];
	return list;
});
report("proxy", () => with_(new Proxy(new Row(9), {})));
report("array", () => with_(Object.assign([1, 2], new Row(9))));
report("function", () => with_(Object.assign(() => 1, new Row(9))));
report("text in a field", () => with_(new Row("x")));
report("bigint in a field", () => with_(Object.assign(new Row(9n), { sum: 1n })));
report("object in a field", () => with_(new Row({ valueOf: () => 3 })));

// The setter of one object changes those that the loop still has to come to.
report("changed on the way", () => {
	const list = rowsOf();
	Object.defineProperty(list[4], SUM, {
		get: () => 1,
		set() {
			Object.freeze(list[6]);
			delete list[7][SUM];
			Object.setPrototypeOf(list[8], null);
			list[8].added = 1;
			list[10] = new Wide(50);
			list.length = 11;
			list.push(new Row(60));
		},
	});
	return list;
});

// What inherits a field sees what is stored there.
const parents = rowsOf();
const children = parents.map((row) => Object.create(row));
const sums = (list) => {
	let total = 0;
	for (let index = 0; index < list.length; index++) total += list[index].sum;
	return total;
};
for (let round = 0; round < 4 && runs("inherits"); round++) {
	add(parents);
	console.log("inherits", sums(children), sums(parents));
}

// Two names for one object.
for (let round = 0; round < 3; round++) {
	const total = new Row(2);
	const list = rowsOf();
	list[3] = list[5] = total;
	loops[0](total, list);
	console.log("aliases", shown(list));
}

// Objects that lived for long get to hold a new one that nothing else holds.
const old = rowsOf();
for (let round = 0; round < 6; round++) {
	loops[1](old, { round });
	const others = rowsOf();
	console.log("holds", JSON.stringify(old.map((row) => row.last)), others.length);
}

const lists = Array.from({ length: 4 }, () => [1, 2, 3]);
for (let round = 0; round < 3; round++) {
	const lengths = [2, 3, 0, 1];
	const fields = [{ length: 3 }, { length: 3 }];
	console.log(
		"length",
		attempt(() => loops[2](fields, [1, 2])),
		attempt(() => loops[2](lists, lengths)),
		attempt(() => loops[2]([lists[0], { length: "x" }], [1, 2])),
		attempt(() => loops[2]([[1, 2]], [-1])),
		JSON.stringify(fields),
		JSON.stringify(lists),
	);
}

class Writer {
	constructor() {
		this.words = new Uint32Array(4);
		this.length = 0;
	}
}

function write(writer, values) {
	for (let i = 0; i < values.length; i++) writer.words[writer.length++] = values[i];
}

if (runs("length increment before element conversion")) {
	for (let round = 0; round < 3; round++) {
		const writer = new Writer();
		write(writer, [1, 2, 3]);
		console.log(writer.length, ...writer.words);
	}
	const writer = new Writer();
	const rejected = {
		valueOf() {
			console.log("length at conversion", writer.length);
			throw new RangeError();
		},
	};
	console.log(
		attempt(() => write(writer, [1, rejected, 3])),
		writer.length,
		...writer.words,
	);
}
