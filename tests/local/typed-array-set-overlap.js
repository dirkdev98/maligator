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

for (const [name, passed] of results) {
	if (!passed) console.log("FAIL: " + name);
}
console.log(
	"RESULT " + results.filter(([, passed]) => passed).length + "/" + results.length,
);
