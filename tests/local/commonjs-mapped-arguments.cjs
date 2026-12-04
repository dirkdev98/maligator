function parameterWrite(value) {
	value = 9;
	return arguments[0];
}

function argumentWrite(value) {
	arguments[0] = 12;
	return value;
}

function changeMappedLength(value) {
	const own = Object.hasOwn(arguments, 0);
	arguments.length += 2;
	const change = () => {
		value = 11;
	};
	change();
	const previous = arguments[0];
	arguments[0] = 17;
	return [
		arguments.length,
		own,
		Object.hasOwn(arguments, 0),
		previous,
		value,
		arguments[0],
	];
}

function retainedArguments(value) {
	const read = () => () => [
		arguments.length,
		Object.hasOwn(arguments, 0),
		arguments[0],
		value,
	];
	const write = (next) => {
		arguments.length += 2;
		arguments[0] = next;
	};
	return [read(), write];
}

function siblingArrows() {
	const [readMissing, writeMissing] = retainedArguments();
	const [readMapped, writeMapped] = retainedArguments(undefined);
	const before = [readMissing(), readMapped()];
	writeMissing("pine");
	writeMapped("oak");
	return [before, readMissing(), readMapped()];
}

function writeFromArrow(value) {
	const write = () => {
		arguments[0] = 15;
	};
	write();
	return value;
}

function readFromDefaultArrow(read = () => arguments.length) {
	arguments.length = 7;
	return read();
}

function deleted(value) {
	delete arguments[0];
	value = 20;
	const missing = arguments[0];
	arguments[0] = 30;
	return [missing, value, arguments[0]];
}

function shortened(value) {
	arguments.length = 0;
	value = 8;
	const inherited = Object.create(arguments);
	const before = inherited[0];
	inherited[0] = 11;
	const shadowed = [value, inherited[0]];
	Object.defineProperty(arguments, 0, { writable: false });
	value = 14;
	return [
		arguments.length,
		Object.hasOwn(arguments, 0),
		before,
		shadowed,
		arguments[0],
		value,
	];
}

function borrowedMethods(first, second) {
	Array.prototype.reverse.call(arguments);
	const reversed = [first, second];
	Array.prototype.pop.call(arguments);
	arguments[1] = 15;
	return [reversed, second, arguments[1]];
}

function extended(first) {
	arguments.length += 2;
	first = 9;
	const extended = [arguments.length, arguments[0], arguments[1], 2 in arguments];
	Object.defineProperty(arguments, 0, { get: () => 11 });
	first = 13;
	return [extended, arguments[0], first];
}

function defaultParameter(value = 4) {
	value = 9;
	const original = arguments[0];
	arguments[0] = 12;
	return [original, value];
}

function restParameter(value, ...rest) {
	value = 9;
	const original = arguments[0];
	arguments[0] = 12;
	return [original, value, rest];
}

function destructuredParameter({ value }) {
	value = 9;
	const original = arguments[0].value;
	arguments[0] = { value: 12 };
	return [original, value];
}

function strictParameter(value) {
	"use strict";
	value = 9;
	const original = arguments[0];
	arguments[0] = 12;
	return [original, value];
}

function mutate(values) {
	values[0] = { name: "birch" };
	return values;
}

function passed(value) {
	const values = arguments;
	value = { name: "cedar" };
	const before = values[0].name;
	const same = mutate(values) === arguments;
	return [before, value.name, same];
}

function defaultRead(key = 0, value) {
	value = 9;
	return arguments[key];
}

function restRead(key, value, ...rest) {
	value = 9;
	return [arguments[key], rest];
}

function destructuredRead(key, { value }) {
	value = 9;
	return arguments[key];
}

function argumentEntries(first) {
	first = 23;
	return [
		Object.keys(arguments),
		Array.from(arguments),
		Reflect.ownKeys(arguments).map(String),
		Object.getOwnPropertyDescriptor(arguments, "length").enumerable,
		Object.getOwnPropertyDescriptor(arguments, Symbol.iterator).value ===
			Array.prototype.values,
	];
}

function replaceNamedArguments() {
	const args = arguments;
	const ownCallee = args.callee === replaceNamedArguments;
	const before = ["length", "callee", Symbol.iterator].map((key) => {
		const { writable, enumerable, configurable } = Object.getOwnPropertyDescriptor(
			args,
			key,
		);
		return [writable, enumerable, configurable];
	});
	args.callee = 12;
	const overwritten = args.callee;
	delete args.length;
	delete args.callee;
	args.extra = 3;
	args.callee = 7;
	args.length = 1;
	args[Symbol.iterator] = function* () {
		yield this.callee;
	};
	return [ownCallee, before, overwritten, Reflect.ownKeys(args).map(String), [...args]];
}

function readCallee(args) {
	try {
		return typeof args.callee;
	} catch (error) {
		return error.name;
	}
}

function unmappedCallee(args) {
	const desc = Object.getOwnPropertyDescriptor(args, "callee");
	const initial = [
		readCallee(args),
		desc.get === desc.set,
		desc.enumerable,
		desc.configurable,
	];
	Object.defineProperty(args, "length", { writable: false });
	return [
		initial,
		readCallee(args),
		Reflect.deleteProperty(args, "callee"),
		Reflect.defineProperty(args, "callee", { value: 1 }),
	];
}

function frozenSlots(first) {
	first = 9;
	Object.freeze(arguments);
	first = 12;
	return [arguments[0], first, [...arguments], Object.isFrozen(arguments)];
}

const cases = {
	replaceNamedArguments: () => replaceNamedArguments(1, 2),
	calleeAcrossModes: () => [
		(function () {
			return readCallee(arguments);
		})(),
		(function () {
			"use strict";
			return unmappedCallee(arguments);
		})(1),
		(function (value = 2) {
			return unmappedCallee(arguments);
		})(1),
	],
	frozenSlots: () => frozenSlots(1, 2),
	entries: () => [
		argumentEntries(),
		argumentEntries(1),
		argumentEntries(1, 2, 3, 4, 5, 6, 7, 8),
	],
	parameterWrite: () => parameterWrite(1),
	argumentWrite: () => argumentWrite(1),
	changedLength: () => [
		changeMappedLength(),
		changeMappedLength(undefined),
		changeMappedLength(5, 6),
	],
	siblingArrows,
	writeFromArrow: () => [writeFromArrow(), writeFromArrow(undefined)],
	readFromDefaultArrow: () => readFromDefaultArrow(),
	deleteUnmaps: () => deleted(1),
	shortened: () => shortened(1),
	extended: () => extended(1, 2),
	borrowedMethods: () => borrowedMethods(1, 2),
	defaults: () => [defaultParameter(1), defaultParameter()],
	rest: () => restParameter(1, 2, 3),
	destructuring: () => destructuredParameter({ value: 1 }),
	strict: () => strictParameter(1),
	passed: () => passed({ name: "ash" }),
	nonSimpleReads: () => [
		defaultRead(1, 3),
		restRead(1, 3, 5),
		destructuredRead(1, { value: 3 }),
	],
};

for (const [name, run] of Object.entries(cases)) {
	console.log(`${name}:${JSON.stringify(run())}`);
}
