// Reads of objects that closures share, whose sites keep the object and what it has.
import { EventEmitter } from "node:events";

const WARM = 12;
function warm(read) {
	for (let i = 0; i < WARM; i++) read();
	return read();
}

const settings = { mode: "plain", describe: () => "first" };
const readSettings = () => `${settings.mode} ${settings.describe()} ${settings.extra}`;

const cases = {
	"an object of the module that other functions change"() {
		const seen = [warm(readSettings)];
		settings.mode = "changed";
		settings.describe = () => "second";
		seen.push(warm(readSettings));
		settings.extra = 1;
		seen.push(warm(readSettings));
		delete settings.extra;
		seen.push(readSettings());
		return seen;
	},
	"a name that nothing has until a prototype or the object gets it"() {
		const top = {};
		const holder = Object.create(top);
		const bare = Object.create(null);
		const read = () => `${holder.late} ${bare.late}`;
		const seen = [warm(read)];
		top.late = 1;
		seen.push(warm(read));
		delete top.late;
		seen.push(warm(read));
		holder.late = 2;
		bare.late = 3;
		seen.push(warm(read));
		return seen;
	},
	"a variable that closures read before it is set"() {
		const read = () => late.value;
		const seen = [];
		try {
			read();
		} catch (error) {
			seen.push(error.constructor.name);
		}
		const late = { value: 1 };
		seen.push(warm(read));
		late.value = 2;
		seen.push(read());
		return seen;
	},
	"a field that changes, goes and comes back"() {
		const table = { count: 1, name: "first" };
		const read = () => `${table.count} ${table.name}`;
		const seen = [warm(read)];
		table.count = 5;
		seen.push(read());
		delete table.name;
		seen.push(read());
		table.name = "again";
		seen.push(warm(read));
		return seen;
	},
	"a field that becomes an accessor and data again"() {
		const table = { count: 1 };
		const read = () => table.count;
		const seen = [warm(read)];
		let calls = 0;
		Object.defineProperty(table, "count", { get: () => ++calls, configurable: true });
		seen.push(read(), read());
		Object.defineProperty(table, "count", { value: 3, writable: false });
		seen.push(warm(read));
		Object.freeze(table);
		seen.push(read());
		return seen;
	},
	"getters of a prototype"() {
		const level = Object.create({}, { depth: { value: 1, writable: true } });
		const answer = (prefix) =>
			Object.defineProperty(Object.getPrototypeOf(level), "name", {
				configurable: true,
				get() {
					return `${prefix} ${this.depth}`;
				},
			});
		const read = () => level.name;
		const seen = [];
		answer("first");
		seen.push(warm(read));
		level.depth = 2;
		seen.push(read());
		answer("second");
		seen.push(warm(read));
		Object.defineProperty(level, "name", { value: "own" });
		seen.push(warm(read));
		return seen;
	},
	"a method that is replaced behind a call of the known one"() {
		const table = {
			step: 2,
			next(value) {
				return value + this.step;
			},
		};
		const call = (value) => table.next(value);
		const seen = [warm(() => call(1))];
		table.next = (value) => value * 100;
		seen.push(call(1));
		table.next = "no function";
		try {
			call(1);
		} catch (error) {
			seen.push(error.constructor.name);
		}
		return seen;
	},
	"what each object of a prototype chain does to a read"() {
		const top = { mark: () => 1 };
		const middle = Object.create(top);
		const leaf = Object.create(middle);
		const read = () => leaf.mark();
		const seen = [warm(read)];
		middle.mark = () => 2;
		seen.push(warm(read));
		delete middle.mark;
		seen.push(warm(read));
		top.mark = () => 3;
		seen.push(warm(read));
		Object.setPrototypeOf(middle, { mark: () => 4 });
		seen.push(warm(read));
		Object.setPrototypeOf(leaf, { mark: () => 5 });
		seen.push(warm(read));
		leaf.mark = () => 6;
		seen.push(read());
		return seen;
	},
	"statics of a class and of the one that extends it"() {
		class Base {
			static size = 1;
			static read() {
				return Base.size;
			}
		}
		class Derived extends Base {}
		const read = () => Base.size * 100 + Base.read() * 10 + Derived.size;
		const seen = [warm(read)];
		Base.size = 4;
		seen.push(warm(read));
		Derived.size = 2;
		seen.push(read());
		return seen;
	},
	"stores through another name around the first read"() {
		const state = { count: 0, step: 1 };
		const twice = (alias) => {
			alias.count = 1;
			const before = state.count;
			alias.count = 2;
			return before * 10 + state.count;
		};
		const loop = (alias) => {
			let total = 0;
			for (let i = 0; i < 10; i++) {
				alias.count += i;
				total = total * 3 + state.count + state.step;
				alias.count++;
			}
			return total;
		};
		return [twice(state), twice(state), loop(state), loop(state), state.count];
	},
	"fields of an instance that its own closures read"() {
		class Counter {
			constructor() {
				this.count = 0;
				this.step = 3;
				const self = this;
				this.read = () => self.count;
				this.bump = () => {
					this.count++;
					const before = self.count;
					this.count++;
					return before * 100 + self.count;
				};
			}
			run() {
				let total = 0;
				for (let i = 0; i < 6; i++) {
					this.count += this.step;
					total = total * 2 + this.read();
				}
				return total;
			}
		}
		const counter = new Counter();
		return [counter.run(), counter.bump(), counter.bump(), counter.run(), counter.read()];
	},
	"another object at each read of one site"() {
		const readers = Array.from({ length: 20 }, (_, id) => {
			const own = { id, twice: () => id * 2 };
			return () => own.id + own.twice();
		});
		let total = 0;
		for (let i = 0; i < WARM; i++) for (const read of readers) total += read();
		return [total];
	},
	"objects that die and leave their cells to others"() {
		let total = 0;
		for (let round = 0; round < 400; round++) {
			const own = { round, room: [round] };
			const read = () => own.round + own.room[0];
			total += read() + read();
		}
		return [total];
	},
	"a generator that changes what it reads between its steps"() {
		const state = { value: 0 };
		const read = () => state.value;
		function* steps() {
			for (let i = 0; i < 5; i++) {
				state.value = i;
				yield read();
				state.value = i * 2;
				yield read();
			}
		}
		return [...steps()];
	},
	"a read that throws, before and after it had a value"() {
		const holder = {};
		const read = () => holder.inner.value;
		const attempt = () => {
			try {
				return read();
			} catch (error) {
				return error.constructor.name;
			}
		};
		const seen = [attempt(), attempt()];
		holder.inner = { value: 1 };
		seen.push(warm(attempt));
		holder.inner = undefined;
		seen.push(attempt());
		return seen;
	},
	"objects that answer reads in their own way"() {
		let gets = 0;
		const proxy = new Proxy({}, { get: (_, name) => `${String(name)} ${++gets}` });
		const text = "text";
		const values = [];
		const readProxy = () => proxy.value;
		const readText = () => text.extra;
		values.push(warm(readProxy), warm(readText));
		String.prototype.extra = 5;
		values.push(readText());
		delete String.prototype.extra;
		values.push(readText());
		(function () {
			const args = arguments;
			const read = () => args.extra;
			args.extra = 1;
			values.push(warm(read));
			args.extra = 5;
			values.push(read());
		})(1, 2);
		const environment = process.env;
		const readEnvironment = () => environment.UNCHANGING_OBJECT_READS;
		values.push(warm(readEnvironment));
		process.env.UNCHANGING_OBJECT_READS = "set";
		values.push(readEnvironment());
		delete process.env.UNCHANGING_OBJECT_READS;
		values.push(readEnvironment());
		return values.map(String);
	},
	"what the runtime itself writes to a program's object"() {
		const emitter = new EventEmitter();
		const count = () => emitter._eventsCount;
		const kind = () => typeof emitter._events.first;
		emitter.on("first", () => {});
		const seen = [warm(count), warm(kind)];
		emitter.on("first", () => {});
		seen.push(count(), kind());
		emitter.on("second", () => {});
		seen.push(count());
		emitter.removeAllListeners("first");
		seen.push(count(), kind());
		return seen;
	},
	"globals that the program assigns"() {
		globalThis.assigned = 1;
		const child = Object.create(globalThis);
		const own = globalThis;
		const read = () => own.assigned * 10 + child.assigned;
		const seen = [warm(read)];
		assigned = 2;
		seen.push(warm(read));
		globalThis.assigned = 3;
		seen.push(warm(read));
		delete globalThis.assigned;
		seen.push(String(read()));
		return seen;
	},
	"built-ins that the program replaces"() {
		const keys = (value) => Object.keys(value).length;
		const has = (value, name) => Object.prototype.hasOwnProperty.call(value, name);
		function Base(value) {
			this.value = value;
		}
		const construct = (target, value) => {
			const given = Base.call(target, value);
			return given === undefined ? target.value : given;
		};
		const seen = [
			warm(() => keys({ a: 1 })),
			warm(() => has({ a: 1 }, "a")),
			warm(() => construct({}, 7)),
		];
		const original = {
			keys: Object.keys,
			has: Object.prototype.hasOwnProperty,
			call: Function.prototype.call,
		};
		Object.keys = () => [1, 2, 3];
		Object.prototype.hasOwnProperty = () => "replaced";
		seen.push(keys({}), has({}, "a"));
		Object.keys = original.keys;
		Object.prototype.hasOwnProperty = original.has;
		Base.call = () => "own";
		seen.push(keys({}), has({}, "a"), construct({}, 7));
		delete Base.call;
		Function.prototype.call = () => "replaced";
		seen.push(construct({}, 7));
		Function.prototype.call = original.call;
		seen.push(construct({}, 8));
		return seen;
	},
};

const selected = process.env.UNCHANGING_READS_CASE;
console.log(JSON.stringify(selected === "list" ? Object.keys(cases) : cases[selected]()));
