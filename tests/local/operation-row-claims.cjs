// Every case hands a value to an operation whose C code can do more with it than look: run code
// with it, convert it, or give it back. The output shows what that code did.
const vm = require("node:vm");

function answering(value) {
	const calls = [];
	return {
		calls,
		valueOf() {
			calls.push("valueOf");
			return value;
		},
		toString() {
			calls.push("toString");
			return String(value);
		},
	};
}

const cases = {
	definedThroughTrap() {
		let held;
		class Base {
			constructor() {
				return new Proxy(
					{},
					{
						defineProperty(target, key, descriptor) {
							held = descriptor.value;
							return Reflect.defineProperty(target, key, descriptor);
						},
					},
				);
			}
		}
		const name = "f";
		class Derived extends Base {
			[name] = () => 1;
		}
		const made = new Derived();
		held.tag = 1;
		console.log(made.f.tag, made.f === held, made.f.name);
	},
	classDefinedThroughTrap() {
		let held;
		class Base {
			constructor() {
				return new Proxy(
					{},
					{
						defineProperty(target, key, descriptor) {
							held = descriptor.value;
							held.tag = key;
							return Reflect.defineProperty(target, key, descriptor);
						},
					},
				);
			}
		}
		const name = "Inner";
		class Derived extends Base {
			[name] = class {};
		}
		const made = new Derived();
		console.log(made.Inner === held, made.Inner.tag, made.Inner.name);
	},
	functionConvertedByField() {
		const calls = [];
		const { valueOf } = Function.prototype;
		Function.prototype.valueOf = function () {
			calls.push(this.name);
			return 7;
		};
		const index = 0;
		class Bytes extends Uint8Array {
			[index] = () => {};
			constructor() {
				super(1);
			}
		}
		const [byte] = new Bytes();
		delete Function.prototype.valueOf;
		console.log(byte, calls.join(), Function.prototype.valueOf === valueOf);
	},
	elementConvertedByField() {
		const given = answering(7);
		class Bytes extends Uint8Array {
			0 = given;
			constructor() {
				super(1);
			}
		}
		console.log(new Bytes()[0], given.calls.join());
	},
	computedElementConvertedByField() {
		const given = answering(9);
		const index = 0;
		class Bytes extends Uint8Array {
			[index] = given;
			constructor() {
				super(1);
			}
		}
		console.log(new Bytes()[0], given.calls.join());
	},
	keyReturnedBySuper() {
		let seen;
		const key = {
			toString() {
				seen = this;
				return "x";
			},
		};
		class Parent {
			get x() {
				return seen;
			}
		}
		class Child extends Parent {
			read(name) {
				return super[name];
			}
		}
		const found = new Child().read(key);
		found.mark = 1;
		console.log(found === key, key.mark);
	},
	lengthConvertedByWith() {
		const list = [1, 2];
		const given = answering(0);
		with (list) {
			length = given;
		}
		console.log(list.length, given.calls.join());
	},
	environmentConvertedByWith() {
		const given = answering("text");
		with (process.env) {
			PATH = given;
		}
		console.log(process.env.PATH, given.calls.join());
	},
	getterConvertsRestSource() {
		const source = answering(7);
		Object.defineProperty(source, "result", {
			enumerable: true,
			get() {
				return +this;
			},
		});
		const { calls, ...rest } = source;
		console.log(rest.result, rest !== source, calls.join());
	},
	elementResumedBySpread() {
		function* numbers() {
			yield 1;
			yield 2;
		}
		const made = [numbers, ...numbers()];
		console.log(made.length, made[0] === numbers, made[2]);
	},
	elementCalledBySpread() {
		function open() {
			return ["a", "b"][Symbol.iterator]();
		}
		const made = [open, ...{ [Symbol.iterator]: open }];
		console.log(made.length, made[0] === open, made[2]);
	},
	elementConvertedByHelper() {
		const inner = ["a", "b"];
		const made = [inner, ...[inner].values().flatMap((each) => each)];
		console.log(made.length, made[0] === inner, made[2]);
	},
	receiverConvertedByParent() {
		class Twice extends Set {
			constructor() {
				super([1, 2]);
				try {
					super([this].values().flatMap((each) => each));
				} catch (error) {
					console.log(error.name, this.size);
				}
			}
		}
		new Twice();
	},
	declaredThroughSetter() {
		const box = vm.createContext({
			set f(value) {
				value.tag = 1;
				this.kept = value;
			},
		});
		vm.runInContext("(0, eval)('function f() {}')", box);
		console.log(typeof box.kept, box.kept?.tag, typeof box.f);
	},
	declaredThroughTrap() {
		const names = [];
		const box = vm.createContext(
			new Proxy(
				{},
				{
					set(target, key, value) {
						names.push(key, typeof value);
						value.tag = 2;
						return Reflect.set(target, key, value);
					},
				},
			),
		);
		const tag = vm.runInContext("(0, eval)('function g() {} g.tag')", box);
		console.log(tag, names.join());
	},
	scriptDeclaredThroughSetter() {
		const box = vm.createContext({
			set f(value) {
				value.tag = 1;
				this.kept = value;
			},
		});
		vm.runInContext("function f() {}", box);
		console.log(typeof box.kept, box.kept?.tag, typeof box.f);
	},
};

const selected = process.env.MAL_OPERATION_ROW_CASE;
for (const [name, run] of Object.entries(cases)) {
	if (selected !== undefined && selected !== name) continue;
	try {
		run();
	} catch (error) {
		console.log(name, "threw", error?.name, error?.message);
	}
}
