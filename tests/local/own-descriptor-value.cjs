function optional(object, key) {
	return Object.getOwnPropertyDescriptor(object, key)?.value;
}

function plain(object, key) {
	return Object.getOwnPropertyDescriptor(object, key).value;
}

function nested(object, key) {
	return Object.getOwnPropertyDescriptor(object, key)?.value.name;
}

function keepDescriptor(object, key) {
	const descriptor = Object.getOwnPropertyDescriptor(object, key);
	return [descriptor.value, descriptor.writable];
}

function mappedArgumentMatchesDescriptor(value) {
	value += 1;
	const descriptor = Object.getOwnPropertyDescriptor(arguments, "0");
	return descriptor.writable && optional(arguments, "0") === descriptor.value;
}

function strictArgument(value) {
	"use strict";
	return optional(arguments, "0");
}

function capture(run) {
	try {
		return run();
	} catch (error) {
		return error;
	}
}

function errorKind(run) {
	return capture(run) instanceof TypeError;
}

const symbol = Symbol();
const target = { id: { name: "item" }, [symbol]: 15, nil: null, void: undefined };
console.log(
	optional(target, "id") === target.id,
	plain(target, symbol),
	...keepDescriptor(target, symbol),
);
console.log(
	optional(target, "absent"),
	optional(target, "nil"),
	optional(target, "void"),
);
console.log(
	nested(target, "id"),
	nested(target, "absent"),
	errorKind(() => nested(target, "nil")),
);
const absentError = capture(() => plain(target, "absent"));
const materializedError = capture(() => {
	const descriptor = Object.getOwnPropertyDescriptor(target, "absent");
	if (descriptor) Object.keys(descriptor);
	return descriptor.value;
});
console.log(
	absentError instanceof TypeError,
	absentError.message === materializedError.message,
);

const keyEffects = [];
const key = {
	[Symbol.toPrimitive](hint) {
		keyEffects.push(hint);
		return "id";
	},
};
console.log(
	errorKind(() => optional(null, key)),
	errorKind(() => plain(undefined, key)),
	keyEffects.length,
);
console.log(optional(target, key) === target.id, keyEffects.join(","));
const keyError = new Error("property key");
console.log(
	capture(() =>
		optional(target, {
			toString() {
				throw keyError;
			},
		}),
	) === keyError,
);

const array = [, 20];
const typed = new Uint8Array([30]);
console.log(
	optional("text", 0),
	optional("text", "length"),
	optional(array, 0),
	plain(array, 1),
);
console.log(
	optional(typed, "0"),
	optional(typed, "-0"),
	strictArgument(24),
	mappedArgumentMatchesDescriptor(40),
);

const events = [];
const proxy = new Proxy(
	{},
	{
		getOwnPropertyDescriptor(_object, name) {
			events.push(name);
			if (name !== "id") return undefined;
			return {
				get configurable() {
					events.push("configurable");
					return true;
				},
				get value() {
					events.push("value");
					return 50;
				},
			};
		},
	},
);
console.log(optional(proxy, "id"), optional(proxy, "absent"), events.join(","));
const incompatible = new Proxy(Object.freeze({ id: 1 }), {
	getOwnPropertyDescriptor() {
		return { value: 2, configurable: true };
	},
});
console.log(errorKind(() => optional(incompatible, "id")));

const getter = () => {
	throw new Error("target getter ran");
};
const accessor = Object.defineProperty({}, "id", { get: getter });
console.log(optional(accessor, "id"), plain(accessor, "id"));
if (process.env.MAL_PRIMORDIALS === "mutable") {
	Object.defineProperty(Object.prototype, "value", { value: 60, configurable: true });
	console.log(optional(accessor, "id"), optional(target, symbol));
	delete Object.prototype.value;
	Object.defineProperty(Object.prototype, "value", {
		configurable: true,
		get() {
			return this.get === getter ? 61 : 0;
		},
	});
	console.log(plain(accessor, "id"), optional(accessor, "absent"));
	delete Object.prototype.value;
	Object.getOwnPropertyDescriptor = (_object, key) => ({ value: key });
	console.log(optional(target, "replacement"));
}
