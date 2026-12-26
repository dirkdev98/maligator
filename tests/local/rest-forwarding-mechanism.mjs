function target(a = 0, b = 0, c = 0) {
	return a * 100 + b * 10 + c;
}
function spread(...args) {
	return target(...args);
}
function dynamic(fn, ...args) {
	return fn(...args);
}
function apply(...args) {
	return target.apply(null, args);
}
function prefix(first, ...args) {
	return target(first, ...args);
}
function repeated(fn, first, ...args) {
	let result = 0;
	for (let i = 0; i < 2; i++) result += fn(first, ...args);
	return result;
}
for (let i = 0; i < 10; i++) {
	if (spread() !== 0) throw new Error("empty spread");
	if (spread(1, 2, 3) !== 123) throw new Error("spread argument order");
	if (dynamic(target, 1, 2, 3) !== 123) throw new Error("dynamic spread argument order");
	if (apply(1, 2, 3) !== 123) throw new Error("apply argument order");
	if (prefix(1, 2, 3) !== 123) throw new Error("prefixed spread argument order");
	if (repeated(target, 1, 2, 3) !== 246)
		throw new Error("repeated spread argument order");
}
class ConstructorFirst {
	constructor(...args) {
		this.value = target(...args);
	}
}
class ConstructorSecond {
	constructor(first, ...args) {
		this.value = target(first, ...args);
	}
}
for (let i = 0; i < 10; i++) {
	const Constructor = i & 1 ? ConstructorFirst : ConstructorSecond;
	if (new Constructor(1, 2, 3).value !== 123)
		throw new Error("constructor argument order");
}
console.log("rest-forwarding-mechanism PASS");
