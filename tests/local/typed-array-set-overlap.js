const results = [];

function check(name, condition) {
	results.push([name, condition]);
}

const forward = new Uint8Array([1, 2, 3, 4]);
forward.set(forward.subarray(0, 3), 1);
check("same-kind forward overlap uses snapshot semantics", forward.join() === "1,1,2,3");

const backward = new Uint8Array([1, 2, 3, 4]);
backward.set(backward.subarray(1), 0);
check(
	"same-kind backward overlap uses snapshot semantics",
	backward.join() === "2,3,4,4",
);

const wideningBuffer = new ArrayBuffer(4);
const wideningSource = new Uint8Array(wideningBuffer, 0, 2);
wideningSource.set([1, 2]);
const wideningTarget = new Uint16Array(wideningBuffer);
wideningTarget.set(wideningSource);
check(
	"widening overlap snapshots unread source bytes",
	wideningTarget[0] === 1 && wideningTarget[1] === 2,
);

const narrowingBuffer = new ArrayBuffer(4);
const narrowingSource = new Uint16Array(narrowingBuffer);
narrowingSource.set([0x0102, 0x0304]);
const narrowingTarget = new Uint8Array(narrowingBuffer);
narrowingTarget.set(narrowingSource, 2);
check(
	"narrowing overlap snapshots unread source bytes",
	narrowingTarget[2] === 2 && narrowingTarget[3] === 4,
);

const forwardDisjoint = new ArrayBuffer(16);
const forwardSource = new Uint8Array(forwardDisjoint, 0, 3);
const forwardTarget = new Uint16Array(forwardDisjoint, 4, 5);
forwardSource.set([1, 200, 3]);
forwardTarget.set(forwardSource, 1);
check(
	"disjoint widening uses the target element offset",
	forwardTarget.join() === "0,1,200,3,0" && forwardSource.join() === "1,200,3",
);

const backwardDisjoint = new ArrayBuffer(32);
const backwardSource = new Float32Array(backwardDisjoint, 16, 3);
const backwardTarget = new Int16Array(backwardDisjoint, 2, 4);
backwardSource.set([NaN, -4.75, 12.5]);
backwardTarget.set(backwardSource, 1);
check(
	"disjoint narrowing converts NaN and truncates fractions",
	backwardTarget.join() === "0,0,-4,12",
);

const adjacent = new ArrayBuffer(12);
const adjacentSource = new Uint8Array(adjacent, 0, 4);
const adjacentTarget = new Uint16Array(adjacent, 4, 4);
adjacentSource.set([4, 5, 6, 7]);
adjacentTarget.set(adjacentSource);
check(
	"adjacent cross-kind ranges preserve all source values",
	adjacentTarget.join() === "4,5,6,7",
);

const shared = new SharedArrayBuffer(12);
const sharedSource = new Uint8Array(shared, 0, 4);
const sharedTarget = new Uint16Array(shared, 4, 4);
sharedSource.set([8, 9, 10, 11]);
sharedTarget.set(sharedSource);
check(
	"same shared backing converts cross-kind values",
	sharedTarget.join() === "8,9,10,11",
);

const bigintBuffer = new ArrayBuffer(24);
const bigintSource = new BigInt64Array(bigintBuffer, 0, 2);
bigintSource.set([1n, 2n]);
const bigintTarget = new BigUint64Array(bigintBuffer, 8, 2);
bigintTarget.set(bigintSource);
check(
	"BigInt overlap roots snapshotted values across conversion",
	bigintTarget[0] === 1n && bigintTarget[1] === 2n,
);

const offsets = new BigInt64Array([9n, 8n, 7n, 6n]);
offsets.set([1n]);
offsets.set([2n], undefined);
let coerced = 0;
offsets.set([3n], { valueOf: () => ++coerced + 1 });
check(
	"set treats an omitted or undefined offset as zero and coerces others once",
	offsets.join() === "2,8,3,6" && coerced === 1,
);

const tagged = new BigInt64Array([1n, 2n, 3n, 4n]);
tagged.label = "own";
const taggedView = tagged.subarray(1, 3);
check(
	"subarray of a view with other own properties uses the default constructor",
	taggedView.constructor === BigInt64Array && taggedView.join() === "2,3",
);

class Tracked extends BigInt64Array {}
const overridden = new BigInt64Array([1n, 2n, 3n, 4n]);
overridden.constructor = Tracked;
const overriddenView = overridden.subarray(1);
check(
	"subarray honors an own constructor's species",
	overriddenView instanceof Tracked && overriddenView.join() === "2,3,4",
);

const shiftBacking = new BigInt64Array([91n, 0n, 0n, 0n, 0n, 92n]);
const shiftWindow = shiftBacking.subarray(1, 5);
shiftWindow.set(new BigInt64Array([9007199254740993n, 20n, 3n, 2n]));
shiftWindow.set(shiftWindow.subarray(0, 3), 1);
const shiftedRight = shiftBacking.join();
shiftWindow.set(shiftWindow.subarray(1, 4), 0);
check(
	"BigInt windows over a shared backing shift through a snapshot",
	shiftedRight === "91,9007199254740993,9007199254740993,20,3,92" &&
		shiftBacking.join() === "91,9007199254740993,20,3,3,92",
);

function errorName(run) {
	try {
		run();
		return "none";
	} catch (error) {
		return error.constructor.name;
	}
}

const shrinkingTarget = new ArrayBuffer(8, { maxByteLength: 16 });
check(
	"set rejects a target that offset coercion moved out of bounds",
	errorName(() =>
		new Uint8Array(shrinkingTarget, 0, 8).set(new Uint8Array(1), {
			valueOf() {
				shrinkingTarget.resize(4);
				return 0;
			},
		}),
	) === "TypeError",
);

const shrinkingSource = new ArrayBuffer(8, { maxByteLength: 16 });
check(
	"set rejects a typed-array source that offset coercion moved out of bounds",
	errorName(() =>
		new Uint8Array(8).set(new Uint8Array(shrinkingSource, 0, 8), {
			valueOf() {
				shrinkingSource.resize(4);
				return 0;
			},
		}),
	) === "TypeError",
);

check(
	"set reports a source that is too large before a BigInt content mismatch",
	errorName(() => new BigInt64Array(1).set(new Float64Array(3))) === "RangeError" &&
		errorName(() => new BigInt64Array(3).set(new Float64Array(1))) === "TypeError",
);

for (const [name, passed] of results) {
	if (!passed) console.log("FAIL: " + name);
}
console.log(
	"RESULT " + results.filter(([, passed]) => passed).length + "/" + results.length,
);
