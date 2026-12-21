"use strict";

function call(target, argument) {
	return target(argument);
}

function method(text, start, end, extra) {
	return text.slice(start, end, extra);
}

function sliceAll(text) {
	return text.slice();
}

function receiverCall(receiver, argument) {
	return receiver.run(argument);
}

function catchTypeError(run) {
	try {
		run();
		return "returned";
	} catch (error) {
		return error.name;
	}
}

function compare(left, right) {
	return [left === right, left !== right];
}

function loose(left, right) {
	return [left == right, left != right];
}

function plus(left, right) {
	return left + right;
}

const saved = String.prototype.slice;
let warmed;
for (let i = 0; i < 80; i++) warmed = method("port", 1, 3);
let replaced;
try {
	String.prototype.slice = function (start, end) {
		return [this, start, end];
	};
	replaced = method("port", 1, 3);
} finally {
	String.prototype.slice = saved;
}

const piece = "café".repeat(90);
const cons = piece + piece;
const flat = "café".repeat(180);
const wide = JSON.parse('"\u0100' + flat + '\u0100"').slice(1, -1);
const other = (flat + "x").slice(1);
const big = 2n ** 80n;

console.log(
	JSON.stringify({
		arguments: [
			sliceAll("port"),
			method("port", 1, 3, 99),
			call(saved.bind("port", 1), 3),
			Reflect.apply(saved, "port", [1, 3]),
		],
		replacement: [warmed, replaced, method("port", 1, 3)],
		receiver: [
			catchTypeError(() => call(Map.prototype.get, "key")),
			receiverCall({ run: saved, toString: () => "port" }, 1),
		],
		throwing: [
			catchTypeError(() => receiverCall({ run: RegExp.prototype.exec }, "port")),
			receiverCall({ run: saved, toString: () => "port" }, { valueOf: () => 1 }),
		],
		strings: [compare(cons, flat), compare(wide, flat), compare(wide, other)],
		nullish: [
			loose(null, undefined),
			loose("port", null),
			loose(
				{
					valueOf() {
						throw new Error("unexpected coercion");
					},
				},
				undefined,
			),
			loose({ valueOf: () => 3 }, 3),
		],
		addition: [plus(piece, piece) === flat, plus("port", 3), plus(0.25, 1)],
		numbersAndBigInts: [
			compare(NaN, NaN),
			compare(-0, 0),
			compare(1.25, 1.25),
			compare(big, BigInt(big.toString())),
			compare(1n, 1),
		],
	}),
);
