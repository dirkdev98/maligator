// Receivers whose fields arrive through calls during [[Construct]], as in class helpers
// that forward to an initializer. Every line must match Node.

function createClass() {
	return function () {
		this.initialize.apply(this, arguments);
	};
}

const Vector = createClass();
Vector.prototype = {
	initialize(x, y, z, w, u, v) {
		this.x = x;
		this.y = y;
		this.z = z;
		this.w = w;
		this.u = u;
		this.v = v;
	},
	sum() {
		return this.x + this.y + this.z + this.w + this.u + this.v;
	},
};

// Instances of which few get more fields than the constructor gives them, none of the first.
class Rarely {
	constructor(id) {
		this.id = id;
	}
}
const rareCount = 4000;
let rareTotal = 0;
for (let i = 0; i < rareCount; i++) {
	const one = new Rarely(i);
	if (i % 40 === 39) for (let field = 0; field < 17; field++) one["f" + field] = i;
	rareTotal += Object.keys(one).length;
}
console.log("rare", rareCount, rareTotal);
if (process.env.CONSTRUCT_SLACK_CASE === "rare") process.exit(0);

const vectorCount = 4000;
const kept = [];
let vectorTotal = 0;
for (let i = 0; i < vectorCount; i++) {
	const vector = new Vector(i, 1, 2, 3, 4, 5);
	vectorTotal += vector.sum();
	if (i % 500 === 0) kept.push(vector);
}
if (process.env.CONSTRUCT_SLACK_CASE === "vectors") {
	console.log("vectors", vectorCount, vectorTotal);
	process.exit(0);
}
console.log("vector total", vectorTotal);

// A constructor small enough to run inside its caller, where only later instances show how
// many fields one can have.
class Branching {
	constructor(at) {
		this.at = at;
		if (at & 1) {
			this.a = at;
			this.b = at;
			this.c = at;
			this.d = at;
		}
	}
}
let branchingCount = 0;
let branchingTotal = 0;
for (let i = 0; i < 2000; i++) {
	branchingTotal += new Branching(i).at;
	branchingCount++;
}
console.log("branching", branchingCount, branchingTotal);
if (process.env.CONSTRUCT_SLACK_CASE === "branching") process.exit(0);

// Classes that make one instance each take long to make, so few when nothing counts them.
const classes = process.env.CONSTRUCT_SLACK_CASE === undefined ? 100 : 2000;

// A class that makes one instance, whose fields are those of its own code and of the class
// it extends.
function onlyInstance(round) {
	class Counted {
		#id = round;
		#reads = 0;
		a = 1;
		b = 2;
		c = 3;
		d = 4;
		e = 5;
		f = 6;
		g = 7;
		read() {
			return this.#id + this.#reads++;
		}
	}
	class Named extends Counted {
		#prefix = "n";
		h = 8;
		i = 9;
		j = 10;
		constructor() {
			super();
			this.k = 11;
			this.l = 12;
			this.m = 13;
			this.n = 14;
			this.o = 15;
			this.p = 16;
		}
		label() {
			return this.#prefix + this.read();
		}
	}
	return new Named();
}
let declaredCount = 0;
let declaredTotal = 0;
for (let i = 0; i < classes; i++) {
	const only = onlyInstance(i);
	declaredTotal += only.label().length + only.g + only.p;
	declaredCount++;
}
console.log(
	"declared",
	declaredCount,
	declaredTotal,
	Object.keys(onlyInstance(0)).join(),
);
if (process.env.CONSTRUCT_SLACK_CASE === "declared") process.exit(0);

// The same for a class whose fields a tool rewrote to calls, and one without a constructor
// that extends it.
function defineField(object, key, value) {
	return Object.defineProperty(object, key, {
		value,
		configurable: true,
		enumerable: true,
		writable: true,
	});
}
function onlyRewritten(round) {
	class Rewritten {
		constructor() {
			defineField(this, "a", round);
			defineField(this, "b", 2);
			defineField(this, "c", 3);
			defineField(this, "d", 4);
			defineField(this, "e", 5);
			defineField(this, "f", 6);
			defineField(this, "g", 7);
		}
	}
	class Forwarding extends Rewritten {
		h = 8;
		i = 9;
		j = 10;
		k = 11;
		l = 12;
		m = 13;
	}
	return new Forwarding();
}
let rewrittenCount = 0;
let rewrittenTotal = 0;
for (let i = 0; i < classes; i++) {
	const only = onlyRewritten(i);
	rewrittenTotal += only.a + only.g + only.m;
	rewrittenCount++;
}
console.log(
	"rewritten",
	rewrittenCount,
	rewrittenTotal,
	Object.keys(onlyRewritten(0)).join(),
);
if (process.env.CONSTRUCT_SLACK_CASE === "rewritten") process.exit(0);

// Instances that other code completes after their construction, as a parser does.
class Node {
	constructor(start) {
		this.start = start;
	}
}
function finish(node, end) {
	node.end = end;
	node.type = "Node";
	node.parent = null;
	node.raw = end - node.start;
	node.body = node.raw * 2;
	return node;
}
let completedCount = 0;
let completedTotal = 0;
for (let i = 0; i < 2000; i++) {
	completedTotal += finish(new Node(i), i + 3).body;
	completedCount++;
}
console.log("completed", completedCount, completedTotal);
if (process.env.CONSTRUCT_SLACK_CASE === "completed") process.exit(0);

