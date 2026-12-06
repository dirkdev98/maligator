function mutate(n, other) {
	const rows = [];
	for (let s = 0; s < 8; ++s) rows[s] = { score: s, previous: other };
	let result = "";
	for (let i = 0; i < n; ++i) {
		const row = rows[i & 7];
		const same = rows[(i + 8) & 7];
		row.previous = row.score;
		same.score = (i + 1) & 7;
		result += row.score + ":" + same.previous + ",";
	}
	return result;
}

function replace(n, value) {
	const rows = [];
	for (let s = 0; s < 8; ++s) rows[s] = { field: value };
	let result = "";
	for (let i = 0; i < n; ++i) {
		const old = rows[i & 7];
		rows[i & 7] = { field: i };
		result += typeof old.field + ":" + String(old.field) + ",";
	}
	return result;
}

function retained(n) {
	const rows = [];
	for (let s = 0; s < 8; ++s) rows[s] = { field: s };
	let sum = 0;
	for (let i = 0; i < n; ++i) {
		const old = rows[i & 7];
		rows[i & 7] = { field: i };
		old.field = -i;
		sum += rows[i & 7].field;
	}
	return sum;
}

function incomplete(n, fill) {
	const rows = [];
	if (fill) {
		for (let s = 0; s < 8; ++s) rows[s] = { field: s };
	}
	let sum = 0;
	for (let i = 0; i < n; ++i) sum += rows[i & 7].field;
	return sum;
}

function escaped(n, publish) {
	const rows = [];
	for (let s = 0; s < 8; ++s) rows[s] = { value: s };
	publish(rows);
	let sum = 0;
	for (let i = 0; i < n; ++i) sum += rows[i & 7].value;
	return sum;
}

const n = Number(process.env.RECORD_ARRAY_ITERATIONS);
console.log(mutate(n, "initial"));
console.log(replace(n, "initial"));
console.log(retained(n));
console.log(incomplete(n, true));
try {
	console.log(incomplete(n, false));
} catch (error) {
	console.log(error.name);
}
console.log(
	escaped(n, (rows) => {
		rows[0] = {
			get value() {
				return n;
			},
		};
	}),
);
