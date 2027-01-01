"use strict";
// Every turn of a loop and every block has variables of its own, which closures keep.
function counters(count) {
	const made = [];
	for (let turn = 0, step = 1; turn < count; turn += step) {
		let total = turn;
		made.push({
			add: (by) => (total += by),
			turn: () => turn++,
			read: () => `${turn}:${total}`,
		});
	}
	return made;
}
const first = counters(4);
first[1].add(10);
first[1].turn();
first[3].add(first[0].add(5));
console.log(first.map((one) => one.read()).join(" "));

const kept = [];
for (let round = 0; round < 3000; round++) {
	let value = { round };
	let text = `t${round}`;
	const swap = () => ([value, text] = [text, value]);
	if (round % 100 === 0) kept.push({ swap, read: () => [value, text] });
	swap();
}
console.log(
	kept.every(
		(one, at) => one.read()[0] === `t${at * 100}` && one.read()[1].round === at * 100,
	),
);

function early(read) {
	for (let turn = 0; turn < 2; turn++) {
		const peek = () => later;
		if (read === turn) {
			try {
				peek();
			} catch (error) {
				console.log(turn, error.name);
			}
		}
		let later = `set ${turn}`;
		later += "!";
		console.log(peek());
	}
}
early(0);
early(1);

const classes = [];
for (let at = 0; at < 3; at++) {
	classes.push(
		class Named {
			static self = () => Named;
			static #hidden = at;
			static bump() {
				return ++Named.#hidden;
			}
		},
	);
}
classes[2].bump();
console.log(classes.map((one) => `${one.self() === one} ${one.bump()}`).join());

function* lazily(items) {
	for (let at = 0; at < items.length; at++) {
		let item = items[at];
		const change = () => (item = `${item}${at}`);
		yield change;
		yield item;
	}
}
const seen = [];
for (const part of lazily(["a", "b"]))
	seen.push(typeof part === "function" ? part() : part);
console.log(seen.join());
