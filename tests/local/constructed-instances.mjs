// Constructors that a loop runs often enough for their sites to know everything, and then
// one thing about them changes.
const WARM = 40;
const lines = [];
const shown = (value) => `${JSON.stringify(value)} ${Reflect.ownKeys(value).join()}`;
const attempt = (name, run) => {
	let result;
	try {
		result = String(run());
	} catch (error) {
		const frame = error.stack.split("\n").find((line) => line.includes(" at new "));
		result = `${error.name}: ${error.message} | ${/ at (new [\w.]+)/.exec(frame ?? "")?.[1]}`;
	}
	lines.push(`${name}: ${result}`);
};
const collect = globalThis.__mal_collect_garbage ?? globalThis.gc;

class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
	sum() {
		return this.x + this.y;
	}
}
attempt("fields", () => {
	let sum = 0;
	for (let i = 0; i < WARM; i++) sum += new Point(i, 1).sum();
	const kept = Array.from({ length: WARM }, (_, i) => new Point({ i }, [i]));
	collect();
	return `${sum} ${shown(kept[WARM - 1])} ${kept.every((point, i) => point.x.i === i && point.y[0] === i)}`;
});

function Plain(value) {
	this.value = value;
}
attempt("a replaced prototype", () => {
	const first = Plain.prototype;
	const second = { second: true };
	const found = [];
	for (let i = 0; i < 2 * WARM; i++) {
		if (i === WARM) Plain.prototype = second;
		found.push(Object.getPrototypeOf(new Plain(i)));
	}
	return [found.indexOf(second), found.lastIndexOf(first)];
});
attempt("a prototype that is no object", () => {
	function Bare(value) {
		this.value = value;
	}
	for (let i = 0; i < WARM; i++) new Bare(i);
	Bare.prototype = 1;
	const made = new Bare(3);
	return Object.getPrototypeOf(made) === Object.prototype && shown(made);
});

for (const [name, change] of [
	[
		"a setter appears",
		(prototype, log) =>
			Object.defineProperty(prototype, "x", { set: (value) => log.push(value) }),
	],
	[
		"a readonly field appears",
		(prototype) => Object.defineProperty(prototype, "x", { value: 9 }),
	],
	[
		"a setter that throws appears",
		(prototype) =>
			Object.defineProperty(prototype, "x", {
				set() {
					throw new RangeError("refused");
				},
			}),
	],
	[
		"a setter appears further up",
		(prototype, log) =>
			Object.setPrototypeOf(prototype, {
				set x(value) {
					log.push(-value);
				},
			}),
	],
	[
		"a proxy appears further up",
		(prototype, log) =>
			Object.setPrototypeOf(
				prototype,
				new Proxy(
					{},
					{
						set(target, key, value, receiver) {
							log.push(key, value);
							return Reflect.set(target, key, value, receiver);
						},
					},
				),
			),
	],
	["the prototype is frozen", (prototype) => Object.freeze(prototype)],
])
	attempt(name, () => {
		class Pair {
			constructor(x) {
				this.y = 1;
				this.x = x;
			}
		}
		const log = [];
		let last;
		for (let i = 0; i < 2 * WARM; i++) {
			if (i === WARM) change(Pair.prototype, log);
			last = new Pair(i);
		}
		return `${shown(last)} ${log.length} ${log.slice(-2)}`;
	});

attempt("a class made anew", () => {
	const make = (tag) =>
		class Tagged {
			constructor(value) {
				this.value = value;
			}
			tag() {
				return tag + this.value;
			}
		};
	const classes = [make("a"), make("b")];
	let text = "";
	for (let i = 0; i < 2 * WARM; i++) {
		const Class = classes[i < WARM ? 0 : i & 1];
		const made = new Class(i);
		if (!(made instanceof Class) || made instanceof classes[Class === classes[0] ? 1 : 0])
			return "the wrong class";
		if (i >= 2 * WARM - 2) text += made.tag();
	}
	return text;
});

attempt("more subclasses than a site remembers", () => {
	class Base {
		constructor(value) {
			this.value = value;
		}
	}
	const classes = Array.from({ length: 6 }, (_, at) => {
		const Sub = class extends Base {
			constructor(value) {
				super(value);
				this[`own${at}`] = at;
				this.last = value;
			}
		};
		return Sub;
	});
	let last;
	for (let i = 0; i < 12 * WARM; i++) {
		const Class = classes[i % classes.length];
		last = new Class(i);
		if (Object.getPrototypeOf(last) !== Class.prototype) return "the wrong prototype";
	}
	return shown(last);
});

attempt("another new.target", () => {
	class Other {}
	let made;
	for (let i = 0; i < WARM; i++)
		made = Reflect.construct(Point, [i, 2], i % 2 ? Other : Point);
	return `${made instanceof Other} ${made instanceof Point} ${shown(made)}`;
});

