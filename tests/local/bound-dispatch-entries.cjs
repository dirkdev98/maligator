function invoke(fn, args, count = args.length) {
	switch (count) {
		case 0:
			return fn();
		case 1:
			return fn(args[0]);
		case 2:
			return fn(args[0], args[1]);
		case 3:
			return fn(args[0], args[1], args[2]);
		case 4:
			return fn(args[0], args[1], args[2], args[3]);
		case 5:
			return fn(args[0], args[1], args[2], args[3], args[4]);
		case 6:
			return fn(args[0], args[1], args[2], args[3], args[4], args[5]);
		case 7:
			return fn(args[0], args[1], args[2], args[3], args[4], args[5], args[6]);
		default:
			return fn(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7]);
	}
}

function strictTarget(a, b, c) {
	"use strict";
	return [this, a, b, c, arguments.length, Array.from(arguments)];
}

function sloppyTarget(value) {
	return [this === globalThis, typeof this, this.valueOf() === 13, value];
}

function viaCall(target, value) {
	return target.call({ label: "ignored" }, value);
}

function construct(target, value) {
	return new target(value);
}

class Point {
	constructor(x, y) {
		this.coordinates = [x, y];
		this.original = new.target === Point;
	}
}

function throwing(prefix, value) {
	"use strict";
	throw new Error(prefix + value);
}

function* generate(value) {
	"use strict";
	yield this.label;
	return value;
}

async function suspend(value) {
	"use strict";
	await 0;
	return [this.label, value];
}

function recur(fn, depth) {
	"use strict";
	return depth === 0 ? this.label : fn(fn, depth - 1);
}

function errorOf(callback) {
	try {
		return callback();
	} catch (error) {
		return error.name;
	}
}

async function main() {
	const args = ["a", "b", "c", "d", "e", "f", "g", "h"];
	const boundArgs = ["p", "q", "r"];
	const targets = Array.from({ length: 4 }, (_, count) =>
		strictTarget.bind(11, ...boundArgs.slice(0, count)),
	);
	const sloppyPrimitive = sloppyTarget.bind(13);
	const sloppyNull = sloppyTarget.bind(null);
	const nested = targets[1].bind(99, "nested");
	const BoundPoint = Point.bind({ coordinates: [] }, 23);
	const boundThrowing = throwing.bind(null, "value: ");
	const boundGenerator = generate.bind({ label: "yield" }, "return");
	const boundAsync = suspend.bind({ label: "await" }, 41);
	const boundRecur = recur.bind({ label: "base" });
	let result;
	for (let round = 0; round < 40; round++) {
		const generator = invoke(boundGenerator, []);
		let thrown;
		try {
			invoke(boundThrowing, [7]);
		} catch (error) {
			thrown = [
				error.message,
				/at throwing\b/.test(error.stack),
				/at invoke\b/.test(error.stack),
			];
		}
		result = {
			arguments: targets.map((target) =>
				Array.from({ length: 9 }, (_, count) => invoke(target, args, count)),
			),
			sloppy: [invoke(sloppyPrimitive, [17]), invoke(sloppyNull, [19])],
			call: viaCall(targets[1], 29),
			nested: invoke(nested, [31]),
			metadata: [nested.name, nested.length, BoundPoint.name, BoundPoint.length],
			constructor: construct(BoundPoint, 37),
			classCall: errorOf(() => invoke(BoundPoint, [37])),
			thrown,
			generator: [generator.next(), generator.next()],
			async: await invoke(boundAsync, []),
			recursion: invoke(boundRecur, [boundRecur, 20]),
		};
	}
	result.overflow = errorOf(() => invoke(boundRecur, [boundRecur, 1_000_000]));
	console.log(JSON.stringify(result));
}

main();
