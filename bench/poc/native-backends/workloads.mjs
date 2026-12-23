// One workload per run: `<program> <name>`. Every result is printed, so a wrong answer shows.
class P {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}
function fib(n) {
	return n < 2 ? n : fib(n - 1) + fib(n - 2);
}
const work = {
	empty: () => 0,
	int() {
		let s = 0;
		for (let i = 0; i < 1e6; i++) s = (s + i * 3) & 0xffff;
		return s;
	},
	remainder() {
		let s = 0;
		// The divisor is never one, so neither remainder is zero for the whole loop.
		for (let i = 1; i <= 1e6; i++) s = (s + (i % 7) * (i % (s + 2))) & 0xffff;
		return s;
	},
	float() {
		let s = 0;
		for (let i = 1; i <= 1e6; i++) s += Math.sqrt(i) / i;
		return s;
	},
	rounding() {
		let s = 0;
		for (let i = 0; i < 1e6; i++) s += Math.floor(i / 3) - Math.ceil(i / 5);
		return s;
	},
	fields() {
		const p = new P(1, 2);
		for (let i = 0; i < 1e6; i++) p.x = p.x + p.y;
		return p.x;
	},
	array() {
		const a = Array.from({ length: 1000 }, (_, i) => i);
		let s = 0;
		for (let k = 0; k < 1000; k++) for (let i = 0; i < a.length; i++) s += a[i];
		return s;
	},
	typed() {
		const a = new Float64Array(1000).fill(1.5);
		// Typed arrays read `length` through a helper, which would hide the element read.
		const n = a.length;
		let s = 0;
		for (let k = 0; k < 1000; k++) for (let i = 0; i < n; i++) s += a[i];
		return s;
	},
	strings() {
		const t = "the quick brown fox ".repeat(50);
		let h = 0;
		// A compared index reads the code unit inline; `charCodeAt` calls a helper.
		for (let k = 0; k < 1000; k++)
			for (let i = 0; i < t.length; i++) if (t[i] === "o") h++;
		return h;
	},
	calls: () => fib(25),
};
export const names = Object.keys(work);
const run = work[process.argv[2]];
if (run !== undefined) console.log(run());