attempt("another result", () => {
	const given = { given: true };
	function Either(value) {
		this.value = value;
		if (value % 2) return given;
	}
	let count = 0;
	for (let i = 0; i < WARM; i++) if (new Either(i) === given) count++;
	return count;
});
attempt("a primitive result", () => {
	function Primitive(value) {
		this.value = value;
		return value;
	}
	let sum = 0;
	for (let i = 0; i < WARM; i++) sum += new Primitive(i).value;
	return sum;
});
attempt("a derived result", () => {
	class Derived extends Point {
		constructor(value) {
			super(value, value);
			return value === WARM ? 1 : undefined;
		}
	}
	for (let i = 0; i <= WARM; i++) new Derived(i);
});

attempt("a receiver that takes no fields", () => {
	class Sealed {
		constructor(value) {
			return value < WARM ? this : Object.freeze(this);
		}
	}
	class Field extends Sealed {
		constructor(value) {
			super(value);
			this.field = value;
		}
	}
	let last;
	for (let i = 0; i <= WARM; i++) last = new Field(i);
	return shown(last);
});
attempt("super twice", () => {
	class Twice extends Point {
		constructor(value) {
			super(value, 1);
			if (value === WARM) super(value, 2);
		}
	}
	for (let i = 0; i <= WARM; i++) new Twice(i);
});
attempt("extends null", () => {
	class Nothing extends null {
		constructor() {
			return Object.create(Nothing.prototype);
		}
	}
	let made;
	for (let i = 0; i < WARM; i++) made = new Nothing();
	return Object.getPrototypeOf(Object.getPrototypeOf(made)) === null;
});

attempt("an exception halfway", () => {
	class Half {
		constructor(value) {
			this.before = 1;
			this.after = value.a.b;
		}
	}
	for (let i = 0; i <= WARM; i++) new Half(i < WARM ? { a: {} } : { a: null });
});
attempt("an exception halfway in a function", () => {
	function Half(value) {
		this.before = 1;
		this.after = value.a.b;
	}
	for (let i = 0; i <= WARM; i++) new Half(i < WARM ? { a: {} } : { a: null });
});
attempt("an exception that a handler catches", () => {
	class Half {
		constructor(value) {
			this.before = 1;
			this.after = value.a.b;
		}
	}
	let caught = 0;
	for (let i = 0; i < WARM; i++)
		try {
			new Half(i % 2 ? { a: {} } : { a: null });
		} catch {
			caught++;
		}
	return caught;
});

attempt("initializers in front of parameters", () => {
	class Held {
		inner = new Point(1, 2);
		#secret = new Point(3, 4);
		constructor(first, second) {
			this.first = first;
			this.second = second;
		}
		all() {
			return this.inner.sum() + this.#secret.sum() + this.first + this.second;
		}
	}
	let sum = 0;
	for (let i = 0; i < WARM; i++) sum += new Held(i, 1).all();
	return sum;
});

attempt("the order of a construction", () => {
	const log = [];
	const Target = new Proxy(
		class Target {
			constructor(value) {
				log.push("run");
				this.value = value;
			}
		},
		{
			get(target, key, receiver) {
				log.push(String(key));
				return Reflect.get(target, key, receiver);
			},
		},
	);
	for (let i = 0; i < 2; i++) new Target((log.push("argument"), i));
	return log;
});

attempt("more fields than the first instances had", () => {
	class Grows {
		constructor(count) {
			this.count = count;
			if (count > 0) this.a = this.b = this.c = this.d = count;
			if (count > 1) for (let i = 0; i < 20; i++) this[`more${i}`] = i;
		}
	}
	let last;
	for (let i = 0; i < 3 * WARM; i++) last = new Grows(Math.floor(i / WARM));
	collect();
	return shown(last);
});

// A constructor's store meets every object that a caller hands it.
function Mark(value) {
	this.mark = value;
}
const markAll = (objects) => {
	for (let i = 0; i < objects.length; i++) Mark.call(objects[i], i);
	return objects;
};
// Its first instances have more fields, so that the later ones keep room for another.
function Roomy(a, wide) {
	this.a = a;
	if (wide) this.b = this.c = this.d = a;
}
for (let i = 0; i < WARM; i++) new Roomy(i, true);
const alike = () => Array.from({ length: WARM }, (_, a) => new Roomy(a, false));
attempt("a field added to another shape", () =>
	markAll([...alike(), { b: 1, c: 2 }, {}, { a: 5 }])
		.slice(WARM)
		.map(shown),
);
attempt("a field added to a closed object", () => {
	const closed = Object.preventExtensions(new Roomy(1, false));
	markAll([...alike(), closed]);
});
attempt("a field added to a prototype", () => {
	const prototypes = alike();
	const children = prototypes.map((prototype) => Object.create(prototype));
	const read = () => children.map((child) => child.mark);
	const before = [read(), read()].flat().filter((value) => value !== undefined).length;
	markAll([...alike(), ...prototypes]);
	return [before, ...read()];
});
console.log(lines.join("\n"));
