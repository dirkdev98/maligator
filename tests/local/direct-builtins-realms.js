"use strict";
// Methods of one realm on the objects of another. What they make and throw is of their own realm.
const foreign = $262.createRealm().global;
const output = [];
const names = ["Map", "Set", "WeakMap", "Array", "Int32Array"];
const realmOf = (value) => {
	if (value === null || typeof value !== "object") return String(value);
	if (value instanceof Object) return "own";
	return value instanceof foreign.Object ? "foreign" : "none";
};
const invalidReceiver = (method, realm) => {
	try {
		return ["returned", realmOf(method.call(null))];
	} catch (error) {
		return [
			"threw",
			realmOf(error),
			Object.getPrototypeOf(error) === realm.TypeError.prototype,
		];
	}
};
const makers = {
	Map: (realm) => new realm.Map([["a", 1]]),
	Set: (realm) => new realm.Set(["a"]),
	WeakMap: (realm) => new realm.WeakMap(),
	Array: (realm) => realm.Array.of("a", 2, "b"),
	Int32Array: (realm) => realm.Int32Array.of(1, 2, 3, 4),
};
const methods = {
	Map: [
		["get", "a"],
		["set", "b", 2],
		["has", "b"],
		["delete", "a"],
	],
	Set: [
		["add", "b"],
		["has", "b"],
		["delete", "a"],
	],
	WeakMap: [
		["set", output, 1],
		["get", output],
		["set", 1, 1],
	],
	Array: [
		["push", "c"],
		["push", 1, 2],
		["at", -1],
		["includes", "b"],
		["indexOf", 2],
		["fill", 0, 3],
	],
	Int32Array: [
		["fill", 7, 1],
		["set", foreign.Array.of(5, 6)],
		["set", [8, 9], 1],
	],
};
for (const name of names)
	for (const [ofMethod, ofReceiver] of [
		[globalThis, foreign],
		[foreign, globalThis],
		[foreign, foreign],
	]) {
		const receiver = makers[name](ofReceiver);
		// The receiver's own property is the method, so a call names it as usual.
		for (const [method, ...args] of methods[name]) {
			receiver[method] = ofMethod[name].prototype[method];
			let answer;
			try {
				answer =
					args.length === 1
						? receiver[method](args[0])
						: receiver[method](args[0], args[1]);
			} catch (error) {
				answer = error;
			}
			output.push(answer === receiver ? "receiver" : realmOf(answer));
		}
		const content = name === "WeakMap" ? "" : [...receiver].join("/");
		output.push(
			content,
			...invalidReceiver(ofMethod[name].prototype[methods[name][0][0]], ofMethod),
		);
	}
for (const source of [[1, 2], foreign.Array.of(1, 2)])
	for (const realm of [globalThis, foreign])
		output.push(
			realmOf(realm.Array.from(source)),
			realmOf(new realm.Int8Array(source)),
			realmOf(realm.Int8Array.from(source)),
			realm.Int8Array.from(source).join("/"),
		);
console.log(output.join());
