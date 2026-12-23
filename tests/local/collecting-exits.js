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
// The native test defines this to see that the garbage in between is collected, by the name of where it is made.
const churning = globalThis.churning ?? (() => {});
const churn = (where) => {
	let last;
	churning(where, false);
	for (let i = 0; i < 12; i++) last = { i, list: [i, "s" + i] };
	churning(where, true);
	return last.list.length;
};
class Source {
	constructor(tag, reader) {
		this.tag = tag;
		this.reader = reader;
	}
	get value() {
		effect("value");
		churn("a getter read by " + this.reader);
		return { from: "getter " + this.tag, n };
	}
	get bad() {
		effect("bad");
		churn("a getter read by " + this.reader);
		throw new RangeError(
			"bad " + this.tag + churn("a throw in a getter read by " + this.reader),
		);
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
		churn("try");
		own.push(source.bad);
	} catch (error) {
		churn("catch");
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
			churn("finally after a throw");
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
		churn("finally after a return");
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
					churn("a step of an iterator");
					return { done: at > 5, value: { at: at++ } };
				},
				return() {
					effect("close");
					churn("the close of an iterator");
					log.push([held, at]);
					if (refuse)
						throw new TypeError(
							"refused " + churn("a throw in the close of an iterator"),
						);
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
				if (fail) throw new RangeError("body " + churn("a throw in the body of a loop"));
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
	churn("a resumed generator");
	try {
		const next = yield [sent, source.value, size];
		yield [own, next, source.bad];
	} catch (error) {
		churn("catch in a generator");
		yield [own, error.message, size];
	} finally {
		effect("ended");
		churn("finally in a generator");
		log.push([own, size, "ended"]);
	}
}
function drive(finish) {
	const running = steps(new Source("generator", "a generator"));
	const seen = [
		running.next(),
		running.next({ sent: churn("a generator suspended in its body") }),
	];
	churn("a generator suspended in try");
	if (finish === "return") seen.push(running.return({ early: n }));
	else if (finish === "throw")
		seen.push(
			running.throw(new RangeError("sent " + churn("a throw sent to a generator"))),
			running.next(),
		);
	else seen.push(running.next([n]), running.next(), running.next());
	return seen;
}
async function* stream() {
	const own = { n };
	try {
		for (let i = 0; i < 4; i++) {
			await churn("an async generator");
			churn("an async generator after its await");
			yield { i, own };
		}
	} finally {
		effect("stream");
		churn("finally in an async generator");
		log.push([own, "stream"]);
	}
}
async function waits(source) {
	const own = [{ n }],
		size = n * 1.25;
	own.push(await source.value);
	effect("resumed");
	churn("a resumed async function");
	try {
		await Promise.reject(source.value);
	} catch (error) {
		churn("catch in an async function");
		own.push(error);
	} finally {
		effect("before await");
		await null;
		effect("after await");
		churn("finally in an async function");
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
			churn("a callback of reduce");
			return { total: next.total, last: sum };
		},
		{ total: n },
	),
	[3, 1, 2]
		.map((item) => ({ item }))
		.sort((left, right) => {
			churn("a callback of sort");
			return left.item - right.item;
		}),
	[{ item: n }].flatMap((item, at, list) => {
		effect("flatMap");
		churn("a callback of flatMap");
		return [item, at, list];
	}),
];
const show = (name, value) => console.log(name, JSON.stringify(value));
for (let round = 0; round < 2; round++) {
	show("getter", getter(new Source(round, "a function"), 1.5));
	show("throw", thrown(new Source(round, "a function"), 1.5));
	show("finally", [
		cleanup(new Source(round, "a function")),
		returned(new Source(round, "a function")),
	]);
	show("close", [
		closed(false, false),
		closed(false, true),
		closed(true, false),
		closed(true, true),
	]);
	show("generator", [drive("end"), drive("return"), drive("throw")]);
	show("callbacks", callbacks());
}
const waiting = waits(new Source("async", "an async function"));
effect("suspended");
churn("a suspended async function");
waiting.then((all) => {
	show("async", all);
	show("log", log);
});
