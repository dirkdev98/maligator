"use strict";

// Class-slot stores (method writes through a class layout) and admitted
// constructor-initialization stores of every value class into old owners while
// incremental major cycles run. A missing card frees a young value that only an old
// owner references. A missing SATB record frees an old value that moves out of an
// untraced owner into an already traced one before its field is overwritten with a
// Number.
class Slot {
	// Declared fields form the class layout that the method stores go through.
	id;
	count = 0;
	num = 0;
	flag = false;
	neg = 0;
	nan = 0;
	ref = null;
	text = "";
	spare = null;

	constructor(id) {
		this.id = id;
	}

	// `| 0` gives the stored values known kinds, so Numbers and Booleans take the
	// non-reference store.
	storeValues(index, round) {
		const i = index | 0;
		const r = round | 0;
		this.count = (i + r) | 0;
		this.num = i + r * 0.25;
		this.flag = ((i + r) & 1) === 0;
		this.neg = -(i & 0);
		this.nan = (i - i) / (i - i);
		this.ref = { id: i, round: r };
		this.text = "t" + i + ":" + r;
	}

	receive(value) {
		this.spare = value;
	}

	// Pairing owners half the array apart makes it likely that one is traced and not
	// the other.
	moveReference(index, round) {
		slots[(index + HALF) % SLOTS].receive(this.ref);
		this.ref = round | 0;
	}
}

let churned = null;

// Allocates past the collection threshold, so a receiver created before the call is
// old by the time its constructor stores run.
function churn() {
	let list = null;
	for (let i = 0; i < 8192; i++) list = { i, next: list };
	churned = list;
}

class Record {
	// Every stored value is computed before the first store, so the stores form one
	// admitted initialization; the values are allocated after `churn` promoted `this`.
	constructor(index, round, promote) {
		if (promote) churn();
		const i = index | 0;
		const r = round | 0;
		const count = (i + r) | 0;
		const num = i + r * 0.5;
		const flag = ((i + r) & 1) === 1;
		const ref = { id: i, round: r };
		const text = "r" + i + ":" + r;
		this.count = count;
		this.num = num;
		this.flag = flag;
		this.ref = ref;
		this.text = text;
	}
}

const SLOTS = 16384;
const HALF = SLOTS / 2;
const ROUNDS = 16;
const RECORDS = 4096;
const slots = [];
for (let i = 0; i < SLOTS; i++) slots.push(new Slot(i));

const failures = [];
const fail = (what) => {
	if (failures.length < 8) failures.push(what);
};

function checkSlot(slot, i, round) {
	if (slot.count !== ((i + round) | 0))
		fail(`slot ${i} round ${round}: count ${slot.count}`);
	if (slot.num !== i + round * 0.25) fail(`slot ${i} round ${round}: num ${slot.num}`);
	if (slot.flag !== (((i + round) & 1) === 0))
		fail(`slot ${i} round ${round}: flag ${slot.flag}`);
	if (!Object.is(slot.neg, -0)) fail(`slot ${i} round ${round}: neg ${slot.neg}`);
	if (!Number.isNaN(slot.nan)) fail(`slot ${i} round ${round}: nan ${slot.nan}`);
	if (slot.ref !== round) fail(`slot ${i} round ${round}: ref ${slot.ref}`);
	if (slot.text !== "t" + i + ":" + round)
		fail(`slot ${i} round ${round}: text ${slot.text}`);
	const moved = slot.spare;
	const source = (i + HALF) % SLOTS;
	if (moved === null || moved.id !== source || moved.round !== round)
		fail(
			`slot ${i} round ${round}: spare ${moved === null ? "null" : `${moved.id}/${moved.round}`}`,
		);
}

function checkRecord(record, i, round) {
	const where = `record ${i} round ${round}`;
	if (record.count !== ((i + round) | 0)) fail(`${where}: count ${record.count}`);
	if (record.num !== i + round * 0.5) fail(`${where}: num ${record.num}`);
	if (record.flag !== (((i + round) & 1) === 1)) fail(`${where}: flag ${record.flag}`);
	if (record.ref.id !== i || record.ref.round !== round)
		fail(`${where}: ref ${record.ref.id}/${record.ref.round}`);
	if (record.text !== "r" + i + ":" + round) fail(`${where}: text ${record.text}`);
}

// A computed method name keeps the calls generic, so the method bodies run with their
// class-layout stores instead of an inlined copy that stores through the receiver's
// inline cache. Allocation between the calls lets collection steps interleave.
function forEachSlot(method, round, garbage) {
	for (let i = 0; i < SLOTS; i++) {
		slots[i][method](i, round);
		if (garbage !== null) garbage.push({ i, s: "g" + i });
	}
}

for (let round = 0; round < ROUNDS; round++) {
	forEachSlot("storeValues", round, null);
	forEachSlot("moveReference", round, []);
	const records = [];
	for (let i = 0; i < RECORDS; i++) records.push(new Record(i, round, (i & 63) === 0));
	// More collections before the reads, so a young value an old owner lost is gone.
	churn();
	churn();
	for (let i = 0; i < SLOTS; i++) checkSlot(slots[i], i, round);
	for (let i = 0; i < RECORDS; i++) checkRecord(records[i], i, round);
}

if (failures.length === 0) console.log("class-store-barriers PASS");
else for (const failure of failures) console.log(failure);
