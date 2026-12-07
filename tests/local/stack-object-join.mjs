// Inlining unrolls `descend`, so one path allocates `{ x, y }` on the stack while
// its siblings allocate on the heap; the joined result must stay the sibling's value.
function run() {
	let proxied = false;
	let current;
	function prepare() {
		current = proxied ? new Proxy({ x: 2 }, {}) : { x: 2, y: 1 };
	}
	let turn = 0;
	function descend(depth) {
		if (depth > 0) return descend(depth - 1);
		prepare();
		return Object.preventExtensions(current);
	}
	function read() {
		return descend(1 + (turn++ & 1));
	}
	function call(target) {
		return target();
	}
	function sample(phase) {
		let result;
		for (let i = 0; i < 4; i++) result = call(read);
		console.log(
			phase,
			typeof result,
			Object.isExtensible(result),
			Object.isSealed(result),
			Object.isFrozen(result),
		);
	}
	for (let i = 0; i < 8; i++) call(read);
	sample("plain");
	proxied = true;
	sample("proxied");
}
run();