// The room comes from the prototype's `constructor`, which runs no code to find it.
for (const constructor of [
	{ value: "a string", writable: true },
	{ value: undefined },
	{
		get() {
			throw new Error("the runtime read an accessor");
		},
	},
]) {
	class Hidden {
		first = 1;
	}
	Object.defineProperty(Hidden.prototype, "constructor", constructor);
	const [last] = Array.from({ length: 40 }, (_, i) => finish(new Hidden(), i)).slice(-1);
	console.log("hidden", JSON.stringify(last), Object.keys(last).join());
}
// Objects that only share the prototype, one of them behind a proxy that mustn't notice.
const borrowed = Array.from({ length: 40 }, (_, i) =>
	finish(Object.create(Node.prototype), i),
);
console.log("borrowed", JSON.stringify(borrowed.at(-1)), new Node(4).start);
const noticed = [];
const guarded = Object.create(
	new Proxy(Node.prototype, {
		get: (target, key) => void noticed.push(key),
		getOwnPropertyDescriptor: (target, key) => void noticed.push(key),
		set: (target, value, key, receiver) =>
			Reflect.defineProperty(receiver, value, { value: key, enumerable: true }),
	}),
);
for (let i = 0; i < 12; i++) guarded["f" + i] = i;
console.log("guarded", Object.keys(guarded).join(), noticed.join());
console.log("vector keys", Object.keys(kept[3]).join(","));
console.log("vector json", JSON.stringify(kept[7]));
console.log("vector kept", kept.map((vector) => vector.x).join(","));

// Instances that vary keep only the fields they own.
const Varied = createClass();
Varied.prototype = {
	initialize(count) {
		for (let i = 0; i < count; i++) this["f" + i] = i;
	},
};
const varied = [];
for (let i = 0; i < 40; i++) varied.push(new Varied(i % 12));
console.log("varied lengths", varied.map((value) => Object.keys(value).length).join(","));
const late = new Varied(1);
late.extra = "late";
delete late.f0;
console.log(
	"varied late",
	JSON.stringify(late),
	Object.getOwnPropertyNames(late).join(","),
);

// Past the capped reservation objects still add fields, up to dictionary mode.
const Wide = createClass();
Wide.prototype = {
	initialize(count) {
		for (let i = 0; i < count; i++) this["w" + i] = i * 2;
	},
};
let wideTotal = 0;
for (let i = 0; i < 20; i++) {
	const wide = new Wide(80);
	wideTotal += Object.keys(wide).length + wide.w79;
}
console.log("wide total", wideTotal);

// Reflect.construct takes the prototype from new.target, which owns what is learned.
function Base(a) {
	this.setup(a);
}
Base.prototype.setup = function (a) {
	this.a = a;
	this.b = a + 1;
	this.c = a + 2;
	this.d = a + 3;
	this.e = a + 4;
};
function Other() {
	this.only = true;
}
Other.prototype.kind = "other";
Other.prototype.setup = Base.prototype.setup;
let reflected = 0;
for (let i = 0; i < 50; i++) {
	const instance = Reflect.construct(Base, [i], Other);
	if (Object.getPrototypeOf(instance) !== Other.prototype) throw new Error("prototype");
	reflected += instance.e;
}
const plainOther = new Other();
console.log(
	"reflect total",
	reflected,
	Object.keys(plainOther).join(","),
	plainOther.kind,
);
console.log(
	"reflect keys",
	Object.keys(Reflect.construct(Base, [1], Other)).join(","),
	Object.keys(new Base(2)).join(","),
);

// Derived classes: super() creates the instance with the most derived new.target.
class Shape {
	constructor(id) {
		this.describe(id);
	}
	describe(id) {
		this.id = id;
		this.name = "shape" + id;
	}
}
class Box extends Shape {
	constructor(id, width) {
		super(id);
		this.width = width;
		this.measure();
	}
	measure() {
		this.area = this.width * this.width;
		this.perimeter = 4 * this.width;
		this.label = this.name + ":" + this.area;
	}
}
class Swapped extends Shape {
	constructor(id) {
		super(id);
		return { swapped: id };
	}
}
let boxTotal = 0;
for (let i = 0; i < 200; i++) {
	const box = new Box(i, i % 7);
	boxTotal += box.area + box.perimeter + box.label.length;
}
const box = new Box(3, 5);
console.log("box total", boxTotal, Object.keys(box).join(","), box instanceof Shape);
console.log("swapped", JSON.stringify(new Swapped(4)), JSON.stringify(new Swapped(5)));
console.log("box after swap", Object.keys(new Box(6, 2)).join(","));

// A base constructor that returns another object does not teach its own layout.
function Replacing(flag) {
	this.mine = 1;
	this.more = 2;
	if (flag) return { replaced: true, extra: [1, 2] };
}
const replaced = [];
for (let i = 0; i < 20; i++) replaced.push(new Replacing(i % 2 === 0));
console.log(
	"replacing",
	replaced
		.slice(0, 2)
		.map((value) => JSON.stringify(value))
		.join(" "),
);
