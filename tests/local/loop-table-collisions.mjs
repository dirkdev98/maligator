class Index {
	constructor() {
		this.keys = new Int32Array([0, -1, -1, -1, -1, -1, -1, -1]);
		this.values = new Int32Array(8);
		this.mask = 7;
	}
	add(key, amount) {
		let at = key & this.mask;
		let probes = 0;
		while (this.keys[at] !== -1 && this.keys[at] !== key && probes++ < this.mask)
			at = (at + 1) & this.mask;
		this.keys[at] = key;
		return (this.values[at] += amount);
	}
}

const table = new Index();
function fill(keys) {
	let sum = 0;
	for (let i = 0; i < keys.length; i++) sum = (sum + table.add(keys[i], i + 1)) | 0;
	return sum;
}

const keys = [0, 8, 24, 1, 0, 9, 8, 8, 17];
const keyField = process.argv[9] ?? "keys";
const valueField = process.argv[10] ?? "values";
const method = process.argv[11] ?? "add";
const show = (name) => {
	try {
		console.log(name, fill(keys), table.keys.join(","), table.values.join(","));
	} catch (error) {
		console.log(name, error.name);
	}
};
const reset = () => {
	table[keyField] = new Int32Array([0, -1, -1, -1, -1, -1, -1, -1]);
	table[valueField] = new Int32Array(8);
	table.mask = 7;
};

for (let i = 0; i < 3; i++) {
	reset();
	show("typed");
}
table[keyField] = Array.from(table.keys);
table[valueField] = Array.from(table.values);
show("plain");

reset();
table[valueField] = table.keys;
show("same array");

reset();
const old = table.values;
let reads = 0;
Object.defineProperty(table, valueField, {
	configurable: true,
	get() {
		if (++reads === 4) {
			structuredClone(old.buffer, { transfer: [old.buffer] });
			table[keyField] = Int32Array.of(-1, -1, -1, -1, -1, -1, -1, -1);
		}
		return old;
	},
});
show("changed");
console.log("getter calls", reads);
delete table[valueField];

reset();
const add = table.add;
table[method] = function (key, amount) {
	this.mask = amount & 7;
	return add.call(this, key, amount) * -1;
};
show("different method");
