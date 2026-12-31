const assert = require("node:assert/strict");

function readCell(record) {
	return record[cell];
}

function hasCell(record) {
	return cell in record;
}

function writeCell(record, value) {
	record[cell] = value;
}

const record = { undefined: "early" };
assert.equal(readCell(record), "early");
assert.equal(hasCell(record), true);
var cell = Symbol.for("fixture:captured-field");
assert.equal(readCell(record), undefined);
assert.equal(hasCell(record), false);
writeCell(record, "captured");
assert.equal(readCell(record), "captured");
assert.equal(hasCell(record), true);
delete record[cell];
assert.equal(hasCell(record), false);

const frozen = Object.freeze({ [cell]: "frozen" });
writeCell(frozen, "rejected");
assert.equal(readCell(frozen), "frozen");

function makeAccess() {
	const key = Symbol("closure field");
	return (object) => (object[key] ??= key);
}

const left = makeAccess();
const right = makeAccess();
const first = left(record);
const second = right(record);
assert.notEqual(first, second);
assert.equal(left(record), first);
assert.equal(right(record), second);
console.log("fixed symbol closure access passed");
