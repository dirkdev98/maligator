// What the array methods do with a callback that is written at the call: the elements it gets,
// in which order, what it can change meanwhile, and what comes back. Every function runs with
// receivers that a loop in place can take and with ones that need the method itself.
const log = [];
const out = (...values) =>
	log.push(
		values
			.map((v) =>
				typeof v === "string"
					? v
					: JSON.stringify(v, (k, x) =>
							x === undefined
								? "undefined"
								: Object.is(x, -0)
									? "-0"
									: typeof x === "function"
										? "fn"
										: x,
						),
			)
			.join(" "),
	);
function* counter() {
	let i = 0;
	while (true) yield i++;
}
function holes(a) {
	const seen = [];
	a.forEach((x, i, all) => {
		seen.push([x, i, all === a]);
	});
	out("forEach", seen);
	out(
		"map",
		a.map((x, i) => x + i),
		Object.keys(a.map((x) => x)),
		a.map((x) => x).length,
	);
	out(
		"filter",
		a.filter((x) => x !== 2),
	);
	out(
		"some",
		a.some((x) => x === undefined),
		a.every((x) => x !== undefined),
	);
	out(
		"find",
		a.find((x) => x === undefined),
		a.findIndex((x) => x === undefined),
	);
	out(
		"findLast",
		a.findLast((x) => x === undefined),
		a.findLastIndex((x) => x === undefined),
	);
	out(
		"findNone",
		a.find((x) => x === "none"),
		a.findIndex((x) => x === "none"),
		a.findLast((x) => x === "none"),
		a.findLastIndex((x) => x === "none"),
	);
	out(
		"reduce",
		a.reduce((s, x, i, all) => s + ":" + x + i + all.length, "s"),
		a.reduceRight((s, x, i) => s + ":" + x + i, "s"),
	);
	out(
		"noInitial",
		a.reduce((s, x) => s + "," + x),
		a.reduceRight((s, x) => s + "," + x),
	);
}
function mutate(make) {
	let a = make(),
		seen = [];
	a.forEach((x, i) => {
		seen.push(x);
		if (i === 0) a.push(9, 9);
		if (i === 1) a.length = 3;
	});
	out("push+cut", seen, a);
	a = make();
	seen = [];
	a.forEach((x, i) => {
		seen.push(x);
		delete a[i + 1];
		a[i + 2] = "set" + i;
	});
	out("delete", seen, a);
	a = make();
	out(
		"shift",
		a.map((x) => {
			a.shift();
			return x;
		}),
		a,
	);
	a = make();
	out(
		"filter-cut",
		a.filter((x) => {
			a.pop();
			return true;
		}),
		a,
	);
	a = make();
	out(
		"find-cut",
		a.findIndex((x) => {
			a.length = 0;
			return x === undefined;
		}),
		a.length,
	);
	a = make();
	out(
		"reduce-replace",
		a.reduce((s, x, i) => {
			a = [];
			return s + x;
		}, 0),
	);
}
function thisArg(a) {
	const box = { k: 3 };
	out(
		"this",
		a.map(function (x) {
			return this.k * x;
		}, box),
		a.map((x) => x, box),
	);
	out(
		"strict this",
		a.map(function () {
			return this === undefined;
		}),
	);
	out(
		"filter this",
		a.filter(function (x) {
			return x < this.k;
		}, box),
		a.every(function (x) {
			return x < this.k;
		}, box),
		a.find(function (x) {
			return x === this.k;
		}, box),
	);
}
function captured(a) {
	let total = 0,
		last;
	const factor = 2;
	a.forEach((x) => {
		total += x * factor;
		last = x;
	});
	const later = [];
	a.forEach((x) => {
		const y = x * 2;
		later.push(() => y + total);
	});
	total++;
	out(
		"captured",
		total,
		last,
		later.map((f) => f()),
	);
	for (const k of [1, 2])
		out(
			"loop",
			a.map((x) => x * k),
		);
	var hoisted = 1;
	out(
		"hoisted",
		a.map((x) => {
			hoisted += x;
			return hoisted;
		}),
		hoisted,
	);
}
function thrower(a, at) {
	const done = [];
	try {
		a.forEach((x, i) => {
			if (i === at) null.x;
			done.push(x);
		});
		out("no throw");
	} catch (error) {
		out("caught", error.constructor.name, done);
	}
	try {
		return a.map((x, i) => {
			if (i === at) throw new RangeError("at " + i);
			return x;
		});
	} catch (error) {
		out("caught", error.message);
	} finally {
		out("finally", done.length);
	}
	return a.some((x) => {
		try {
			return x.y.z;
		} catch {
			return false;
		}
	});
}
function nested(rows) {
	return rows
		.map((row) => row.filter((x) => x > 1).map((x) => x * rows.length))
		.reduce((s, r) => s + r.length, 0);
}
function other(receiver) {
	const seen = [];
	receiver.forEach((x, i) => {
		seen.push(x, i);
	});
	const mapped = receiver.map((x) => x + 1);
	const kept = receiver.filter((x) => x > 1);
	out(
		"other",
		seen,
		[...mapped],
		[...kept],
		mapped.constructor?.name,
		kept.constructor?.name,
		receiver.some((x) => x === 2),
		receiver.find((x) => x === 2),
	);
}
class Sub extends Array {}
class Species extends Array {
	static get [Symbol.species]() {
		out("species");
		return Array;
	}
}
holes([1, , 2, undefined, 3]);
holes([1, 2, 3]);
mutate(() => [1, 2, 3, 4, 5]);
thisArg([1, 2, 3]);
captured([1, 2, 3]);
out(thrower([1, 2, 3], 1));
out(thrower([1, 2, 3], 7));
out(nested([[1, 2, 3], [4], []]));
other([1, 2, 3]);
other(Sub.from([1, 2, 3]));
other(Species.from([1, 2, 3]));
other(new Proxy([1, 2, 3], {}));
other(new Int8Array([1, 2, 3]));
const traps = [];
other(
	new Proxy([1, 2], {
		has(t, k) {
			traps.push("has " + String(k));
			return k in t;
		},
		get(t, k) {
			traps.push("get " + String(k));
			return t[k];
		},
	}),
);
out(traps);
other({
	forEach(f) {
		f(5, 6);
	},
	map(f) {
		return [f(1)];
	},
	filter(f) {
		return [f(2)];
	},
	some: () => 1,
	find: () => 2,
});
const own = [1, 2, 3];
own.map = function (f) {
	return ["own", f(4)];
};
other(own);
const ctor = [1, 2, 3];
ctor.constructor = {
	[Symbol.species]: function Made(n) {
		this.n = n;
	},
};
try {
	const m = ctor.map((x) => x * 2);
	out(m, m.n, m.constructor.name);
} catch (e) {
	out(e.name);
}
const getter = [1, 2, 3];
Object.defineProperty(getter, 1, {
	get() {
		getter.length = 2;
		return "got";
	},
	configurable: true,
});
holesAgain(getter);
function holesAgain(a) {
	out(
		"getter",
		a.map((x) => x),
		a.length,
	);
}
try {
	out(undefined.map((x) => x));
} catch (e) {
	out(e.name);
}
const asyncs = await Promise.all(
	[1, 2].map(async (x) => {
		await null;
		return x * 2;
	}),
);
out(asyncs);
out(
	[1, 2]
		.map(function* (x) {
			yield x;
		})
		.map((g) => g.next().value),
);
out(
	[3, 4].map(function (x) {
		return arguments.length + x;
	}),
	[3, 4].map((x, ...rest) => rest.length),
);
out(
	[1, 2, 3].map((x, i, all, more) => more),
	[
		[1, 2],
		[3, 4],
	].map(([a, b]) => a + b),
	[{ a: 1 }].map(({ a, b = 5 }) => a + b),
);
out(
	[1, 2].map((x = 3) => x),
	[undefined].map((x = 3) => x),
);

