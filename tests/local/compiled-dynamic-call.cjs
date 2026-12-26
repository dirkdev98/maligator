function make(offset) {
	return function captured(value, missing) {
		return [offset.name, value.name, typeof missing];
	};
}

function invoke(target, first, second) {
	return target(first, second);
}

function method(target, value) {
	return { target }.target(value);
}

function construct(target, value) {
	return new target(value);
}

function spread(target, args) {
	return target(...args);
}

function sloppy() {
	return this === globalThis;
}

function strict() {
	"use strict";
	return this;
}

function mapped(value) {
	arguments[0] = 23;
	return [value, arguments.length, arguments[1]];
}

function rest(value, ...tail) {
	return [value, tail];
}

function Receiver(value) {
	return { value, name: new.target?.name };
}

class Named {
	constructor(value) {
		this.value = value;
	}
}

function throwing() {
	throw new Error("from callback");
}

function errorOf(callback, message = (error) => error.message) {
	try {
		callback();
	} catch (error) {
		return [error.name, message(error)];
	}
}

function* generate(value) {
	yield value.label;
	return "done";
}

async function* asyncGenerate(value) {
	yield await value.label;
	return "done";
}

async function resolve(value) {
	return (await value).label;
}

async function reject() {
	throw new Error("async callback");
}

function recurse(target) {
	return target(target);
}

function stackFrames(target) {
	try {
		return invoke(target);
	} catch (error) {
		return error.stack
			.split("\n")
			.slice(1, 3)
			.map((line) => line.trim().split(" ")[1]);
	}
}

async function main() {
	const namesClass = (error) => /\bNamed\b/.test(error.message);
	const first = make({ name: "first" });
	const second = make({ name: "second" });
	String.prototype.observeReceiver = function () {
		return [typeof this, this.valueOf()];
	};
	function primitiveMethod(key) {
		return "value"[key]();
	}
	const proxy = new Proxy(strict, {
		apply(target, receiver, args) {
			return [Reflect.apply(target, receiver, args).target === proxy, args[0]];
		},
	});
	const generator = invoke(generate, { label: "generator" });
	const asyncGenerator = invoke(asyncGenerate, { label: "async generator" });
	console.log(
		JSON.stringify({
			captures: [
				method(first, { name: "argument" }),
				invoke(second, { name: "argument" }),
				invoke(first, { name: "extra" }, "present"),
			],
			receivers: [
				invoke(sloppy),
				invoke(strict) === undefined,
				method(strict).target === strict,
				primitiveMethod("observeReceiver"),
			],
			bindings: [
				invoke(mapped, 1, 2),
				method(mapped, 1),
				invoke(rest, 1, 2),
				spread(rest, [1, 2, 3]),
			],
			newTarget: [invoke(Receiver, 5), construct(Receiver, 6), construct(Named, 7).value],
			errors: [
				errorOf(() => invoke(Named), namesClass),
				errorOf(() => method(Named), namesClass),
				errorOf(() => spread(Named, []), namesClass),
				errorOf(() => invoke(throwing)),
			],
			wrappers: [
				invoke(rest.bind(null, 5), 6, 7),
				method(proxy, 8),
				invoke(Math.max, 9, 10),
			],
			generators: [
				generator.next(),
				generator.next(),
				await asyncGenerator.next(),
				await asyncGenerator.next(),
			],
			promises: [
				await invoke(resolve, { label: "async result" }),
				await invoke(reject).catch((error) => error.message),
			],
			stack: stackFrames(throwing),
			overflow: errorOf(
				() => invoke(recurse, recurse),
				() => null,
			),
		}),
	);
}

main();
