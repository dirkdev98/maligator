// Loops that call a small method of the objects of an array, or a function from before the
// loop, in every state that the fast version of such a loop has to notice.
class Root {}
class Counter extends Root {
	constructor(offset) {
		super();
		this.offset = offset;
	}
	add(value) {
		return value + this.offset;
	}
}
class Tagged extends Counter {
	constructor(offset) {
		super(offset);
		this.tag = "t";
	}
}
// The compiler sees one method of each name, and learns of any other as the program runs.
const ADD = process.argv[9] ?? "add";
const LENGTH = 24;
const counters = (make = (index) => new Counter(index)) =>
	Array.from({ length: LENGTH }, (_, index) => make(index));

function sum(list) {
	let total = 0;
	for (let index = 0; index < list.length; index++) total += list[index].add(index);
	return total;
}
function sumOf(list) {
	let total = 0;
	for (const item of list) total += item.add(1);
	return total;
}
function join(list) {
	let text = "";
	for (let index = 0; index < list.length; index++) text += list[index].add(index);
	return text;
}
function guarded(list) {
	const seen = [];
	let total = 0;
	for (let index = 0; index < list.length; index++) {
		try {
			total += list[index].add(index);
		} catch (error) {
			seen.push(index, error.constructor.name);
		}
	}
	return `${total} ${seen}`;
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

const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error.constructor.name}: ${error.message.length > 0}`;
	}
};
const report = (name, list) => {
	if (!runs(name)) return;
	console.log(
		name,
		attempt(() => sum(list)),
		attempt(() => sumOf(list)),
		attempt(() => join(list)),
		attempt(() => guarded(list)),
	);
};

for (let round = 0; round < 3; round++) report(WARM, counters());
report("none", []);
report(
	"subclass",
	counters((index) => new Tagged(index)),
);
report("subclass at the end", [...counters(), new Tagged(5), new Counter(6)]);

const with_ = (at, value) => {
	const list = counters();
	list[at] = value;
	return list;
};
report(
	"own method",
	with_(9, Object.assign(new Counter(9), { [ADD]: (value) => value * 2 })),
);
report(
	"own accessor",
	with_(9, Object.defineProperty(new Counter(9), ADD, { get: () => () => 7 })),
);
report(
	"another prototype",
	with_(9, Object.setPrototypeOf(new Counter(9), { [ADD]: () => 1000 })),
);
report("no prototype", with_(9, Object.setPrototypeOf(new Counter(9), null)));
report(
	"many properties",
	with_(
		9,
		Object.assign(
			new Counter(9),
			Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`p${at}`, at])),
		),
	),
);
const deleted = Object.assign(new Counter(9), { extra: 1 });
delete deleted.extra;
report("deleted property", with_(9, deleted));
const lacking = new Counter(9);
delete lacking.offset;
report("deleted field", with_(9, lacking));
report("frozen", with_(9, Object.freeze(new Counter(9))));
report("null", with_(9, null));
report("undefined", with_(9, undefined));
report("number", with_(9, 9));
const holes = counters();
delete holes[9];
report("hole", holes);
report("string field", with_(9, new Counter("x")));
report("object field", with_(9, new Counter({ valueOf: () => 3 })));
report("proxy", with_(9, new Proxy(new Counter(9), {})));

// The method goes while the loop runs, by a conversion that the loop does.
const original = Counter.prototype[ADD];
const replacing = new Counter({
	valueOf() {
		Counter.prototype[ADD] = (value) => value - 1;
		return 0;
	},
});
report("replaced by the first loop", with_(5, replacing));
report("replaced", counters());
Counter.prototype[ADD] = original;
report("put back", counters());
Counter.prototype[ADD] = undefined;
report("not a function", counters());
Counter.prototype[ADD] = original;
Object.defineProperty(Counter.prototype, ADD, {
	get: () => original,
	configurable: true,
});
report("accessor on the prototype", counters());
Object.defineProperty(Counter.prototype, ADD, { value: original, writable: true });
report("a value again", counters());
delete Counter.prototype[ADD];
Root.prototype[ADD] = () => 5;
report("on the root", counters());
delete Root.prototype[ADD];
report("nowhere", counters());
Counter.prototype[ADD] = original;
report("back", counters());

// Two methods of one name.
const AREA = process.argv[9] ?? "area";
class Plain {
	constructor(size) {
		this.size = size;
	}
	area() {
		return this.size;
	}
}
class Square extends Plain {
	[AREA]() {
		return this.size * this.size;
	}
}
function areas(list) {
	let total = 0;
	for (let index = 0; index < list.length; index++) total += list[index].area();
	return total;
}
const plain = Array.from({ length: LENGTH }, (_, index) => new Plain(index));
const squares = Array.from({ length: LENGTH }, (_, index) => new Square(index));
for (let round = 0; round < 3; round++)
	console.log(
		"overrides",
		areas(plain),
		areas(squares),
		areas([...plain, ...squares, ...plain]),
	);

// A method that reads a variable of the module.
let kinds = { word: 1 };
class Token {
	constructor(kind) {
		this.kind = kind;
	}
	isWord() {
		return this.kind === kinds.word;
	}
}
function countWords(tokens) {
	let count = 0;
	for (let index = 0; index < tokens.length; index++) if (tokens[index].isWord()) count++;
	return count;
}
const tokens = Array.from({ length: LENGTH }, (_, index) => new Token(index % 3));
for (const word of [1, 1, 2, 5]) {
	kinds = { word };
	console.log("words", countWords(tokens));
}

// A receiver from before the loop, whose fields count up between the entries.
class Scale {
	constructor(factor, base) {
		this.factor = factor;
		this.base = base;
	}
	of(value) {
		return value * this.factor + this.base;
	}
}
function scaled(list, scale) {
	let total = 0;
	for (let index = 0; index < list.length; index++) total += scale.of(list[index]);
	return total;
}
const numbers = Array.from({ length: LENGTH }, (_, index) => index / 2);
const scale = new Scale(2, 0);
for (let round = 0; round < 5; round++) {
	scale.base += 1;
	console.log("one receiver", scaled(numbers, scale));
}
console.log(
	"other shape",
	scaled(numbers, { [process.argv[9] ?? "of"]: (value) => value }),
);
console.log(
	"text",
	scaled([1, "2", 3], scale),
	attempt(() => scaled([1, 2n], scale)),
);

// A function that is read before the loop, and replaced between the entries.
const WEIGH = process.argv[9] ?? "weigh";
const scales = { weigh: (value, index) => value * 2 + index };
function weighed(list) {
	const { weigh } = scales;
	let total = 0;
	for (let index = 0; index < list.length; index++) total += weigh(list[index], index);
	return total;
}
for (let round = 0; round < 3; round++) console.log("callback", weighed(numbers));
console.log("callback on text", weighed(["a", 1, null, undefined]));
const { weigh } = scales;
for (const other of [(value) => value + 1, weigh, { valueOf: weigh }, weigh]) {
	scales[WEIGH] = other;
	console.log(
		"another callback",
		attempt(() => weighed(numbers)),
		attempt(() => weighed([])),
	);
}
