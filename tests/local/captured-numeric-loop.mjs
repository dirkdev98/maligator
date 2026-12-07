function scenario(initial, limit, text) {
	let turn = initial;
	let total = 0;
	function read() {
		switch (turn++ % 3) {
			case 0:
				total += 1;
			default:
				total += 2;
			case 1:
				total += 4;
		}
		return text.charCodeAt(2);
	}
	function sample(count) {
		let result;
		for (let i = 0; i < count; i++) result = read();
		return result;
	}
	console.log(sample(limit), turn, total);
}

const count = Number(process.env.MAL_LOOP_COUNT ?? 17);
scenario(0, count, "abc");
scenario(1, count, "ab");
scenario(-3.5, count, "ab\ud800");

function restart(initial, limit) {
	let turn = initial;
	let sum = 0;
	function next() {
		if ((turn++ & 1) === 0) sum += turn / 2;
	}
	function sample(count) {
		for (let i = 0; i < count; i++) next();
	}
	sample(limit);
	console.log(turn, sum);
}
restart(0, count);
restart(Number.MAX_SAFE_INTEGER - 3, count);
