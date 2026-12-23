// Collects in every kind of exit of compiled code: a getter, a throw, the cleanup of an iterator and of a handler, a
// suspension and a callback. Each prints what was live around it.
"use strict";

const n = +(process.argv[2] ?? 7);
const log = [];
let effects = 0;
// Every effect has the next number, so one that ran twice or not at all shifts the rest.
const effect = (name) => {
	log.push(name + " " + ++effects);
};
// The native test defines this to see that the garbage in between is collected.
const churning = globalThis.churning ?? (() => {});
const churn = () => {
	let last;
	churning(false);
	for (let i = 0; i < 12; i++) last = { i, list: [i, "s" + i] };
	churning(true);
	return last.list.length;
};
class Source {
	constructor(tag) {
		this.tag = tag;
	}
	get value() {
		effect("value");
		churn();
		return { from: "getter " + this.tag, n };
	}
	get bad() {
		effect("bad");
		churn();
		throw new RangeError("bad " + this.tag + churn());
	}
}
function getter(source, scale) {
	const own = { tag: "own " + n },
		size = n * scale;
	const got = source.value;
	return [own, size, got, source.value, [size, own]];
}
function thrown(source, scale) {
	const own = [n, scale],
		size = n * scale;
	try {
		churn();
		own.push(source.bad);
	} catch (error) {
		churn();
		return [own, size, error.message];
	}
}
function cleanup(source) {
	const own = { n },
		size = n * 2.5;
	let seen = "none";
	try {
		try {
			return source.bad;
		} finally {
			effect("finally");
			churn();
			seen = [own, "finally", size];
		}
	} catch (error) {
		return [seen, own, error.message];
	}
}
function returned(source) {
	const own = { n };
	try {
		return [source.value, own];
	} finally {
		effect("returned");
		churn();
		log.push([own, "returned"]);
	}
}
function items(refuse) {
	let at = 0;
	const held = { closed: n };
	return {
		[Symbol.iterator]() {
			return {
				next() {
					effect("next");
					churn();
					return { done: at > 5, value: { at: at++ } };
				},
				return() {
					effect("close");
					churn();
					log.push([held, at]);
					if (refuse) throw new TypeError("refused " + churn());
					return {};
				},
			};
		},
	};
}
function closed(refuse, fail) {
	const own = [{ n }],
		size = n * 0.5;
	try {
		for (const item of items(refuse)) {
			own.push(item);
			if (item.at === 2) {
				if (fail) throw new RangeError("body " + churn());
				break;
			}
		}
		const [first, second] = items(refuse);
		own.push(first, second);
	} catch (error) {
		return [own, size, error.message];
	}
	return [own, size];
}
function* steps(source) {
	const own = { n },
		size = n * 1.5;
	const sent = yield own;
	churn();
	try {
		const next = yield [sent, source.value, size];
		yield [own, next, source.bad];
	} catch (error) {
		churn();
		yield [own, error.message, size];
	} finally {
		effect("ended");
		churn();
		log.push([own, size, "ended"]);
	}
}
function drive(finish) {
	const running = steps(new Source("generator"));
	const seen = [running.next(), running.next({ sent: churn() })];
	if (finish === "return") seen.push(running.return({ early: n }));
	else if (finish === "throw")
		seen.push(running.throw(new RangeError("sent " + churn())), running.next());
	else seen.push(running.next([n]), running.next(), running.next());
	return seen;
}
async function* stream() {
	const own = { n };
	try {
		for (let i = 0; i < 4; i++) {
			await churn();
			yield { i, own };
		}
	} finally {
		effect("stream");
		churn();
		log.push([own, "stream"]);
	}
}
async function waits(source) {
	const own = [{ n }],
		size = n * 1.25;
	own.push(await source.value);
	churn();
	try {
		await Promise.reject(source.value);
	} catch (error) {
		churn();
		own.push(error);
	} finally {
		effect("before await");
		await null;
		effect("after await");
		churn();
	}
	for await (const item of stream()) {
		own.push(item);
		if (item.i === 1) break;
	}
	try {
		own.push(await source.bad);
	} catch (error) {
		own.push(error.message);
	}
	return [own, size];
}
const callbacks = () => [
	[1, 2, 3].reduce(
		(sum, item) => {
			const next = { total: sum.total + item };
			effect("reduce");
			churn();
			return { total: next.total, last: sum };
		},
		{ total: n },
	),
	[3, 1, 2]
		.map((item) => ({ item }))
		.sort((left, right) => {
			churn();
			return left.item - right.item;
		}),
	[{ item: n }].flatMap((item, at, list) => {
		effect("flatMap");
		churn();
		return [item, at, list];
	}),
];
const show = (name, value) => console.log(name, JSON.stringify(value));
for (let round = 0; round < 2; round++) {
	show("getter", getter(new Source(round), 1.5));
	show("throw", thrown(new Source(round), 1.5));
	show("finally", [cleanup(new Source(round)), returned(new Source(round))]);
	show("close", [
		closed(false, false),
		closed(false, true),
		closed(true, false),
		closed(true, true),
	]);
	show("generator", [drive("end"), drive("return"), drive("throw")]);
	show("callbacks", callbacks());
}
waits(new Source("async")).then((all) => {
	show("async", all);
	show("log", log);
});
