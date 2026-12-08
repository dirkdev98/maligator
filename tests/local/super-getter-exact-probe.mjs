"use strict";
// Each call builds fresh classes, so a super read's base is a new object per call. A
// `foreign` prototype comes from another call: its getters share this call's code but
// not its bindings.
function scenario(label, { mutate = true, foreign } = {}) {
	let baseReads = 0;
	let wrongReceivers = 0;
	class Base {
		get value() {
			baseReads++;
			return "base";
		}
	}
	class Middle extends Base {
		get value() {
			if (this !== leaf) wrongReceivers++;
			return "middle>" + super.value;
		}
	}
	class Leaf extends Middle {
		get value() {
			return "leaf>" + super.value;
		}
	}
	class Other {
		get value() {
			if (this !== leaf) wrongReceivers++;
			return "other";
		}
	}
	const leaf = new Leaf();
	function read() {
		return leaf.value;
	}
	const counts = new Map();
	for (let i = 0; i < 600; i++) {
		if (mutate && i === 150) {
			Object.defineProperty(Middle.prototype, "value", {
				get() {
					if (this !== leaf) wrongReceivers++;
					return "redefined";
				},
				configurable: true,
			});
		} else if (mutate && i === 250) {
			delete Middle.prototype.value;
		} else if (mutate && i === 350) {
			Object.setPrototypeOf(Middle.prototype, Other.prototype);
		} else if (mutate && i === 450) {
			Object.defineProperty(Other.prototype, "value", {
				value: "data",
				configurable: true,
			});
		} else if (mutate && i === 500) {
			Object.defineProperty(Middle.prototype, "value", {
				set(v) {},
				configurable: true,
			});
		}
		if (i === 550 && foreign !== undefined)
			Object.setPrototypeOf(Leaf.prototype, foreign);
		const result = read();
		counts.set(result, (counts.get(result) ?? 0) + 1);
	}
	const report = () =>
		console.log(label, "baseReads=" + baseReads, "wrongReceivers=" + wrongReceivers);
	console.log(label, [...counts].map(([key, n]) => key + "=" + n).join(" "));
	report();
	return { prototype: Middle.prototype, report };
}
scenario("first");
scenario("second");
scenario("third");
const source = scenario("source", { mutate: false });
scenario("cross", { foreign: source.prototype });
source.report();
