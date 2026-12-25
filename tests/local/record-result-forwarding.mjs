function scanToken(text, start) {
	let end = start;
	while (end < text.length && text.charCodeAt(end) !== 32) end++;
	return { text: text.slice(start, end), start, end };
}

function forwardToken(text, start, options) {
	const token = scanToken(text, start);
	for (let step = 0; step < start; step++) {
		if (options.skipAt === step) return { text: "skipped", start, end: start };
	}
	return token;
}

function uppercaseToken(text, start) {
	const token = scanToken(text, start);
	let upper = token.text;
	for (let step = 0; step <= start; step++) upper = upper.toUpperCase();
	return { text: upper, start: token.start, end: token.end };
}

function readTokens(text, options) {
	let output = "";
	for (let index = 0; index < text.length;) {
		const forwarded = forwardToken(text, index, options);
		const upper = uppercaseToken(text, index);
		output += `${forwarded.text}:${upper.text}:${upper.start}:${forwarded.end};`;
		index = forwarded.end + 1;
	}
	return output;
}

console.log(readTokens("cedar spruce birch", { skipAt: -1 }));
console.log(readTokens("elm ash oak", { skipAt: 1 }));

function point(x, y) {
	return { x, y };
}

function weigh(p) {
	return p.x * 3 + p.y;
}

function moved(p, by) {
	return point(p.x + by, p.y - by);
}

const kept = [];

function rarelyKept(count) {
	let total = 0;
	for (let i = 0; i < count; i++) {
		const p = point(i, `${i & 3}`.length);
		const q = moved(p, 2);
		total += weigh(p) - weigh(q) * (i & 1);
		if (i % 25 === 24) kept.push(p, { i, q });
	}
	return total;
}

console.log(rarelyKept(100), JSON.stringify(kept), new Set(kept).size);

const origin = { x: 0, y: 0 };

function pointOrOrigin(i) {
	if (i % 3 === 0) return origin;
	return { x: i, y: 1 };
}

function grow(p) {
	p.x += 1;
	return p.x + p.y;
}

function growAll(count) {
	let total = 0;
	for (let i = 0; i < count; i++) total += grow(pointOrOrigin(i));
	return total;
}

console.log(growAll(10), origin.x);

function identical(count) {
	let last = point(0, 0);
	let matches = 0;
	for (let i = 0; i < count; i++) {
		const p = point(0, 0);
		if (p === last || weigh(p) !== weigh(last)) matches++;
		if (i % 4 === 0) last = p;
		if (p === last) matches += 100;
	}
	return matches;
}

console.log(identical(10));

const order = [];

function note(name, value) {
	order.push(name);
	return value;
}

function noted(i) {
	if (i === 2) throw new Error(note(`throw ${i}`, "made nothing"));
	return { x: note(`x${i}`, i), y: note(`y${i}`, i * 2) };
}

function difference(p, q) {
	note("read", 0);
	return p.x - q.y;
}

function inOrder(count) {
	let total = 0;
	for (let i = 0; i < count; i++) {
		try {
			total += difference(noted(i), noted(i + 1));
		} catch (error) {
			note(error.message, 0);
		} finally {
			note("done", 0);
		}
	}
	return total;
}

console.log(inOrder(4), order.join());

function withGetter(i) {
	return {
		get x() {
			return note(`get ${i}`, i);
		},
		y: 1,
	};
}

order.length = 0;
console.log(weigh(withGetter(1)) + weigh(withGetter(2)), order.join());

class Maker {
	make(i) {
		return { x: i, y: 1 };
	}
}

function replaced(maker) {
	let total = "";
	for (let i = 0; i < 6; i++) {
		if (i === 2) maker.make = (x) => ({ y: 10, x });
		if (i === 4) maker.make = () => origin;
		total += `${weigh(maker.make(i))} `;
	}
	return total;
}

console.log(replaced(new Maker()));

function halved(depth, p) {
	if (depth === 0) return p;
	const q = halved(depth - 1, { x: p.y, y: p.x / 2 });
	return { x: q.y, y: q.x };
}

console.log(weigh(halved(5, point(64, 32))), weigh(halved(0, origin)));

function either(p, q) {
	return { x: 1, chosen: p.x > q.x ? p : q };
}

function choose(p) {
	return either(p, { x: 2, y: 9 }).chosen.y + p.x;
}

console.log(choose(point(1, 5)), choose(point(3, 5)));

function first(p, by, unread) {
	return { x: p.x * by };
}

console.log(first(point(2, 1), 4, point(1, 1)).x + first(point(3, 1), 5, point(1, 2)).x);

const asked = [];

function counted(value) {
	asked.push(value);
	return value;
}

function beforeItsMaker(x) {
	return weigh(settled(counted(x), 2));
}

function attempt(x) {
	try {
		return beforeItsMaker(x);
	} catch (error) {
		return `${error.name}: ${error.message}`;
	}
}

const early = attempt(5);
const settled = (x, y) => ({ x, y });

console.log(early, attempt(6), asked.join());

function parity(half, twice, p) {
	const kind = (half & 1) === 0 ? "even" : "odd";
	return p.x < p.y + p.z - p.w ? `${kind}${twice}` : `${kind}${half}`;
}

function described(p) {
	return parity(p.w + 0.5, p.z + p.z, p);
}

for (let i = 1; i < 5; i++) {
	console.log(described({ x: 9, y: i, z: i * 4, w: i * i }));
}

function unreadFirst(p, q) {
	try {
		void (q.y & 5);
	} catch {
		console.log(p.w);
	}
	console.log(q.x, q.y);
}

for (let i = 0; i < 3; i++) unreadFirst({ w: i * 5, x: 1 }, { x: `${i}`, y: i });
