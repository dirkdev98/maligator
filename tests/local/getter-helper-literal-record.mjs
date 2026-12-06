"use strict";
// A loop reads a class getter that calls a helper reading a captured object literal.
// Between loops the record's fields change, it becomes a dictionary, one field turns
// into an accessor, and the receiver switches to another activation's getter.
function scenario(label, seed) {
	const record = { a: seed, value: 3, c: 4, inherited: 5 };
	function read() {
		return record.value + record.c + record.inherited + record.a;
	}
	class Reader {
		get value() {
			return read();
		}
	}
	const reader = new Reader();
	function sum(limit) {
		let total = 0;
		for (let i = 0; i < limit; i++) total += reader.value;
		return total;
	}
	const report = (step) => {
		let result;
		try {
			result = String(sum(1000));
		} catch (error) {
			result = error.name;
		}
		console.log(
			`${label} ${step}: ${result.length > 24 ? `${result.slice(0, 12)}...(${result.length})` : result}`,
		);
	};
	return { record, reader, Reader, report };
}

const first = scenario("first", 1);
const second = scenario("second", 100);
first.report("initial");
first.record.value = 30;
first.report("record field changed");
first.record.c = "text";
first.report("record field became a string");
first.record.c = 4;
for (let i = 0; i < 48; i++) first.record[`extra${i}`] = i;
delete first.record.extra3;
first.report("record became a dictionary");
let reads = 0;
Object.defineProperty(first.record, "a", {
	configurable: true,
	get() {
		reads++;
		return 2;
	},
});
first.report("record field became a getter");
console.log(`record getter reads ${reads}`);
delete first.record.a;
first.report("record field deleted");
Object.setPrototypeOf(first.reader, second.Reader.prototype);
first.report("receiver uses another activation's getter");
second.record.value = -1;
first.report("other activation's record changed");
second.report("other activation");
