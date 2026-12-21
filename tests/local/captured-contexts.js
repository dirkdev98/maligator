"use strict";

const collect = globalThis.__mal_collect_garbage ?? globalThis.gc;

function loopCaptures() {
	const readers = [];
	let initial;
	for (let i = ((initial = () => i), 0), j = 10; i < 3; i++, j += 10) {
		const readOuter = () => [i, j];
		{
			let label = { value: `row-${i}` };
			readers.push(() => [readOuter(), label.value]);
			label = { value: `updated-${i}` };
		}
	}
	return [initial(), readers.map((read) => read())];
}

function errors() {
	const read = () => first;
	const write = () => (second = 2);
	const replace = () => (fixed = 7);
	const kinds = [];
	for (const attempt of [read, write, replace]) {
		try {
			attempt();
		} catch (error) {
			kinds.push(error.name);
		}
	}
	let first = 1;
	let second = 3;
	const fixed = 4;
	try {
		replace();
	} catch (error) {
		kinds.push(error.name);
	}
	return [kinds, read(), write(), first, second, fixed];
}

function* generator() {
	let left = { value: "before" };
	let right = 0;
	const read = () => [left.value, right];
	yield read;
	left = { value: "after" };
	right++;
	yield read;
}

async function suspend(release) {
	let value = { tag: "pending" };
	let count = 0;
	release(() => [value.tag, count]);
	await Promise.resolve();
	value = { tag: "ready" };
	count++;
	collect();
	return [value.tag, count];
}

async function main() {
	console.log(JSON.stringify(loopCaptures()));
	console.log(JSON.stringify(errors()));
	const sequence = generator();
	const first = sequence.next().value;
	collect();
	const before = first();
	const second = sequence.next().value;
	collect();
	console.log(JSON.stringify([before, first(), second()]));
	let read;
	const pending = suspend((current) => (read = current));
	collect();
	const waiting = read();
	console.log(JSON.stringify([waiting, await pending, read()]));
}

main().catch((error) => {
	console.error(error.stack);
	process.exitCode = 1;
});
