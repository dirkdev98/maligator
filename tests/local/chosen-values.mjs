const least = (items) => {
	let best = items[0] | 0;
	let at = 0;
	for (let index = 0; index < items.length; index++) {
		const value = items[index] | 0;
		if (value < best) best = value;
		if (best > at) at = best;
	}
	return [best, at];
};
const clamp = (value, low, high) => {
	let x = value | 0;
	if (x < (low | 0)) x = low | 0;
	if (x > (high | 0)) x = high | 0;
	return x;
};
const pick = (a, b, same, other) => ((a | 0) === (b | 0) ? same : other);
const ordered = (a, b) => {
	let [x, y] = [a | 0, b | 0];
	if (x > y) {
		const held = x;
		x = y;
		y = held;
	}
	return [x, y];
};
const bounded = (items, count) => {
	const limit = count | 0;
	let length = items.length;
	if (length > limit) length = limit;
	return length;
};
const distance = (from, to) => {
	const row = Array.from({ length: to.length + 1 }, (_, index) => index);
	for (let i = 1; i <= from.length; i++) {
		let left = i;
		for (let j = 1; j <= to.length; j++) {
			const isSame = from.charCodeAt(i - 1) === to.charCodeAt(j - 1);
			let next = isSame ? row[j - 1] : row[j - 1] + 1;
			let other = left + 1;
			if (next > other) next = other;
			other = row[j] + 1;
			if (next > other) next = other;
			row[j - 1] = left;
			left = next;
		}
		row[to.length] = left;
	}
	return row[to.length];
};
const differences = (from, to) => {
	let [same, other, later] = [0, 0, 0];
	for (let index = 0; index < from.length; index++) {
		const value = from[index];
		const against = to[index] | 0;
		same += value === against ? 1 : 0;
		other += against === value ? 0 : 1;
		later += value !== against ? index : 0;
	}
	return [same, other, later];
};
const turns = (values) => {
	let held = 0;
	const seen = [];
	for (const value of values) {
		held = held === value ? 0 : 1;
		seen.push(held);
		held = value !== 1 ? 0 : 1;
		seen.push(held);
		held = (seen.length | 0) < 7 ? 1 : 0;
		seen.push(held);
	}
	return seen.join("");
};
const lengthsOfTwo = (lists) => {
	let count = 0;
	let others = 0;
	for (const list of lists) {
		count += list.length === 2 ? 1 : 0;
		others |= 3 > list.length ? 0 : 1;
	}
	return [count, others];
};
const mostUnsigned = (count) => {
	let most = 0;
	for (let index = 0; index < count; index++) {
		const value = (index * 2654435761) >>> 0;
		if (value > most) most = value;
	}
	return most;
};

const object = { toString: () => "object" };
const values = [undefined, null, 4.5, -0, "text", 7n, object];
for (let round = 0; round < 3; round++) {
	console.log(least([3, -1, 7, 2147483647, -2147483648]), least(["5", {}, 2.9]));
	for (const [value, low, high] of [
		[5, 1, 3],
		[-5, 1, 3],
		[2, 1, 3],
		[9, 5, 5],
		["2147483648", -7, 7],
	])
		console.log(clamp(value, low, high));
	for (const same of values)
		for (const other of values)
			console.log(
				Object.is(pick(round, 1, same, other), round === 1 ? same : other),
				String(pick(round, 2, same, other)),
			);
	console.log(ordered(3, 4), ordered(4, 3), ordered(4, 4), ordered("9", null));
	for (const items of ["abc", [1, 2, 3], { length: 4.5 }, { length: "7" }, {}])
		console.log(bounded(items, 2), bounded(items, 4), bounded(items, 9));
	console.log(distance("kitten", "sitting"), distance("", "abc"), distance("abc", "abc"));
	console.log(mostUnsigned(1000));
	console.log(
		lengthsOfTwo(["ab", [1, 2], { length: 2 }, { length: "2" }, [], new Uint8Array(2)]),
	);
	console.log(
		lengthsOfTwo([[1, 2, 3], "ab"]),
		lengthsOfTwo([7]),
		lengthsOfTwo([{ length: 2.5 }]),
	);
	console.log(differences([1, 2, 3, 2147483647, -2147483648], [1, 3, 3, 2147483647, 0]));
	console.log(
		differences(values, [0, 0, 4, 0, 0, 7, 0]),
		differences([NaN, "1", true], [0, 1, 1]),
	);
	console.log(
		turns([0, 1, 1, 2, 0, -1, 1, 1]),
		turns([-0, 1.5, 1, "1", 1n, NaN, true, null]),
	);
	console.log(turns([...values, 1, 0, 1]));
}
