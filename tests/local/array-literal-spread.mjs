const show = (value) =>
	JSON.stringify(value, (_, each) =>
		Object.is(each, -0)
			? "-0"
			: typeof each === "number" && !Number.isFinite(each)
				? String(each)
				: each === undefined
					? "undefined"
					: each,
	);
const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return error.name;
	}
};
const mixed = (length) => Array.from({ length }, (_, i) => (i % 3 ? i / 2 : { i }));

const scenarios = {
	holes() {
		const source = [1, , 3];
		source.length = 5;
		const copy = [...source, 4];
		return [copy, 1 in copy, 4 in copy, copy.length];
	},
	changingSource() {
		const source = [1, 2, 3];
		Object.defineProperty(source, 1, {
			get() {
				source.push(9);
				return "read";
			},
		});
		return [0, ...source, "end"];
	},
	order() {
		const source = [1, 2];
		return [
			[...source, source.push(3), ...source],
			[1, ...[], ...[2], , ...[3]],
		];
	},
	independence() {
		const source = [1, 2];
		const copy = [...source];
		copy[0] = "own";
		for (let i = 0; i < 40; i++) copy.push(i);
		return [source, copy];
	},
	sizes() {
		return [0, 1, 4, 12, 13, 14, 15, 16, 17, 300].map((length) => {
			const source = mixed(length);
			const joined = ["first", ...source, "x", "y"];
			joined.push("pushed");
			const copy = [...source];
			copy.push(length);
			return [joined, copy];
		});
	},
	packedPrimitives() {
		const prefix = { first: true };
		const source = Array.from({ length: 32 }, (_, index) => (index === 7 ? -0 : index));
		const copy = [prefix, ...source, null];
		return [copy[0] === prefix, copy];
	},
	otherIterables() {
		return [
			[...new Uint8Array([1, 2, 300]), "t"],
			["s", ..."a\u{1F600}b", "e"],
			[0, ...new Set([3, 1, 3]), ...new Map([[1, { a: 2 }]]), 7],
			[...new Set(), ...""],
		];
	},
	growingSet() {
		const source = new Set([1, 2]);
		source.delete(1);
		source.add(5);
		return [...source, source.size];
	},
	ownIterators() {
		class Sub extends Array {
			*[Symbol.iterator]() {
				yield "sub";
			}
		}
		class Plain extends Array {}
		const own = [1, 2];
		own[Symbol.iterator] = function* () {
			yield 5;
			yield 6;
		};
		const plain = [...Plain.from([1, 2]), 3];
		return [[...Sub.from([1, 2]), 3], [...own, 1], plain, plain.constructor === Array];
	},
	notIterable() {
		return [
			attempt(() => [...null]),
			attempt(() => [...undefined, 1]),
			attempt(() => [1, ...5]),
			attempt(() => [...{}, 2]),
		];
	},
	inheritedElement() {
		Object.defineProperty(Array.prototype, 1, {
			configurable: true,
			get: () => "inherited",
		});
		try {
			return [...[1, , 3], 4];
		} finally {
			delete Array.prototype[1];
		}
	},
};

// Locked primordials refuse the patch itself.
const { inheritedElement, ...unpatched } = scenarios;
const chosen = process.env.PATCH_PRIMORDIALS ? { inheritedElement } : unpatched;
for (const [name, run] of Object.entries(chosen))
	console.log(`${name} ${show(attempt(run))}`);
