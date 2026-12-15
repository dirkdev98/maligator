function check(actual, expected) {
	if (!Object.is(actual, expected))
		throw new Error(`own-slot call: ${actual} != ${expected}`);
}
const collect = globalThis.__mal_collect_garbage;
function untouched(payload) {
	const write = (o, value) => {
		o.y = value;
	};
	const o = { x: payload, y: 0 };
	const before = o.x;
	write(o, 8);
	if (typeof collect === "function") collect();
	return [before, o.x, o.y];
}
for (const payload of [11, "payload", { alive: true }]) {
	const result = untouched(payload);
	check(result[0], payload);
	check(result[1], payload);
	check(result[2], 8);
}
function primitiveUntouched(payload) {
	const write = (o) => {
		for (let value = 0; value < 3; value++) {
			o.y = (value & 255) + 1;
			o.z = -value;
			o.flag = value < 9;
		}
	};
	const o = { x: payload, y: 0, z: 0, flag: false };
	write(o);
	if (typeof collect === "function") collect();
	return [o.x, o.y, o.z, o.flag];
}
for (const payload of [11, "payload", { alive: true }]) {
	const result = primitiveUntouched(payload);
	check(result[0], payload);
	check(result[1], 3);
	check(result[2], -2);
	check(result[3], true);
}
function numericWidthJoin(steps) {
	const o = { narrow: 0, wide: 0x80000000 };
	for (let index = 0; index < steps; index++) {
		o.narrow = -index;
		o.wide = index;
	}
	if (typeof collect === "function") collect();
	return [o.narrow, o.wide];
}
for (const steps of [0, 1, 3]) {
	const result = numericWidthJoin(steps);
	check(result[0], steps === 0 ? 0 : -(steps - 1));
	check(result[1], steps === 0 ? 0x80000000 : steps - 1);
}
function mixedKindJoin(steps) {
	const o = { field: "initial" };
	for (let index = 0; index < steps; index++) o.field = index & 1 ? null : -index;
	if (typeof collect === "function") collect();
	return o.field;
}
check(mixedKindJoin(0), "initial");
check(mixedKindJoin(1), -0);
check(mixedKindJoin(2), null);

function aliased(payload) {
	const write = (a, b) => {
		a.y = 1;
		b.x = 2;
	};
	const o = { x: payload, y: 0 };
	write(o, o);
	return o.x;
}
check(aliased(11), 2);

function directSelfAlias() {
	const object = { x: 11, y: 0 };
	object.y = object;
	object.y.x = 42;
	return object.x;
}
check(directSelfAlias(), 42);

const storeAlias = (target, value) => {
	target.y = value;
};
function arrowSelfAlias() {
	const object = { x: 11, y: 0 };
	storeAlias(object, object);
	object.y.x = 42;
	return object.x;
}
check(arrowSelfAlias(), 42);

function localSelfAlias() {
	const object = { x: 11, y: 0 };
	object.y = object;
	const inner = object.y;
	inner.x = 42;
	return object.x;
}
check(localSelfAlias(), 42);

function missing() {
	const write = (o) => {
		o.y = 1;
	};
	const o = { x: 11 };
	write(o);
	return o.x;
}
function primitiveMissing() {
	const write = (o) => {
		for (let value = 0; value < 3; value++) o.y = value & 255;
	};
	const o = { x: 11 };
	write(o);
	return o.x;
}
Object.defineProperty(Object.prototype, "y", {
	set() {
		this.x = 99;
	},
	configurable: true,
});
try {
	check(missing(), 99);
	check(primitiveMissing(), 99);
} finally {
	delete Object.prototype.y;
}

function observed(o) {
	const write = (target) => {
		target.y = 1;
	};
	const before = o.x;
	write(o);
	return [before, o.x];
}
let reads = 0;
const accessor = {
	y: 0,
	get x() {
		reads++;
		if (typeof collect === "function") collect();
		return reads;
	},
};
const access = observed(accessor);
check(access[0], 1);
check(access[1], 2);
const target = { x: 11, y: 0 };
const proxy = new Proxy(target, {
	set(object, key, value) {
		object[key] = value;
		object.x = 77;
		return true;
	},
});
const trapped = observed(proxy);
check(trapped[0], 11);
check(trapped[1], 77);

function coercive() {
	const update = (o) => {
		o.y = +o.y;
	};
	const o = {
		x: 11,
		y: {
			valueOf() {
				o.x = 42;
				if (typeof collect === "function") collect();
				return 1;
			},
		},
	};
	update(o);
	return o.x;
}
check(coercive(), 42);
function binaryCoercive() {
	const update = (o) => {
		o.y = o.y + 1;
	};
	const o = {
		x: 11,
		y: {
			valueOf() {
				o.x = 42;
				if (typeof collect === "function") collect();
				return 1;
			},
		},
	};
	update(o);
	return o.x;
}
check(binaryCoercive(), 42);

