// Sloppy and strict callbacks, their this, handlers and captured bindings, for receivers that a
// loop in place can take and for a Proxy, which needs the method itself.
const out = [];
const note = (...v) => out.push(v.map(String).join(" "));
const g = globalThis;
function thisOf(a, box) {
	note(
		a.map(function () {
			return this === g;
		}),
		a.map(function () {
			return typeof this;
		}, box),
		a.map((x) => this === g),
	);
}
function strictIn(a, box) {
	note(
		a.map(function () {
			"use strict";
			return this === undefined;
		}),
		a.map(function () {
			"use strict";
			return typeof this;
		}, box),
	);
}
function implicit(a) {
	a.forEach((x) => {
		leaked = x;
	});
	return leaked;
}
function frozen(a, o) {
	a.forEach((x) => {
		o.v = x;
	});
	return o.v;
}
function frozenStrict(a, o) {
	"use strict";
	try {
		a.forEach((x) => {
			o.v = x;
		});
	} catch (e) {
		return e.name;
	}
	return o.v;
}
function strictCallback(a, o) {
	try {
		a.forEach(function (x) {
			"use strict";
			o.v = x;
		});
	} catch (e) {
		return e.name;
	}
	return o.v;
}
function inner(a) {
	const r = [];
	try {
		a.forEach((x) => {
			try {
				if (x === 1) null.x;
				if (x === 2) throw "two";
				r.push(x);
			} catch (e) {
				r.push("c" + (e.name || e));
				if (x === 2) throw "again";
			} finally {
				r.push("f" + x);
			}
		});
	} catch (e) {
		r.push("outer " + e);
	}
	return r.join();
}
function tdz(a) {
	try {
		a.forEach((x) => late);
	} catch (e) {
		note(e.name);
	}
	let late = 1;
	a.forEach((x) => {
		late += x;
	});
	return late;
}
function perLoop(a) {
	const fs = [];
	for (let i = 0; i < 3; i++) {
		a.forEach((x) => {
			i += x === 9 ? 1 : 0;
		});
		fs.push(() => i);
	}
	return fs.map((f) => f()).join();
}
function shadow(a) {
	let x = 5;
	a.forEach((y) => {
		let x = y;
		x++;
	});
	return x;
}
function args(a) {
	return a.map((x) => arguments.length + x);
}
function big(a) {
	return a.reduce((s, x) => s + BigInt(x), 0n);
}
function sw(a) {
	return a
		.map((x) => {
			switch (x) {
				case 1:
					return "one";
				case 2:
					return "two";
				default:
					return x;
			}
		})
		.join();
}
function loops(a) {
	return a
		.map((x) => {
			let s = 0;
			for (let i = 0; i < x; i++) s += i;
			return s;
		})
		.join();
}
function many(a) {
	return a
		.filter((x) => x)
		.map((x) => x + 1)
		.filter((x) => x % 2)
		.reduceRight((s, x) => s + x, "");
}
function idx(a) {
	return [
		a.findIndex((x) => x === 3),
		a.findLastIndex((x) => x === 1),
		a.findLast((x, i) => i < 1),
		a.findIndex((x) => x > 7),
	].join();
}
function dbl(a) {
	return a.map((x) => x / 4 - 0.5).reduce((s, x) => s + x, -0);
}
function getters(a) {
	const o = {
		get p() {
			note("p");
			return a;
		},
	};
	return o.p.map((x) => x).length;
}
const P = new Proxy([1, 2, 3], {});
for (const a of [[1, 2, 3], P, [], [1, , 3]]) {
	thisOf(a, 5);
	strictIn(a, 5);
	note(a.length ? implicit(a) : "-");
	note(
		frozen(a, Object.freeze({ v: 0 })),
		frozenStrict(a, Object.freeze({ v: 0 })),
		strictCallback(a, Object.freeze({ v: 0 })),
	);
	note(inner(a));
	note(tdz(a));
	note(perLoop(a));
	note(shadow(a));
	note(args(a));
	note(big(a));
	note(sw(a));
	note(loops(a));
	note(many(a));
	note(idx(a));
	note(dbl(a), Object.is(dbl([]), -0));
	note(getters(a));
}
console.log(out.join("\n"));
