function check(condition, message) {
	if (!condition) throw new Error(`FAIL ${message}`);
}

class Columns {
	#opcodes;
	#counts;
	static #created = 0;

	constructor(opcodes, counts) {
		this.#opcodes = opcodes;
		this.#counts = counts;
		Columns.#created++;
	}

	opcode(index) {
		return this.#opcodes[index];
	}

	count(index) {
		return this.#counts[index] ?? 0;
	}

	get #width() {
		return this.#opcodes.length;
	}

	#scaled(index) {
		return this.opcode(index) * this.#width;
	}

	scaled(index) {
		return this.#scaled(index);
	}

	static created() {
		return Columns.#created;
	}

	static owns(value) {
		return #opcodes in value;
	}
}

class Store {
	constructor(columns) {
		this.columns = columns;
	}
}

function scan(store, length) {
	let total = 0;
	for (let index = 0; index < length; index++)
		total = (total + store.columns.opcode(index) * store.columns.count(index)) | 0;
	return total;
}

const opcodes = [];
const counts = [];
for (let index = 0; index < 64; index++) {
	opcodes.push(index % 7);
	counts.push(index % 3);
}
const store = new Store(new Columns(opcodes, counts));
let reference = 0;
for (let index = 0; index < 64; index++)
	reference = (reference + opcodes[index] * counts[index]) | 0;
for (let round = 0; round < 50; round++)
	check(scan(store, 64) === reference, "inlined private accessors");
check(store.columns.count(99) === 0, "nullish default");
check(store.columns.scaled(3) === 3 * 64, "private method and getter");
check(Columns.owns(store.columns) && !Columns.owns({}), "brand check");
check(Columns.created() === 1, "static private field");

class Impostor {
	#opcodes = [42];
	opcode(index) {
		return this.#opcodes[index];
	}
	count() {
		return 2;
	}
}
check(scan(new Store(new Impostor()), 1) === 84, "a same-named method on another class");
let threw = false;
try {
	Columns.prototype.opcode.call(new Impostor(), 0);
} catch (error) {
	threw = error instanceof TypeError;
}
check(threw, "foreign receiver fails the brand");

function makeBrand(mark) {
	return class {
		#mark = mark;
		static read(value) {
			return #mark in value ? value.#mark : -1;
		}
	};
}
const brands = [];
for (let round = 0; round < 3; round++) brands.push(makeBrand(round));
const first = new brands[0]();
check(brands[0].read(first) === 0, "a factory class reads its own instance");
check(brands[1].read(first) === -1, "each factory evaluation mints its own names");

class Base {
	#value = "base";
	baseValue() {
		return this.#value;
	}
}
class Derived extends Base {
	#value = "derived";
	derivedValue() {
		return this.#value;
	}
	nested() {
		const outer = this;
		return new (class {
			read() {
				return outer.#value;
			}
		})().read();
	}
}
const derived = new Derived();
check(derived.baseValue() === "base", "inherited private field");
check(derived.derivedValue() === "derived", "shadowing private field");
check(derived.nested() === "derived", "nested class reads the outer private");

const throwsType = (body) => {
	try {
		body();
	} catch (error) {
		return error instanceof TypeError;
	}
	return false;
};

class Returned {
	constructor(object) {
		return object;
	}
}
class Methods extends Returned {
	#kept = 2;
	#sum(by) {
		return this.#kept + by;
	}
	get #twice() {
		return this.#kept * 2;
	}
	set #twice(value) {
		this.#kept = value / 2;
	}
	get #reads() {
		return "read";
	}
	set #writes(value) {
		this.#kept = value;
	}
	static #count() {
		return this.name.length;
	}
	static use(object) {
		object.#twice += 6;
		object.#writes = object.#kept + 1;
		return `${object.#sum(1)} ${object.#twice} ${object.#reads}`;
	}
	static owns(object) {
		return [#sum in object, #twice in object, #count in object].join();
	}
	static sum(object) {
		return object.#sum(1);
	}
	static twice(object) {
		return object.#twice;
	}
	static setTwice(object) {
		object.#twice = 1;
	}
	static setSum(object) {
		object.#sum = 1;
	}
	static setReads(object) {
		object.#reads = 1;
	}
	static getWrites(object) {
		return object.#writes;
	}
	static count(object) {
		return object.#count();
	}
}
const adopted = Object.freeze({ kept: 9 });
new Methods(adopted);
check(
	Methods.use(adopted) === "7 12 read",
	"private methods of an object that a constructor returned",
);
check(
	Methods.owns(adopted) === "true,true,false",
	"an instance has no static private method",
);
check(
	Methods.owns(Methods) === "false,false,true",
	"a class has no private instance method",
);
check(Methods.count(Methods) === 7, "static private method");
check(
	throwsType(() => new Methods(adopted)),
	"a private method can't be added twice",
);
for (const use of [Methods.sum, Methods.twice, Methods.setTwice]) {
	for (const other of [
		{},
		Methods,
		Object.create(adopted),
		new Proxy(adopted, {}),
		null,
		1,
	])
		check(
			throwsType(() => use(other)),
			"a private method needs an instance",
		);
}
for (const use of [Methods.setSum, Methods.setReads, Methods.getWrites, Methods.count])
	check(
		throwsType(() => use(adopted)),
		"a private method that can't be used that way",
	);
check(
	throwsType(() => Methods.count(class extends Methods {})),
	"a subclass has no static brand",
);

const makeMethods = () =>
	class {
		#own() {
			return 1;
		}
		static call(object) {
			return object.#own();
		}
	};
const [Left, Right] = [makeMethods(), makeMethods()];
check(
	Left.call(new Left()) + Right.call(new Right()) === 2,
	"each evaluation has its methods",
);
check(
	throwsType(() => Left.call(new Right())),
	"a private method of another evaluation",
);

let early;
class Keyed {
	#method() {
		return "method";
	}
	get #getter() {
		return "getter";
	}
	static [((early = (object) => object.#method() + object.#getter), "key")] = throwsType(
		() => early({}),
	);
}
check(
	early(new Keyed()) === "methodgetter",
	"a closure of a computed key uses later methods",
);
check(Keyed.key, "a closure of a computed key checks its receiver");

let halfway;
class Halfway {
	#method() {
		return "ready";
	}
	field = this.stop();
	stop() {
		halfway = this;
		throw new RangeError(this.#method());
	}
	static call(object) {
		return object.#method();
	}
}
try {
	new Halfway();
} catch (error) {
	check(error.message === "ready", "private methods precede the first field");
}
check(
	Halfway.call(halfway) === "ready",
	"an object whose constructor threw keeps its methods",
);

console.log("module-private-classes PASS");
