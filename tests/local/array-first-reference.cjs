"use strict";
// Arrays that hold only numbers until an object is pushed, at several ages of the array and the value.
const kept = [];
function churn(turns) {
	let last;
	for (let turn = 0; turn < turns; turn++) last = { turn, text: `${turn}` };
	return last;
}
function pushAll(target, values) {
	let length = 0;
	for (let at = 0; at < values.length; at++) length = target.push(values[at]);
	return length;
}
const show = (list) =>
	list
		.map((item) =>
			item !== null && typeof item === "object" ? `{${item.id}}` : String(item),
		)
		.join();

for (let round = 0; round < 40; round++) {
	const numbers = [1, 2.5, round];
	const empty = [];
	kept.push(numbers, empty);
	churn(round % 7 === 0 ? 3000 : 10);
	const young = { id: `n${round}` };
	const lengths = [
		pushAll(numbers, [young, 7, { id: "after" }]),
		pushAll(empty, [undefined, null, { id: `e${round}` }, "text"]),
	];
	if (round % 10 === 0) console.log(round, lengths.join("/"), show(numbers), show(empty));
}
churn(20000);
let intact = 0;
for (let at = 0; at < kept.length; at += 2) {
	if (kept[at][3].id === `n${at / 2}` && kept[at + 1][2].id === `e${at / 2}`) intact++;
}
console.log("kept", intact, kept.length);

function attempt(name, action) {
	try {
		console.log(name, action());
	} catch (error) {
		console.log(name, error.name);
	}
}
const pushOne = (target, value) => target.push(value);
attempt("plain", () => pushOne([1], { id: 1 }));
attempt("frozen", () => pushOne(Object.freeze([1]), { id: 1 }));
attempt("sealed", () => pushOne(Object.seal([1]), { id: 1 }));
attempt("fixed length", () =>
	pushOne(Object.defineProperty([1], "length", { writable: false }), { id: 1 }),
);
attempt("array-like", () => {
	const target = { length: 2, push: Array.prototype.push };
	return [pushOne(target, { id: 1 }), target.length, target[2].id].join();
});
class Log extends Array {}
attempt("subclass", () => {
	const log = new Log();
	pushOne(log, { id: 1 });
	return [log.length, log[0].id, log instanceof Log].join();
});
