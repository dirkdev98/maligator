// A value used as a computed name is converted to a property key, which calls its own
// `Symbol.toPrimitive` with the value as `this`. The hook reaches a global through the global
// object that the rest of the program doesn't show.
globalThis[Symbol.toPrimitive] = function () {
	return `k${typeof this.structuredClone}`;
};
console.log({ kfunction: "found" }[globalThis]);
