function objectPrototype(x) {
	return Object.getPrototypeOf({ x });
}

function reflectPrototype(effect) {
	return Reflect.getPrototypeOf({ x: effect() });
}

function changedPrototype(x, mutate) {
	const input = { x };
	mutate(input);
	return Object.getPrototypeOf(input);
}

function customLiteralPrototype(x) {
	return Object.getPrototypeOf({ x, __proto__: null });
}

let effects = 0;
console.log(objectPrototype(1) === Object.prototype);
console.log(reflectPrototype(() => ++effects) === Object.prototype, effects);
console.log(Object.getPrototypeOf({}) === Object.prototype);
console.log(changedPrototype(1, (object) => Object.setPrototypeOf(object, null)));
console.log(customLiteralPrototype(1));
if (process.env.MAL_PRIMORDIALS === "mutable") {
	Object.getPrototypeOf = (object) => object.x + 1;
	console.log(objectPrototype(5));
}
