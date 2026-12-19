// Node 20+. Placement sensitivity. Measures shifted starts, never elapsed time.
import assert from "node:assert/strict";
const N = 12163,
	text = 26486112;
const stats = new Map();
for (let run = 0; run < 10; run++) {
	let seed = 42 + run;
	const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
	const weights = Array.from({ length: N }, () => 16 + (rand() >>> 22));
	const sum = weights.reduce((a, b) => a + b);
	const bytes = weights.map((w) => Math.floor((w * text) / sum / 4) * 4);
	const spare = (text - bytes.reduce((a, b) => a + b)) / 4;
	for (let i = 0; i < spare; i++) bytes[i] += 4;
	const edits = Array.from({ length: 1000 }, () => Math.floor((rand() * N) / 4294967296));
	for (const layout of [
		[[N, 4]],
		[[64, 4096]],
		[[256, 4096]],
		[
			[64, 1024],
			[1024, 8192],
		],
		[
			[64, 1024],
			[1024, 8192],
			[4096, 65536],
		],
		[
			[32, 256],
			[256, 2048],
			[2048, 16384],
		],
		[
			[64, 512],
			[512, 4096],
			[4096, 32768],
		],
	]) {
		const round = (n, a) => Math.ceil(n / a) * a;
		let prev = bytes,
			k = 1;
		const levels = layout.map(([width, align]) => {
			assert.equal(width % k, 0);
			const raw = [];
			for (let i = 0; i < prev.length; i += width / k)
				raw.push(prev.slice(i, i + width / k).reduce((a, b) => a + b));
			prev = raw.map((x) => round(x, align));
			k = width;
			return { width, align, raw };
		});
		const padding = prev.reduce((a, b) => a + b) - text;
		for (const delta of [32, 256, 4096]) {
			const key = layout.map((x) => x.join("/")).join("+") + " growth " + delta;
			if (!stats.has(key)) stats.set(key, { padding: 0, all: [] });
			const row = stats.get(key);
			row.padding += padding;
			for (const [index, i] of edits.entries()) {
				let end = N,
					diff = delta;
				for (const { width, align, raw } of levels) {
					const b = Math.floor(i / width);
					diff = round(raw[b] + diff, align) - round(raw[b], align);
					if (!diff) {
						end = Math.min(N, (b + 1) * width);
						break;
					}
				}
				const moved = end - i - 1;
				if (index < 3) {
					let x = 0,
						y = 0,
						actual = 0;
					for (let j = 0; j < N; j++) {
						for (const [w, a] of layout)
							if (j % w === 0) {
								x = round(x, a);
								y = round(y, a);
							}
						if (x !== y) actual++;
						x += bytes[j];
						y += bytes[j] + (j === i ? delta : 0);
					}
					assert.equal(actual, moved);
				}
				row.all.push(moved);
			}
		}
	}
}
for (const [key, { padding, all }] of stats) {
	all.sort((a, b) => a - b);
	assert.equal(all.length, 10000);
	console.log(
		key,
		"mean padding, p50, p95, max",
		padding / 10,
		(all[4999] + all[5000]) / 2,
		all[9499],
		all[9999],
	);
}
