const out = [];
const show = (label, value) =>
	out.push(
		label +
			": " +
			(typeof value === "object" && value !== null
				? JSON.stringify(value) + " " + value.constructor?.name
				: String(value)),
	);
const where = (error) =>
	String(error.stack)
		.split("\n")[1]
		?.replace(/^.*?:(\d+:\d+)\)?$/, "$1");
const tryNew = (label, run) => {
	try {
		show(label, run());
	} catch (error) {
		show(label, error.name + " " + error.message + " " + where(error));
	}
};
class A {
	constructor(...all) {
		this.all = all;
		this.target = new.target.name;
	}
}
class B extends A {}
class C extends B {
	constructor(...args) {
		super(...args);
		this.c = args.length;
	}
}
class D extends A {
	constructor(a, ...rest) {
		super("d", ...rest);
		this.a = a;
	}
}
class E extends B {
	#p = 5;
	f = 1;
	get p() {
		return this.#p;
	}
}
class F extends Array {}
class G extends Map {}
class H extends class {
	constructor() {
		return { made: arguments.length };
	}
} {}
class I extends A {
	constructor(...args) {
		const go = () => super(...args);
		go();
		this.i = args;
	}
}
class J extends A {
	constructor(list) {
		super(...list, 1);
	}
}
function Old(...args) {
	this.args = args;
}
Old.prototype.old = true;
class K extends Old {}
const make = (Class, ...args) => new Class(...args);
const make2 = (Class, ...args) => new Class("k", ...args);
for (const n of [0, 1, 2, 3, 8, 9, 20]) {
	const values = Array.from({ length: n }, (_, i) => i * 1.5);
	for (const Class of [A, B, C, D, E, H, I, Old, K]) {
		show(Class.name + n, make(Class, ...values));
		show(Class.name + "k" + n, make2(Class, ...values));
	}
	show("J" + n, new J(values));
	show("direct" + n, new C(...values));
}
show("F", new F(1, 2, 3).length);
show("F3", make(F, 3).length);
show("G", new G([[1, 2]]).get(1));
show("E.p", new E(1).p);
show("date", make(Date, 2020, 1, 1).getDate());
show("bound", make(A.bind(null, "b"), 1));
show("proxy", make(new Proxy(B, {}), 1).all.length);
show("reflect", Reflect.construct(C, [1, 2], D));
let log = [];
class T {
	constructor() {
		log.push(new.target === U ? "U" : "?");
	}
}
class U extends T {
	x = log.push("field");
}
make(U);
show("log", log.join());
tryNew("undefined", () => new A(...undefined));
tryNew("null", () => new A(1, ...null));
tryNew("not constructor", () => new (() => 1)(...[1]));
const nope = undefined;
tryNew("nope", () => new nope(...[1]));
tryNew("nope iter", () => new nope(...5));
const o = {};
tryNew("member", () => new o.x(...[1]));
class Z extends A {
	constructor(list) {
		super(...list);
	}
}
tryNew("super", () => new Z(undefined));
tryNew("super2", () => new Z({}));
class N2 extends A {
	constructor() {
		super(...[1]);
		super(...[2]);
	}
}
tryNew("twice", () => new N2());
class L extends A {
	constructor(...args) {
		super(...args);
		throw new Error("after");
	}
}
tryNew("after", () => new L(1));
class M extends class {
	constructor(x) {
		throw new Error("parent " + x);
	}
} {}
tryNew("parent", () => new M(3));
class V extends A {
	constructor(...args) {
		return 5;
	}
}
tryNew("returns", () => new V());
class W extends A {
	constructor(...args) {
		super(...args);
		return undefined;
	}
}
tryNew("returns undefined", () => new W(1, 2));
tryNew("call", () => B(...[1]));
class Deep extends A {
	constructor(n, ...rest) {
		super(...rest);
		this.next = n > 0 ? new Deep(n - 1, ...rest) : null;
	}
}
let d = new Deep(400, 1, 2),
	depth = 0;
while (d) {
	depth++;
	d = d.next;
}
show("deep", depth);
class Endless extends A {
	constructor(...args) {
		super(...args);
		this.next = new Endless(...args);
	}
}
try {
	new Endless(1);
} catch (error) {
	show("endless", error.name);
}
let sum = 0;
for (let i = 0; i < 20000; i++)
	sum += new C(i, 1).all[0] + make2(D, i, 2).all.length + new E(i).f;
show("sum", sum);
console.log(out.map((line) => JSON.stringify(line)).join("\n"));
