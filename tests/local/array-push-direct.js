let checks = 0;
function ok(name, condition) {
	if (!condition) throw new Error("array-push-direct failure: " + name);
	checks++;
}

const dense = [1];
ok("multi argument return", dense.push(2, 3, 4) === 4);
ok("multi argument values", dense.join(",") === "1,2,3,4");
ok("zero argument return", dense.push() === 4);

function exactFreshPush(a, b, c) {
	return [10].push(a, b, c);
}
ok("locked exact fresh push", exactFreshPush(1, 2, 3) === 4);

const collected = [];
for (let i = 0; i < 3000; i++) collected.push({ value: i });
let sum = 0;
for (let i = 0; i < collected.length; i++) sum += collected[i].value;
ok("gc rooted values", sum === (2999 * 3000) / 2);

let growing = 0;
for (let i = 0; i < 2000; i++) {
	const values = [1, 2, 3];
	for (let j = 0; j < 3; j++) values.push(i, j);
	growing += values.length;
}
ok("growth past inline slots", growing === 2000 * 9);

const wide = [];
ok(
	"bounded portable fallback",
	wide.push(1, 2, 3, 4, 5) === 5 && wide.join(",") === "1,2,3,4,5",
);

const own = [];
own.push = function (value) {
	this[0] = value * 2;
	return 77;
};
ok("own override", own.push(5) === 77 && own[0] === 10 && own.length === 1);

const intrinsicPush = Array.prototype.push;
Array.prototype.push = function (value) {
	this[0] = value + 1;
	return 88;
};
const overridden = [];
ok(
	"prototype override",
	overridden.push(6) === 88 && overridden[0] === 7 && overridden.length === 1,
);
Array.prototype.push = intrinsicPush;

const mutation = [];
const mutationResult = mutation.push(
	((Array.prototype.push = function () {
		return 99;
	}),
	7),
);
Array.prototype.push = intrinsicPush;
ok("mutation after method load", mutationResult === 1 && mutation[0] === 7);

let getterCalls = 0;
const accessor = [];
Object.defineProperty(accessor, "push", {
	configurable: true,
	get() {
		getterCalls++;
		return function () {
			return 66;
		};
	},
});
ok(
	"method accessor",
	accessor.push(1) === 66 && getterCalls === 1 && accessor.length === 0,
);

class PushArray extends Array {
	push(value) {
		this[0] = value * 3;
		return 55;
	}
}
const subclass = new PushArray();
ok("subclass override", subclass.push(4) === 55 && subclass[0] === 12);

const proxyTarget = [];
const proxy = new Proxy(proxyTarget, {});
ok("proxy receiver", proxy.push(9) === 1 && proxyTarget[0] === 9);

const frozen = Object.freeze([]);
let frozenThrew = false;
try {
	frozen.push(1);
} catch (error) {
	frozenThrew = error instanceof TypeError;
}
ok("frozen fallback", frozenThrew && frozen.length === 0);

const sealed = Object.preventExtensions([]);
let sealedThrew = false;
try {
	sealed.push(1);
} catch (error) {
	sealedThrew = error instanceof TypeError;
}
ok("non-extensible fallback", sealedThrew && sealed.length === 0);

const sparse = [];
sparse[5000] = 1;
ok("sparse fallback", sparse.push(2) === 5002 && sparse[5001] === 2);

const maxLength = [];
maxLength.length = 4294967295;
let maxLengthThrew = false;
try {
	maxLength.push(1);
} catch (error) {
	maxLengthThrew = error instanceof RangeError;
}
ok("large length fallback", maxLengthThrew && maxLength.length === 4294967295);

let inheritedSetterValue = 0;
let inheritedSetterReceiver;
Object.defineProperty(Array.prototype, "0", {
	configurable: true,
	set(value) {
		inheritedSetterValue = value;
		inheritedSetterReceiver = this;
	},
});
const inheritedSetter = [];
const inheritedSetterResult = inheritedSetter.push(11);
const inheritedSetterOwn = Object.prototype.hasOwnProperty.call(inheritedSetter, "0");
delete Array.prototype[0];
Array.prototype.length = 0;
ok(
	"inherited indexed setter",
	inheritedSetterResult === 1 &&
		inheritedSetterValue === 11 &&
		inheritedSetterReceiver === inheritedSetter &&
		!inheritedSetterOwn &&
		inheritedSetter.length === 1,
);

let laterSetterValue = 0;
// Two pops leave room for both pushed values in the literal's own slots.
const spare = [1, 2, 3, 4, 5];
spare.pop();
spare.pop();
Object.defineProperty(Array.prototype, "4", {
	configurable: true,
	set(value) {
		laterSetterValue = value;
	},
});
const laterSetterResult = spare.push(7, 8);
const laterSetterOwn = Object.prototype.hasOwnProperty.call(spare, "4");
delete Array.prototype[4];
ok(
	"inherited setter after the first pushed index",
	laterSetterResult === 5 &&
		laterSetterValue === 8 &&
		!laterSetterOwn &&
		spare[3] === 7 &&
		spare.length === 5,
);

ok("check count", checks === 19);
console.log("array-push-direct PASS");