function exceptional(fail) {
	const update = (o, value) => {
		o.y = value;
		if (value) throw value;
	};
	const o = { x: 11, y: 0 };
	try {
		update(o, fail);
	} catch (error) {
		check(error, fail);
	}
	return [o.x, o.y];
}
const token = { marker: "thrown" };
const thrown = exceptional(token);
check(thrown[0], 11);
check(thrown[1], token);
check(exceptional(0)[1], 0);

function primitiveUnionLifetime(flag, suffix, callback) {
	const oldValue = flag ? 17 : "old:" + suffix;
	const object = { value: oldValue };
	callback();
	object.value = flag ? undefined : "live:" + suffix;
	callback();
	return object.value;
}
function bigintUnionLifetime(flag, callback) {
	const object = { value: flag ? 12345678901234567890n : null };
	callback();
	object.value = flag ? undefined : 98765432109876543210n;
	callback();
	return object.value;
}
function collectUnionFields() {
	if (typeof collect === "function") collect();
}
check(primitiveUnionLifetime(false, "payload", collectUnionFields), "live:payload");
check(primitiveUnionLifetime(true, "payload", collectUnionFields), undefined);
check(bigintUnionLifetime(false, collectUnionFields), 98765432109876543210n);
check(bigintUnionLifetime(true, collectUnionFields), undefined);
let unionCoercions = 0;
let unionCallbacks = 0;
const unionSuffix = {
	toString() {
		unionCoercions++;
		return "converted";
	},
};
check(
	primitiveUnionLifetime(false, unionSuffix, () => unionCallbacks++),
	"live:converted",
);
check(unionCoercions, 2);
check(unionCallbacks, 2);
for (const failAt of [1, 2]) {
	unionCoercions = 0;
	unionCallbacks = 0;
	const failure = { marker: "union coercion" };
	try {
		primitiveUnionLifetime(
			false,
			{
				toString() {
					if (++unionCoercions === failAt) throw failure;
					return "converted";
				},
			},
			() => unionCallbacks++,
		);
		throw new Error("missing coercion failure");
	} catch (error) {
		check(error, failure);
	}
	check(unionCoercions, failAt);
	check(unionCallbacks, failAt - 1);
}
const nestedWrite = function nestedWrite(object, value) {
	object.y = value;
};
const nestedRelay = function nestedRelay(value, object) {
	nestedWrite(object, value);
};
function transitiveUntouched(payload) {
	const object = { x: payload, y: 0 };
	nestedRelay(8, object);
	if (typeof collect === "function") collect();
	return [object.x, object.y];
}
const recursiveWrite = function recursiveWrite(object, again, value) {
	if (again) recursiveWrite(object, false, value);
	else nestedWrite(object, value);
};
const recursiveUntouched = function recursiveUntouched(payload, again) {
	const object = { x: payload, y: 0 };
	recursiveWrite(object, again, 8);
	if (typeof collect === "function") collect();
	return [object.x, object.y];
};
for (const payload of [11, "payload".repeat(100), { alive: true }]) {
	const result = transitiveUntouched(payload);
	check(result[0], payload);
	check(result[1], 8);
	for (const count of [0, 1, 5]) {
		const recursive = recursiveUntouched(payload, count);
		check(recursive[0], payload);
		check(recursive[1], 8);
	}
}
function transitiveAliased() {
	const object = { x: 11, y: 0 };
	nestedRelay(object, object);
	object.y.x = 42;
	return object.x;
}
check(transitiveAliased(), 42);
function transitiveMissing() {
	const object = { x: 11 };
	nestedRelay(8, object);
	return object.x;
}
Object.defineProperty(Object.prototype, "y", {
	set() {
		this.x = 99;
		if (typeof collect === "function") collect();
	},
	configurable: true,
});
try {
	check(transitiveMissing(), 99);
} finally {
	delete Object.prototype.y;
}
function transitiveObserved(object) {
	nestedRelay(8, object);
	return object.x;
}
check(
	transitiveObserved(
		new Proxy(
			{ x: 11, y: 0 },
			{
				set(object, key, value) {
					object[key] = value;
					object.x = 77;
					return true;
				},
			},
		),
	),
	77,
);
const nestedThrow = function nestedThrow(object, value) {
	nestedRelay(value, object);
	throw object;
};
function transitiveCaught(payload) {
	const object = { x: payload, y: 0 };
	try {
		nestedThrow(object, 8);
	} catch (error) {
		check(error, object);
		error.x = 99;
		if (typeof collect === "function") collect();
	}
	return object.x;
}
check(transitiveCaught(11), 99);
console.log("own-slot-call-effects PASS");
