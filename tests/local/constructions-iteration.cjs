"use strict";
class Base {
	constructor(a, ...more) {
		this.a = a;
		this.more = more;
	}
}
class Implicit extends Base {}
class Rest extends Base {
	constructor(...all) {
		super(...all);
		this.all = all;
	}
}
class Named extends Base {
	constructor(first, ...all) {
		super(...all);
		this.first = first;
	}
}
class Leading extends Base {
	constructor(first, ...all) {
		super(first, ...all);
	}
}
const make = (C, ...args) => new C(...args);
const original = Array.prototype[Symbol.iterator];
const show = () =>
	console.log(
		JSON.stringify([
			new Implicit(1, 2),
			new Rest(1, 2),
			new Named(1, 2, 3),
			new Leading(1, 2),
			make(Base, 5),
			make(Rest),
		]),
	);
for (let i = 0; i < 20; i++) show();
Array.prototype[Symbol.iterator] = function* () {
	yield "changed";
	yield* original.call(this);
};
show();
Array.prototype[Symbol.iterator] = original;
show();
