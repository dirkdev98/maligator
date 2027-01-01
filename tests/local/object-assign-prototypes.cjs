// `Object.assign` onto objects whose prototypes may or may not intercept a write.
const log = [];
const show = (value) => {
	const own = Object.getOwnPropertyDescriptors(value);
	return Reflect.ownKeys(own)
		.map((key) => {
			const { value: data, get, set, writable, enumerable, configurable } = own[key];
			const flags = [writable, enumerable, configurable]
				.map((flag) => (flag === undefined ? "-" : +flag))
				.join("");
			return `${String(key)}=${get || set ? "accessor" : String(data)}:${flags}`;
		})
		.join(" ");
};
function check(name, run) {
	for (let turn = 0; turn < 3; turn++) {
		let line;
		try {
			line = show(run(turn));
		} catch (error) {
			line = `${error.name}: ${error.message}`;
		}
		log.push(`${name} ${turn}: ${line}`);
	}
}

class Point {
	constructor(x) {
		this.x = x;
	}
	norm() {
		return this.x;
	}
}
class Labelled extends Point {
	constructor(x) {
		super(x);
		this.label = "point";
	}
}
class Hidden {
	#secret;
	constructor(x) {
		this.#secret = x;
		this.x = x;
	}
	get secret() {
		return this.#secret;
	}
}
class Setter {
	constructor() {
		this.seen = "";
	}
	set y(value) {
		this.seen += `y${value};`;
	}
	get z() {
		return 1;
	}
}

