// Classes defined in the function that calls their members in a loop. The members read
// and write the defining function's own `let` bindings, so an inlined copy is correct
// only while the called closure still belongs to the current activation.
const lines = [];
const show = (label, value) => lines.push(label + ": " + String(value));

function counters(rounds) {
	let reads = 0;
	let total = 0;
	let steps = 0;
	class Counter {
		get value() {
			reads++;
			return total;
		}
		add(n) {
			total += n;
			return total;
		}
		static step(n) {
			steps += n;
			return steps;
		}
	}
	const counter = new Counter();
	let acc = 0;
	for (let i = 0; i < rounds; i++) {
		acc = (acc + counter.value) | 0;
		counter.add(i & 3);
		Counter.step(1);
		if (i === rounds >> 1) total -= 0.5;
	}
	return [acc, reads, total, steps].join("/");
}
show("counters", counters(1000));

// Replacing members on the prototype, the instance and the constructor mid-loop.
function replacements() {
	let total = 0;
	let log = "";
	class Box {
		get size() {
			return total;
		}
		grow(n) {
			total += n;
			return total;
		}
		static tag(n) {
			log += "s" + n;
			return log.length;
		}
	}
	const box = new Box();
	for (let i = 0; i < 12; i++) {
		if (i === 3)
			Box.prototype.grow = function (n) {
				total -= n;
				return -total;
			};
		if (i === 5)
			box.grow = (n) => {
				log += "own" + n;
				return 0;
			};
		if (i === 6) delete box.grow;
		if (i === 7)
			Object.defineProperty(Box.prototype, "size", {
				get() {
					return "redefined";
				},
			});
		if (i === 8)
			Box.tag = (n) => {
				log += "t" + n;
				return 1;
			};
		if (i === 9) Object.defineProperty(box, "size", { value: "own", configurable: true });
		if (i === 10) Box.prototype.grow = 42;
		let grown;
		try {
			grown = box.grow(i);
		} catch (error) {
			grown = error.constructor.name;
		}
		log += "|" + String(box.size) + ":" + grown + ":" + Box.tag(i);
	}
	return log + " total=" + total;
}
show("replacements", replacements());

// A closure of another activation reads and writes that activation's bindings.
function activations(depth, foreign) {
	let total = depth * 100;
	class Acc {
		bump(n) {
			total += n;
			return total;
		}
		static peek() {
			return total;
		}
	}
	const acc = new Acc();
	const inner = depth > 0 ? activations(depth - 1, acc) : undefined;
	let out = "";
	for (let i = 0; i < 6; i++) {
		if (i === 2 && foreign !== undefined)
			Acc.prototype.bump = Object.getPrototypeOf(foreign).bump;
		if (i === 4 && inner !== undefined) Acc.peek = inner.peek;
		out += acc.bump(1) + "," + Acc.peek() + ";";
	}
	return {
		acc,
		peek: Acc.peek,
		text: (inner?.text ?? "") + out + " total=" + total + " ",
	};
}
show("activations", activations(1).text);

// `super`, private fields and a throwing member inside the inlined copies.
function inherited(rounds) {
	let hits = 0;
	let errors = 0;
	class Base {
		describe(n) {
			hits += n;
			return "base" + n;
		}
		static count() {
			return hits;
		}
	}
	class Derived extends Base {
		#seen = 0;
		describe(n) {
			this.#seen += n;
			if (n === 7) throw new RangeError("seven");
			return super.describe(n) + "/" + this.#seen;
		}
		get seen() {
			hits++;
			return this.#seen;
		}
		static count() {
			return super.count() * 2;
		}
	}
	const item = new Derived();
	let text = "";
	for (let i = 0; i < rounds; i++) {
		try {
			text += item.describe(i % 9) + " ";
		} catch (error) {
			errors++;
			text += error.name + " ";
		}
		text += item.seen + ":" + Derived.count() + " ";
	}
	try {
		Derived.prototype.describe.call({}, 1);
	} catch (error) {
		text += error.constructor.name;
	}
	return text + " hits=" + hits + " errors=" + errors;
}
show("inherited", inherited(20));

// A class per loop iteration captures that iteration's binding.
function perIteration() {
	const made = [];
	let out = "";
	for (let i = 0; i < 4; i++) {
		let local = i * 10;
		class Cell {
			bump() {
				return ++local;
			}
		}
		const cell = new Cell();
		made.push(cell);
		for (let j = 0; j < 3; j++) out += cell.bump() + ",";
		out += made[0].bump() + ";";
	}
	return out;
}
show("per iteration", perIteration());

// Heap values flowing through captured bindings across collections.
function heapValues(rounds) {
	let list = [];
	let last = null;
	class Store {
		put(n) {
			last = { n, text: "v" + n };
			list.push(last);
			if (list.length > 64) list = list.slice(32);
			return list.length;
		}
		get latest() {
			return last;
		}
	}
	const store = new Store();
	let sum = 0;
	for (let i = 0; i < rounds; i++) {
		store.put(i);
		sum = (sum + store.latest.n + store.latest.text.length) | 0;
	}
	return sum + "/" + list.length + "/" + last.text;
}
show("heap values", heapValues(20000));

console.log(lines.join("\n"));
