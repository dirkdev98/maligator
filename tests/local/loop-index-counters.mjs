const flags = [1, 3, 5, 6];
function countUses({ tags, left, right, width, entries }, length) {
	const uses = new Uint32Array(8);
	for (let i = 0; i < length; i++) {
		const usesOf = flags[tags[i]] ?? 0;
		if (usesOf & 1) uses[left[i]]++;
		if (usesOf & 2) uses[right[i]]++;
		if (usesOf & 4) {
			const start = right[i];
			const end = start + width[i];
			for (let at = start; at < end; at++) uses[entries[at]]++;
		}
	}
	return uses.join(",");
}

const input = {
	tags: Uint8Array.of(0, 3, 1, 2, 255),
	left: Int32Array.of(2, 2, 4, 3, 1),
	right: Int32Array.of(1, 0, 2, 3, 4),
	width: Int32Array.of(0, 4, 0, 3, 0),
	entries: Int32Array.of(1, 2, 1, 3, 5, 33),
};
console.log(countUses(input, input.tags.length));
console.log(countUses({ ...input, entries: input.left }, input.tags.length));
console.log(countUses({ ...input, tags: Array.from(input.tags) }, input.tags.length));

const changes = [];
const entries = input.entries.slice();
const changed = {
	...input,
	entries,
	width: new Proxy(Array.from(input.width), {
		get(target, key, receiver) {
			changes.push(key);
			if (key === "1") {
				structuredClone(entries.buffer, { transfer: [entries.buffer] });
				input.right[3] = 4;
			}
			return Reflect.get(target, key, receiver);
		},
	}),
};
console.log(countUses(changed, input.tags.length));
console.log(changes.join(","));
