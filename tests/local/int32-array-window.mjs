function exchange(values, start, bound) {
	let sum = 0;
	for (let i = start; i < bound; ++i) {
		const previous = values[i & 3];
		values[i & 3] = (previous + i) & 7;
		sum = (sum + previous + values[(i + 1) & 3]) | 0;
	}
	return [sum, values.join(",")];
}

function transfer(target, source, bound) {
	let sum = 0;
	for (let i = 0; i < bound; ++i) {
		if (i === 23) break;
		const value = source[i & 3];
		target[(i + 1) & 3] = value;
		sum = (sum + source[(i + 1) & 3]) | 0;
	}
	return [sum, target.join(",")];
}

const count = Number(process.argv[2]);
console.log(exchange([1, 2, 3, 4], 0, count));
console.log(exchange([1, 2, 3, 4], 0, count + 0.5));
console.log(exchange([1, 2, 3, 4], 2147483645, 2147483645 + count));
console.log(exchange([1, 2, 3, 4], 2 ** 40, 2 ** 40 + count));
console.log(exchange([1, 2, 3, 4], 0, NaN));
console.log(exchange([1, 2, 3, 4], Infinity, Infinity));
console.log(exchange([1, 2, "3", 4], 0, count));
console.log(exchange([1, , 3, 4], 0, count));
console.log(exchange([1, -0, Infinity, NaN], 0, count));
const both = [1, 2, 3, 4];
console.log(transfer(both, both, count));
console.log(transfer(both, both, Infinity));
console.log(transfer([1, 2, 3, 4], [4, 3, 2, 1], count));
console.log(transfer([1, 2, 3, 4], [4, "3", 2, 1], count));
const aliased = [1, 2, 3, 4];
let comparisons = 0;
const bound = {
	valueOf() {
		if (++comparisons === 3) aliased[2] = "3";
		return count;
	},
};
console.log(exchange(aliased, 0, bound), comparisons);
let inherited = 17;
let reads = 0;
let writes = 0;
const prototype = Object.create(Array.prototype, {
	1: {
		get() {
			reads++;
			return inherited;
		},
		set(value) {
			writes++;
			inherited = value;
		},
	},
});
const hole = Object.setPrototypeOf([1, , 3, 4], prototype);
console.log(exchange(hole, 0, count), inherited, reads, writes);
