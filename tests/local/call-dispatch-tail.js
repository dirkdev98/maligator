"use strict";

function callValue(callee, value) {
	return callee(value);
}

function callMethod(receiver, value) {
	return receiver.run(value);
}

function exercise(invoke) {
	try {
		return invoke();
	} catch (error) {
		return [error.name, error.message === "callback failed"];
	}
}

function operation(prefix) {
	return function (value) {
		if (typeof globalThis.gc === "function") globalThis.gc();
		if (value.fail) throw new RangeError("callback failed");
		return [prefix, this && this.label, value.label];
	};
}

const compiled = operation("closure");
const bound = compiled.bind({ label: "bound" });
const proxied = new Proxy(compiled, {
	apply(target, receiver, args) {
		return ["proxy", Reflect.apply(target, receiver, args)];
	},
});
const payload = { label: "argument" };
const receiver = { label: "receiver", run: compiled };

const array = [];
array.run = Array.prototype.push;
const pushed = callMethod(array, payload);
Object.defineProperty(array, "length", { writable: false });
const refused = exercise(() => callMethod(array, payload));

console.log(
	JSON.stringify([
		callMethod(receiver, payload),
		callValue(compiled, payload),
		exercise(() => callMethod(receiver, { fail: true })),
		exercise(() => callValue(compiled, { fail: true })),
		callMethod({ label: "alternate", run: proxied }, payload),
		callMethod({ label: "ignored", run: bound }, payload),
		callValue(Object.keys, payload),
		[pushed, refused, array[0].label],
		exercise(() => callValue(Object.keys, null)),
		exercise(() => callMethod({ run: 3 }, payload)),
	]),
);
