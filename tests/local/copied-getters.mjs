class Base {
	get kind() {
		return "base";
	}
	get next() {
		return this.x + 1;
	}
}

class Point extends Base {
	#hidden;
	constructor(x, y) {
		super();
		this.x = x;
		this.y = y;
		this.#hidden = x * 10;
	}
	get kind() {
		return `point ${this.x}`;
	}
	get sum() {
		return this.x + this.y;
	}
	get twice() {
		return this.sum + this.sum;
	}
	get hidden() {
		return this.#hidden;
	}
	get self() {
		return this;
	}
	get checked() {
		if (this.x < 0) throw new RangeError(`negative ${this.x}`);
		return this.x;
	}
	get base() {
		return super.kind;
	}
	static get zero() {
		return new Point(0, 0);
	}
}

const sums = (list) => {
	let total = 0;
	for (const each of list) total += each.sum;
	return total;
};
const twices = (list) => list.map((each) => each.twice).join();
const kinds = (list) => {
	const seen = [];
	for (const each of list) seen.push(each.kind);
	return seen.join();
};
const attempt = (read) => {
	try {
		return String(read());
	} catch (error) {
		return `${error.constructor.name}: ${error.message}`;
	}
};
const points = (count) =>
	Array.from({ length: count }, (_, index) => new Point(index, 2));

const cases = {
	"the fields of each receiver"() {
		const list = points(50);
		for (let round = 0; round < 20; round++) sums(list);
		return [sums(list), twices(list.slice(0, 4)), kinds(list.slice(0, 3))];
	},
	"the getter of the receiver's own class"() {
		const list = [new Base(), new Point(1, 1), new Base(), new Point(2, 1)];
		return [kinds(list), kinds(list), list.map((each) => each.next).join()];
	},
	"a field with the getter's name"() {
		const list = [
			new Point(1, 2),
			{ sum: 10 },
			new Point(3, 4),
			Object.create({ sum: 20 }),
		];
		return [sums(list), sums(list)];
	},
	"a getter that is replaced"() {
		const list = points(5);
		const before = sums(list);
		Object.defineProperty(Point.prototype, "sum", { configurable: true, get: () => 1 });
		const replaced = [sums(list), twices(list)];
		Object.defineProperty(Point.prototype, "sum", { configurable: true, value: 7 });
		return [before, ...replaced, sums(list), twices(list)];
	},
	"a getter that is deleted"() {
		const list = points(5);
		const before = sums(list);
		delete Point.prototype.sum;
		const missing = sums(list);
		Object.defineProperty(Base.prototype, "sum", { configurable: true, value: 3 });
		return [before, missing, sums(list)];
	},
	"a receiver that gets the property itself"() {
		const list = points(3);
		sums(list);
		Object.defineProperty(list[1], "sum", { value: 100 });
		return [sums(list), twices(list)];
	},
	"a changed prototype"() {
		const list = points(3);
		sums(list);
		Object.setPrototypeOf(list[0], { sum: 50 });
		Object.setPrototypeOf(list[1], null);
		return [sums(list), attempt(() => sums([list[2]]))];
	},
	"a prototype that changes during the read"() {
		class Fickle {
			get value() {
				const { answer } = this;
				Object.setPrototypeOf(this, { value: "changed" });
				return answer;
			}
			answer = "first";
		}
		const read = (each) => `${each.value} ${each.value}`;
		return [new Fickle(), new Fickle()].map(read);
	},
	"an exception of the getter"() {
		const list = [new Point(1, 0), new Point(-1, 0), new Point(2, 0)];
		const read = (each) => {
			let state = "before";
			try {
				state = each.checked;
				state = `${state} after`;
			} catch (error) {
				return `${state}, ${error.message}`;
			}
			return state;
		};
		return [...list.map(read), attempt(() => list[1].checked)];
	},
	"receivers without the private field"() {
		const read = (each) => each.hidden;
		const other = Object.create(Point.prototype);
		return [new Point(3, 0), new Point(4, 0), other].map((each) =>
			attempt(() => read(each)),
		);
	},
	"primitive, null and undefined receivers"() {
		Object.defineProperty(String.prototype, "sum", {
			configurable: true,
			get() {
				return typeof this;
			},
		});
		const read = (each) => each.sum;
		read(new Point(1, 1));
		return ["text", 5, true, null, undefined, 1n, Symbol("s")].map((each) =>
			attempt(() => read(each)),
		);
	},
	"proxies and objects behind them"() {
		const seen = [];
		const proxy = new Proxy(new Point(3, 4), {
			get(target, key, receiver) {
				seen.push(String(key));
				return Reflect.get(target, key, receiver);
			},
		});
		return [sums([new Point(1, 1), proxy, Object.create(proxy)]), seen.join()];
	},
	"getters that return the receiver, a new object and super's value"() {
		const point = new Point(5, 6);
		return [point.self.self.sum, Point.zero.x, Point.zero !== Point.zero, point.base];
	},
	"a setter next to the getter"() {
		class Cell {
			#value = 0;
			reads = 0;
			get value() {
				this.reads++;
				return this.#value;
			}
			set value(next) {
				this.#value = next * 2;
			}
		}
		const cell = new Cell();
		for (let round = 0; round < 5; round++) cell.value += 1;
		const old = cell.value++;
		return [cell.value, old, cell.reads];
	},
	"getters in generators and async functions"() {
		function* walk(list) {
			for (const each of list) {
				yield each.sum;
				yield each.twice;
			}
		}
		const list = points(4);
		const gathered = (async () => {
			let total = 0;
			for (const each of list) total += each.sum + (await each.twice);
			return total;
		})();
		return Promise.all([[...walk(list)].join(), gathered]);
	},
	"a callee that a getter answers"() {
		class Table {
			calls = 0;
			get lookup() {
				this.calls++;
				return this.calls % 2 ? (key) => `odd ${key}` : undefined;
			}
		}
		const table = new Table();
		const read = (each, key) => each.lookup(key);
		return [1, 2, 3].map((key) => attempt(() => read(table, key)));
	},
	"results that stay alive over a collection"() {
		class Name {
			constructor(first, last) {
				this.first = first;
				this.last = last;
			}
			get full() {
				return [this.first, this.last, { length: this.first.length }];
			}
		}
		const kept = [];
		for (let index = 0; index < 200; index++)
			kept.push(new Name(`f${index}`, `l${index}`).full);
		return [kept.length, kept[7].slice(0, 2).join(), kept[150][2].length];
	},
};

const selected = process.env.COPIED_GETTERS_CASE;
if (selected === "list") console.log(JSON.stringify(Object.keys(cases)));
else console.log(JSON.stringify(await cases[selected]()));