check("one source", (i) => Object.assign(new Point(i), { x: i + 1, y: 2 }));
check("two sources", (i) => Object.assign(new Point(i), { a: 1, x: 3 }, { z: i, a: 2 }));
check("derived", (i) =>
	Object.assign(new Labelled(i), { label: "other", norm: 4, y: "s" }),
);
check("private field", (i) => {
	const target = Object.assign(new Hidden(i), { x: "w", y: 2 });
	return { ...target, secret: target.secret };
});
check("read-only accessor of a class with a private field", (i) =>
	Object.assign(new Hidden(i), { x: 1, secret: 2, y: 3 }),
);
check("setter", (i) => Object.assign(new Setter(), { x: 1, y: i, w: 2 }, { y: "again" }));
check("getter without setter", (i) => {
	const target = new Setter();
	try {
		Object.assign(target, { before: i, z: 5, after: 6 });
	} catch (error) {
		target.error = error.message;
	}
	return target;
});
check("setter far up", () => {
	const target = Object.create(
		Object.create(new Setter(), { own: { value: 1, writable: true } }),
	);
	return Object.assign(target, { own: 2, y: 3 });
});
check("read-only inherited value", (i) => {
	const target = Object.create({ free: 1, fixed: 2 });
	Object.defineProperty(Object.getPrototypeOf(target), "fixed", { writable: false });
	try {
		Object.assign(target, { free: i, fixed: 3, later: 4 });
	} catch (error) {
		target.error = error.message;
	}
	return target;
});
check("writable value in front of a setter", () => {
	const middle = Object.create(new Setter(), { y: { value: 0, writable: true } });
	return Object.assign(Object.create(middle), { y: 7 });
});
check("prototype with many names", (i) => {
	const prototype = {};
	for (let index = 0; index < 90; index++) prototype[`p${index}`] = index;
	Object.defineProperty(prototype, "p88", {
		set() {
			log.push("p88 set");
		},
		configurable: true,
	});
	return Object.assign(Object.create(prototype), { p3: i, p88: 1, q: 2 });
});
check("no prototype", (i) => Object.assign(Object.create(null), { a: i, toString: 1 }));
check("__proto__ of a source", () => {
	const source = JSON.parse('{"a":1,"__proto__":{"inherited":5},"b":2}');
	const target = Object.assign(new Point(1), source);
	return { inherited: target.inherited, own: Object.keys(target).join() };
});
check("__proto__ without a prototype", () =>
	Object.assign(Object.create(null), JSON.parse('{"a":1,"__proto__":{"inherited":5}}')),
);
check("proxy as prototype", (i) => {
	const prototype = new Proxy(
		{},
		{
			set(target, key, value, receiver) {
				log.push(`trap ${String(key)}`);
				return Reflect.set(target, key, value, receiver);
			},
		},
	);
	return Object.assign(Object.create(prototype), { a: i, b: 2 });
});
check("array as prototype", (i) =>
	Object.assign(Object.create([1, 2]), { length: i, a: 1 }),
);
check("function as prototype", () => {
	const target = Object.create(function named() {});
	try {
		Object.assign(target, { a: 1, name: "x", b: 2 });
	} catch (error) {
		target.error = error.name;
	}
	return target;
});
check("frozen target", (i) => {
	const target = Object.freeze(new Point(i));
	try {
		Object.assign(target, { x: 2 });
	} catch (error) {
		return { error: error.message, x: target.x };
	}
	return target;
});
check("sealed target", (i) => {
	const target = Object.seal(new Point(i));
	try {
		Object.assign(target, { x: 2, y: 3 });
	} catch (error) {
		return { error: error.message, x: target.x };
	}
	return target;
});
check("own accessor of the target", (i) => {
	const target = new Point(i);
	Object.defineProperty(target, "y", {
		set(value) {
			this.x = value;
		},
		enumerable: true,
	});
	return Object.assign(target, { y: 9, z: 1 });
});
check("hidden own value of the target", (i) => {
	const target = new Point(i);
	Object.defineProperty(target, "y", { value: 1, writable: true });
	return Object.assign(target, { y: 9, z: 1 });
});
check("getter of the source", (i) => {
	const target = new Point(i);
	return Object.assign(target, {
		a: 1,
		get b() {
			target.a = 7;
			delete target.x;
			return i;
		},
		c: 3,
	});
});
check("source that changes the prototype", (i) => {
	const target = new Point(i);
	return Object.assign(
		target,
		{
			get a() {
				Object.setPrototypeOf(target, Setter.prototype);
				return 1;
			},
		},
		{ y: 4 },
	);
});
check("symbols and indexes", (i) =>
	Object.assign(new Point(i), { [Symbol.for("s")]: 1, 7: "seven", b: 2, 3: "three" }),
);
check("deleted name of the source", (i) => {
	const source = { a: 1, b: 2, c: 3 };
	delete source.b;
	return Object.assign(new Point(i), source, { b: i });
});
check("many names", (i) => {
	const source = {};
	for (let index = 0; index < 70; index++) source[`n${index}`] = index + i;
	const target = Object.assign(new Point(i), source, { n3: "three", extra: 1 });
	return {
		count: Object.keys(target).length,
		n3: target.n3,
		n69: target.n69,
		last: Object.keys(target).at(-1),
	};
});
check("itself", (i) => {
	const target = new Point(i);
	return Object.assign(target, target, { y: 1 });
});
check("strings and nothing", (i) =>
	Object.assign(new Point(i), null, "ab", undefined, 5, { x: 8 }),
);

// An accessor that turns up on a prototype after the calls above took the short way.
Object.defineProperty(Point.prototype, "late", {
	set(value) {
		this.caught = value;
	},
	configurable: true,
});
check("late setter of the class", (i) => Object.assign(new Point(i), { late: i, x: 1 }));
Object.defineProperty(Object.prototype, "global", {
	set(value) {
		this.everywhere = value;
	},
	configurable: true,
});
check("late setter of every object", (i) =>
	Object.assign(new Labelled(i), { global: i, x: 1 }),
);
check("late setter of a literal", (i) => Object.assign({ a: 1 }, { global: i, x: 1 }));
delete Object.prototype.global;
check("after that setter", (i) => Object.assign(new Labelled(i), { global: i, x: 1 }));

console.log(log.join("\n"));