const note = (...values) => log.push(values.map(String).join(" "));
function throwsPrimitive(a, at) {
	let n = 0;
	try {
		a.forEach((x, i) => {
			if (i === at) throw x;
			n += x;
		});
		note("none", n);
	} catch (e) {
		note("caught", e, n);
	}
	return n;
}
function throwsPastFinally(a, at) {
	let n = 0;
	try {
		a.map((x, i) => {
			if (i === at) throw { x };
			return x;
		});
		return "ret";
	} catch ({ x }) {
		n = x;
	} finally {
		note("fin", n);
	}
	return n;
}
function throwsInHandler(a, b) {
	try {
		a.forEach((x) => {
			if (x > 2) throw "big" + x;
		});
	} catch (e) {
		b.forEach((y) => {
			note(e, y);
			if (y === 7) throw "seven";
		});
	}
	return 1;
}
function rethrows(a, b) {
	try {
		return throwsInHandler(a, b);
	} catch (e) {
		return a
			.filter((x) => {
				if (x === 99) throw e;
				return e.length > x;
			})
			.join();
	}
}
function throwsInLoop(a) {
	for (const k of [1, 2, 3]) {
		try {
			const r = a.reduce((s, x) => {
				if (x === k) throw s;
				return s + x;
			}, 0);
			note("r", r);
		} catch (e) {
			note("e", k, e);
			continue;
		} finally {
			note("f", k);
		}
	}
}
function onlyFinally(a) {
	try {
		a.some((x) => {
			throw x;
		});
	} finally {
		note("only finally");
	}
}
function throwsOrFails(a) {
	try {
		a.forEach((x) => {
			if (x === 1) null.p;
			if (x === 2) throw "two";
		});
	} catch (e) {
		return e instanceof TypeError ? "type" : e;
	}
	return "ok";
}
function sharesHandler(a, b) {
	try {
		a.forEach((x) => {
			if (x === b) throw 1;
		});
		b.forEach((x) => {
			if (x) throw 2;
		});
	} catch (e) {
		return e;
	}
	return 0;
}
function catchesInside(a) {
	let last;
	a.forEach((x) => {
		try {
			a.forEach((y) => {
				if (y === x) throw y;
				last = y;
			});
		} catch (e) {
			note("in", e, last);
		}
	});
}
function* inGenerator(a) {
	try {
		yield 1;
		a.forEach((x) => {
			if (x === 2) throw x;
		});
		yield 2;
	} catch (e) {
		yield "g" + e;
	}
}
async function inAsync(a) {
	try {
		await 1;
		a.forEach((x) => {
			if (x === 2) throw x;
		});
		return 2;
	} catch (e) {
		await 2;
		return "s" + e;
	}
}
function tellsWhere(a, b, call) {
	let at = "start",
		kept;
	try {
		at = "first";
		a.forEach((x) => {
			if (x === 2) throw x;
		});
		at = "between";
		kept = b.map((x) => {
			if (x === 0) throw "none";
			return call(x);
		});
		at = "after";
		b.forEach((x) => {
			if (x === 9) throw x;
		});
		at = "end";
		call(at);
	} catch (e) {
		return [at, kept, e];
	}
	return [at, kept];
}
const same = (x) => x,
	fails = () => {
		throw "failed";
	},
	failsAtEnd = (x) => {
		if (x === "end") throw "last";
		return x;
	};
const A = [1, 2, 3],
	P = new Proxy(A, {});
for (const a of [A, P]) {
	for (const at of [0, 2, 5]) {
		throwsPrimitive(a, at);
		note(throwsPastFinally(a, at));
	}
	note(throwsInHandler(a, [5, 6]));
	note(rethrows(a, [7, 8]));
	note(rethrows([1], [7]));
	throwsInLoop(a);
	try {
		onlyFinally(a);
	} catch (e) {
		note("out", e);
	}
	note(throwsOrFails(a), throwsOrFails([2]), throwsOrFails([3]));
	note(sharesHandler(a, 2), sharesHandler(a, [0, 1]), sharesHandler(a, [0]));
	note(tellsWhere(a, [1], same), tellsWhere([1], a, same), tellsWhere([1], [1, 0], same));
	note(
		tellsWhere([1], a, fails),
		tellsWhere([1], [1, 9], same),
		tellsWhere([], a, failsAtEnd),
	);
	catchesInside(a);
	note([...inGenerator(a)], [...inGenerator([1])]);
	note(await inAsync(a), await inAsync([1]));
}

console.log(log.join("\n"));
