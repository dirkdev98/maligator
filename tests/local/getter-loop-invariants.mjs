"use strict";
// A loop reads a class getter whose body reads captured state. Between loops the
// getter, its receiver, the captured record and the record's prototype change.
function scenario(label, seed) {
	const base = { inherited: 5 };
	const record = Object.assign(Object.create(base), { a: seed, value: 3, c: 4 });
	class Reader {
		get value() {
			return record.value + record.c + record.inherited + record.a;
		}
	}
	const reader = new Reader();
	function sum(limit) {
		let total = 0;
		for (let i = 0; i < limit; i++) total += reader.value;
		return total;
	}
	function last(limit) {
		let result;
		for (let i = 0; i < limit; i++) {
			try {
				result = reader.value;
			} catch (error) {
				result = error.name;
			}
		}
		return result;
	}
	const attempt = (read) => {
		try {
			const value = String(read(1000));
			return value.length > 24 ? `${value.slice(0, 12)}...(${value.length})` : value;
		} catch (error) {
			return error.name;
		}
	};
	const report = (step) =>
		console.log(`${label} ${step}: ${attempt(sum)} ${attempt(last)}`);
	return { base, record, reader, Reader, report };
}

const first = scenario("first", 1);
const second = scenario("second", 100);
first.report("initial");
first.record.value = 30;
first.report("record data changed");
first.record.c = "text";
first.report("record field became a string");
first.record.c = 4;
Object.setPrototypeOf(first.record, { inherited: 50 });
first.report("record prototype replaced");
first.base.inherited = 500;
first.report("old prototype changed");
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
Object.defineProperty(first.record, "a", {
	configurable: true,
	writable: true,
	value: 1,
});
Object.setPrototypeOf(first.reader, second.Reader.prototype);
first.report("receiver uses another activation's getter");
Object.setPrototypeOf(first.reader, first.Reader.prototype);
Object.defineProperty(first.Reader.prototype, "value", {
	configurable: true,
	get() {
		return -1;
	},
});
first.report("getter replaced");
Object.defineProperty(first.Reader.prototype, "value", {
	configurable: true,
	get() {
		throw new RangeError("getter threw");
	},
});
first.report("getter throws");
Object.defineProperty(first.reader, "value", {
	configurable: true,
	writable: true,
	value: 7,
});
first.report("receiver shadows the getter");
delete first.reader.value;
delete first.Reader.prototype.value;
first.report("getter deleted");
second.report("other activation unchanged");
