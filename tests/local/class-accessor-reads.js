"use strict";

// Class accessors whose callers stay generic calls: receivers come out of arrays, so
// only the class cells know their layouts. Each miss case below must give the same
// result as the call.

const DEAD = -8;

class Store {
	#retired = false;
	#opcodes;
	#names;
	#meta;
	constructor(opcodes, names, meta = { kinds: ["read", "write", "jump"] }) {
		this.#opcodes = opcodes;
		this.#names = names;
		this.#meta = meta;
	}
	retire() {
		this.#retired = true;
	}
	#throwRetired() {
		throw new Error("retired store");
	}
	opcode(id) {
		if (this.#retired) this.#throwRetired();
		return this.#opcodes[id] ?? DEAD;
	}
	opcodeName(id) {
		if (this.#retired) this.#throwRetired();
		const opcode = this.#opcodes[id] ?? -8;
		if (opcode === -8) throw new Error(`unknown instruction ${id}`);
		if (opcode < 0) throw new Error(`not an operation ${id}`);
		return this.#names[opcode] ?? this.describe(opcode);
	}
	describe(opcode) {
		return `op${opcode}`;
	}
	// Too large for Core to inline, so methods call it; accessor reads splice its checks.
	#require(id) {
		if (this.#retired) this.#throwRetired();
		const opcode = this.#opcodes[id] ?? -8;
		if (opcode === -8)
			throw new Error(
				`unknown instruction ${id} (${typeof id}, ${String(id).length}, ${id * 2}, ${id + 1}, ${id - 1}, ${id / 2}, ${id % 3}) in a store of ${this.#opcodes.length} opcodes and ${this.#names.length} names`,
			);
		return opcode;
	}
	checked(id) {
		const opcode = this.#require(id);
		if (opcode < 0) throw new Error(`not an operation ${id}`);
		return opcode;
	}
	nameAt(id) {
		this.#require(id);
		return this.#names[id] ?? "?";
	}
	kind(id) {
		if (this.#retired) this.#throwRetired();
		const opcode = this.#opcodes[id] ?? -8;
		if (opcode === -8) throw new Error(`unknown instruction ${id}`);
		return this.#meta.kinds[opcode] ?? "none";
	}
}

class Kernel {
	#columns;
	constructor(columns) {
		this.#columns = columns;
	}
	block(index) {
		return this.#columns.block[index] ?? -1;
	}
	operand(index) {
		return this.#columns.operands[index];
	}
}

const outcome = (run) => {
	try {
		return String(run());
	} catch (error) {
		return error instanceof TypeError ? "TypeError" : `Error: ${error.message}`;
	}
};

function opcodeNames(stores, which, ids) {
	const names = [];
	for (const id of ids) names.push(outcome(() => stores[which].opcodeName(id)));
	return names.join(",");
}

function opcodes(stores, which, ids) {
	const values = [];
	for (const id of ids) values.push(outcome(() => stores[which].opcode(id)));
	return values.join(",");
}

function kinds(stores, which, ids) {
	const values = [];
	for (const id of ids) values.push(outcome(() => stores[which].kind(id)));
	return values.join(",");
}

function helped(stores, which, ids) {
	const values = [];
	for (const id of ids)
		values.push(
			`${outcome(() => stores[which].checked(id))}/${outcome(() => stores[which].nameAt(id))}`,
		);
	return values.join(",");
}

function kernelReads(kernels, which, indices) {
	const values = [];
	for (const index of indices)
		values.push(
			`${outcome(() => kernels[which].block(index))}/${outcome(() => kernels[which].operand(index))}`,
		);
	return values.join(",");
}

// Loops get guarded inlining from Core; a large caller without loops keeps generic
// calls, which is where accessor reads replace them.
function hotStep(store, kernel, id) {
	const first = store.opcode(id);
	const second = store.opcode((id + 1) % 3);
	const name = store.opcodeName(id);
	const other = store.opcodeName((id + 2) % 3);
	const block = kernel.block(id);
	const next = kernel.block((id + 1) % 3);
	const operand = kernel.operand(id);
	const last = kernel.operand((id + 2) % 3);
	const kind = store.kind(id);
	const checked = store.checked(id) + store.nameAt(id).length;
	const label = `${name}:${other}:${first}:${second}:${kind}`;
	const weight =
		label.length * 3 + (label.charCodeAt(0) & 7) + (label.includes("call") ? 11 : 5);
	const span =
		(block - next) * (operand - last) + (block ^ operand) + ((next | last) >>> 1);
	const mixed = (weight * 31 + span) % 1000003;
	return mixed + first + second + block + next + operand + last + checked;
}

function hotSum(stores, kernels, rounds) {
	let sum = 0;
	for (let round = 0; round < rounds; round++)
		sum = (sum + hotStep(stores[round & 1], kernels[round & 1], round % 3)) % 1000000007;
	return sum;
}

const names = ["load", "store", "call"];
// Index 3 holds -3, which fails the `opcode < 0` validation.
const stores = [new Store([0, 1, 2, -3, 1], names), new Store([2, 1, 0, -3, 0], names)];
const kernels = [
	new Kernel({ block: [10, 11, 12, 13], operands: [20, 21, 22, 23] }),
	new Kernel({ block: [30, 31, 32, 33], operands: [40, 41, 42, 43] }),
];

console.log("hot", hotSum(stores, kernels, 20000));
console.log("names", opcodeNames(stores, 0, [0, 1, 2, 3, 4, 99, -1, 1.5, "1"]));
console.log("opcodes", opcodes(stores, 0, [0, 1, 2, 3, 99, -1, 1.5, "2", NaN]));
console.log("kinds", kinds(stores, 0, [0, 1, 2, 3, 4, 99, -1]));
console.log("helped", helped(stores, 0, [0, 1, 2, 3, 4, 99, -1, 1.5]));

// Named reads through holders the site's cache row did not record: another shape, an
// inherited property, a getter and a missing property, each alternating with the
// first shape so the row keeps missing.
const metas = [
	{ extra: 1, kinds: ["x", "y"] },
	Object.create({ kinds: ["inherited"] }),
	{
		get kinds() {
			return ["getter"];
		},
	},
	{},
];
for (const [index, meta] of metas.entries()) {
	const pair = [new Store([0, 1], names, meta), stores[0]];
	const seen = [];
	for (let round = 0; round < 4; round++) seen.push(kinds(pair, round & 1, [0, 1]));
	console.log(`meta ${index}`, seen.join(" "));
}

// A hole and a missing name take the call, which applies `??` and `describe`.
const holey = [0, 1, , 2];
const sparseNames = ["load", , "call"];
stores.push(new Store(holey, sparseNames));
console.log("holes", opcodeNames(stores, 2, [0, 1, 2, 3]), opcodes(stores, 2, [2]));

// Doubles take the compares' double path: a computed -8 is DEAD, -0.5 fails `< 0`, -0
// names element 0, and NaN and 0.25 have no name, so their calls run `describe`.
const halves = [1, -1, -16, 0.5, NaN, -0].map((value) => value / 2);
stores.push(new Store(halves, names));
console.log(
	"doubles",
	opcodeNames(stores, 3, [0, 1, 2, 3, 4, 5]),
	opcodes(stores, 3, [0, 1, 2, 3, 4, 5]),
);

// A receiver with another shape, a subclass with and without an override, a foreign
// receiver of the same callee, and an object owning the method name as data.
const reshaped = new Store([1, 0], names);
reshaped.extra = true;
class Plain extends Store {}
class Override extends Store {
	opcodeName(id) {
		return `override:${super.opcodeName(id)}`;
	}
	opcode(id) {
		return 100 + super.opcode(id);
	}
}
const others = [
	reshaped,
	new Plain([2, 2], names),
	new Override([1, 2], names),
	Object.create(Store.prototype),
	{ opcode: (id) => `own ${id}`, opcodeName: (id) => `own name ${id}` },
];
for (let which = 0; which < others.length; which++)
	console.log(
		`other ${which}`,
		opcodeNames(others, which, [0, 1]),
		opcodes(others, which, [0, 1]),
	);

// Kernels: holes and out-of-range indices, a non-array column, and columns whose shape
// differs from the first ones the named read cached.
kernels.push(new Kernel({ operands: [5, , 7], block: [1, , 3] }));
kernels.push(new Kernel({ block: "abc", operands: new Int32Array([9, 8, 7]) }));
kernels.push(new Kernel({ block: [50], operands: [60], extra: 1 }));
for (let which = 0; which < kernels.length; which++)
	console.log(`kernel ${which}`, kernelReads(kernels, which, [0, 1, 2, 5, -1]));

// A retired store fails its guard and throws from the call.
stores[1].retire();
console.log(
	"retired",
	opcodeNames(stores, 1, [0]),
	opcodes(stores, 1, [0]),
	helped(stores, 1, [0]),
);

// Reassigning a method on the prototype makes every site call the new one.
Store.prototype.opcode = function (id) {
	return `reassigned ${id}`;
};
Kernel.prototype.block = function (index) {
	return `block ${index}`;
};
console.log("reassigned", opcodes(stores, 0, [0, 1]), kernelReads(kernels, 0, [0]));
console.log(
	"hot again",
	outcome(() => hotSum(stores, kernels, 2)),
);

class BaseGauge {
	get value() {
		return this.reading;
	}
}
class Gauge extends BaseGauge {
	get value() {
		return super.value;
	}
}
const gauge = new Gauge();
gauge.reading = 3;
const readGauge = Object.getOwnPropertyDescriptor(Gauge.prototype, "value").get;
console.log("gauge", gauge.value, readGauge.call({ reading: 7 }));
Object.defineProperty(BaseGauge.prototype, "value", { configurable: true, value: 11 });
console.log("data", gauge.value);
Object.defineProperty(BaseGauge.prototype, "value", {
	get() {
		throw new RangeError();
	},
	configurable: true,
});
console.log(
	"throwing getter",
	outcome(() => gauge.value),
);
delete BaseGauge.prototype.value;
console.log("deleted", gauge.value);

const replacement = {
	get other() {
		return -1;
	},
	get value() {
		return this.reading + 1;
	},
};
Object.setPrototypeOf(Gauge.prototype, replacement);
console.log("reparented", gauge.value, readGauge.call({ reading: 11 }));
delete replacement.value;
Object.defineProperty(replacement, "value", {
	set(v) {
		this.reading = v;
	},
});
console.log("setter only", gauge.value);

const readings = { value: 13 };
const middle = Object.create(readings);
Object.setPrototypeOf(Gauge.prototype, middle);
console.log("inherited", gauge.value);
readings.value = 17;
console.log("updated holder", gauge.value);
Object.defineProperty(middle, "value", {
	configurable: true,
	get() {
		delete middle.value;
		return this.reading;
	},
});
console.log("self-deleting getter", readGauge.call({ reading: 19 }), gauge.value);
Object.setPrototypeOf(
	middle,
	new Proxy(
		{},
		{
			get(target, key, receiver) {
				return receiver.reading + String(key).length;
			},
		},
	),
);
console.log("inherited trap", readGauge.call({ reading: 23 }));
