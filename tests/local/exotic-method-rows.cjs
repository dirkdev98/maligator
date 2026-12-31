"use strict";
// Methods that arrays, functions, collections and instances of classes that extend them
// inherit, read at sites that know the receiver, until a prototype or the receiver changes.
const lines = [];
const show = (label, value) => lines.push(`${label}: ${value}`);
const attempt = (run) => {
	try {
		return String(run());
	} catch (error) {
		return error.name;
	}
};
const repeat = (count, run) => {
	let last;
	for (let i = 0; i < count; i++) last = run(i);
	return last;
};
const several = (make) => Array.from({ length: 4 }, (_, i) => make(i));

class Registry extends Map {
	constructor(at) {
		super([["at", at]]);
		this.at = at;
	}
	find() {
		return this.at + this.size;
	}
}
class Failure extends Error {
	describe() {
		return `${this.message}!`;
	}
}
class Stack extends Array {
	peek() {
		return this.at(-1);
	}
}
function Parent(at) {
	this.at = at;
}
Parent.prototype.kind = "parent";
Parent.create = (at) => new Parent(at);

const readers = {
	has: (object) => object.has,
	find: (object) => object.find,
	peek: (object) => object.peek,
	describe: (object) => object.describe,
	call: (object) => object.call,
	subarray: (object) => object.subarray,
	reduceRight: (object) => object.reduceRight,
	getTime: (object) => object.getTime,
	hasOwnProperty: (object) => object.hasOwnProperty,
};
const receivers = {
	has: several((i) => new Set([i])),
	find: several((i) => new Registry(i)),
	peek: several((i) => Stack.of(i, i + 1)),
	describe: several((i) => new Failure(`failure ${i}`)),
	call: several((i) => (i & 1 ? Parent : () => i)),
	subarray: several((i) => new Uint8Array(i)),
	reduceRight: several((i) => [i]),
	getTime: several((i) => new Date(i)),
	hasOwnProperty: several((i) => (i & 1 ? [i] : new Set())),
};
const read = (name, object) => readers[name](object);
const names = Object.keys(readers);
const kinds = () =>
	names
		.map((name) =>
			attempt(() => repeat(80, (i) => read(name, receivers[name][i & 3])).name),
		)
		.join();
show("methods", kinds());

// One site that meets all of them, also those without the name.
const everything = Object.values(receivers).flat();
const readMethod = (object) => object.has;
show(
	"one site",
	repeat(20, () => everything.map((object) => typeof readMethod(object)).join()),
);
show("primitives", [1, "text", true, 1n, Symbol()].map(readers.hasOwnProperty).length);
show(
	"nothing",
	attempt(() => read("has", undefined)),
);

// What the object itself has by that name comes first, and what it had goes away.
for (const name of names) {
	const [object] = receivers[name];
	object[name] = `own ${name}`;
	const own = attempt(() => read(name, object));
	delete object[name];
	show(name, [own, attempt(() => read(name, object).name)]);
}
const list = receivers.reduceRight[1];
list.extra = 1;
show("array with a name", read("reduceRight", list).name);
list.reduceRight = 2;
show("array with that name", read("reduceRight", list));
delete list.reduceRight;
Object.defineProperty(list, "reduceRight", { get: () => "getter" });
show("array with a getter", read("reduceRight", list));
show("the other arrays", read("reduceRight", receivers.reduceRight[2]).name);

// Another prototype for one object, and other methods for all.
Object.setPrototypeOf(receivers.has[1], { has: "moved" });
show(
	"moved",
	receivers.has.map((object) => typeof read("has", object)),
);
Object.setPrototypeOf(receivers.call[0], null);
show(
	"without a prototype",
	receivers.call.map((object) => typeof read("call", object)),
);
class Other extends Registry {}
receivers.find.push(new Other(9));
show(
	"subclass",
	repeat(80, (i) => receivers.find[i % 5].find()),
);
Other.prototype.find = () => "other";
show(
	"subclass with its own",
	receivers.find.map((object) => read("find", object).call(object)),
);
Registry.prototype.find = () => "replaced";
show(
	"replaced",
	receivers.find.map((object) => read("find", object).call(object)),
);
delete Registry.prototype.find;
show(
	"deleted",
	receivers.find.map((object) => typeof read("find", object)),
);
Map.prototype.find = () => "of every map";
show(
	"further up",
	receivers.find.map((object) => read("find", object).call(object)),
);
delete Map.prototype.find;
Object.defineProperty(Failure.prototype, "describe", {
	get() {
		return `getter of ${this.message}`;
	},
});
show(
	"getter instead",
	receivers.describe.map((object) => read("describe", object)),
);

// ES5 classes as transpilers write them call their parent through its `call`.
const inherit = (Child, Base) => {
	function Between() {
		this.constructor = Child;
	}
	Between.prototype = Base.prototype;
	Child.prototype = new Between();
	return Child;
};
const Child = (function (_super) {
	inherit(Child, _super);
	function Child(at) {
		const _this = _super.call(this, at) || this;
		_this.child = true;
		return _this;
	}
	return Child;
})(Parent);
const Returning = (function (_super) {
	inherit(Returning, _super);
	function Returning(at) {
		return _super.call(this, at) || this;
	}
	return Returning;
})(function (at) {
	return at & 1 ? { returned: at } : undefined;
});
show("child", JSON.stringify(repeat(200, (i) => new Child(i))));
show("returned", JSON.stringify(repeat(200, (i) => new Returning(i))));
const { call } = Function.prototype;
Parent.call = function (self, at) {
	self.at = `own call ${at}`;
};
show("own call", JSON.stringify(new Child(1)));
delete Parent.call;
show("own call gone", JSON.stringify(new Child(2)));
show("call is", read("call", Parent) === call);

console.log(lines.join("\n"));
