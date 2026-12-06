// Every child is reachable only through one container, and every operation below only
// moves children between slots or containers. A collector that misses a moved child
// reclaims it while it is still reachable, so the final census finds a wrong or missing id.
let nextId = 0;
const child = () => ({ id: nextId++ });

const arrays = [];
for (let a = 0; a < 192; a++) {
	const length = a % 32 === 0 ? 3000 : 6 + (a % 40);
	const array = [];
	for (let i = 0; i < length; i++) array.push(child());
	arrays.push(array);
}

const records = [];
for (let r = 0; r < 1536; r++) {
	records.push({ first: child(), second: child(), third: child() });
}

// A dense number column, like the compiler's store columns, keeps growing while marked.
const column = [];
for (let i = 0; i < 50000; i++) column.push(i);

const total = nextId;

function churnArray(array, step) {
	switch (step % 8) {
		case 0:
			array.push(array.shift());
			break;
		case 1:
			array.unshift(array.pop());
			break;
		case 2:
			array.reverse();
			break;
		case 3: {
			const [moved] = array.splice(array.length >> 1, 1);
			array.splice(1, 0, moved);
			break;
		}
		case 4: {
			const front = array.splice(0, 3);
			for (const value of front) array.push(value);
			break;
		}
		case 5: {
			const copy = array.slice();
			array.length = 0;
			for (const value of copy) array.push(value);
			break;
		}
		case 6:
			for (let k = 0; k < 5; k++) array.unshift(array.pop());
			break;
		default: {
			// A far index moves the elements from the dense vector to the property table.
			const length = array.length;
			const last = array.pop();
			array[length + 200000] = last;
			array.length = length - 1;
			array.push(last);
			break;
		}
	}
}

function churnRecord(record, step) {
	switch (step % 4) {
		case 0: {
			// Grows the record past its cell, then deletes a middle property.
			const key = "extra" + (step % 7);
			record[key] = record.first;
			record.first = record.second;
			record.second = record[key];
			delete record[key];
			break;
		}
		case 1: {
			// Enough properties to turn the record into a dictionary.
			for (let k = 0; k < 70; k++) record["p" + k] = k;
			const held = record.third;
			for (let k = 0; k < 70; k++) delete record["p" + k];
			record.third = held;
			break;
		}
		case 2: {
			const held = record.second;
			delete record.second;
			record.second = held;
			break;
		}
		default: {
			const swap = record.third;
			record.third = record.first;
			record.first = swap;
			break;
		}
	}
}

const recent = [];
const windowSize = 64;
const steps = 12000;
let checksum = 0;
for (let step = 0; step < steps; step++) {
	const garbage = [];
	for (let g = 0; g < 48; g++) garbage.push({ step, g, label: "garbage-" + g });
	recent[step % windowSize] = garbage[0];
	checksum += garbage.length;
	churnArray(arrays[step % arrays.length], step);
	churnRecord(records[(step * 7) % records.length], step);
	column.push(step);
}

for (let step = steps - windowSize; step < steps; step++) {
	if (recent[step % windowSize].step !== step)
		throw new Error("lost recent child " + step);
}

const seen = new Uint8Array(total);
function count(value) {
	if (
		value === undefined ||
		typeof value.id !== "number" ||
		value.id < 0 ||
		value.id >= total
	) {
		throw new Error("lost child: " + JSON.stringify(value));
	}
	if (seen[value.id] !== 0) throw new Error("duplicate child " + value.id);
	seen[value.id] = 1;
}
for (const array of arrays) {
	for (let i = 0; i < array.length; i++) if (i in array) count(array[i]);
}
for (const record of records) {
	count(record.first);
	count(record.second);
	count(record.third);
}
for (let id = 0; id < total; id++) {
	if (seen[id] !== 1) throw new Error("missing child " + id);
}
for (let i = 0; i < 50000; i++) {
	if (column[i] !== i) throw new Error("column lost index " + i);
}
if (column.length !== 50000 + steps || checksum !== steps * 48)
	throw new Error("bad totals");

console.log("gc-concurrent-objects PASS 1/1");
