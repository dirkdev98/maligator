"use strict";

// Callees whose loops give each iteration its own scope, because closures capture the
// loop binding, inlined into callers that keep scoped loops of their own. A scope the
// copy leaves on the caller's environment chain makes the caller's next iteration copy
// the wrong bindings, so every caller records each round its loop runs.
function main() {
	const pending = [];

	// Callback consumers, inlined together with the callbacks their callers create.
	function each(values, visit, stop) {
		for (let index = 0; index < values.length; index++) {
			pending.push(() => index);
			visit(values[index]);
			if (index === stop) throw index;
		}
		return values.length;
	}

	function firstMatch(values, matches) {
		for (let index = 0; index < values.length; index++) {
			pending.push(() => index);
			if (matches(values[index])) return index;
		}
		return -1;
	}

	function scan(text, stop) {
		let count = 0;
		for (let index = 0; index < text.length; index++) {
			if (index === stop) throw new RangeError("scan");
			count += text.charCodeAt(index);
		}
		return count;
	}

	function scanScoped(text, stop) {
		for (let index = 0; index < text.length; index++) {
			pending.push(() => index);
			if (index === stop) throw new RangeError("scanScoped");
		}
		return text.length;
	}

	function rounds(later) {
		return later.map((read) => read()).join(",");
	}

	// Each round's closure shares its caller's scope chain where it is called.
	function caughtInCaller(stop) {
		const later = [];
		let caught = 0;
		for (let round = 0; round < 3; round++) {
			const collect = (limit) => {
				for (let step = 7; step < 10; step++) {
					later.push(() => round * 100 + step);
					if (step === limit) throw step;
				}
				return -1;
			};
			later.push(() => round);
			try {
				collect(stop);
			} catch (step) {
				caught += step;
			}
			later.push(() => round + caught * 1000);
		}
		return `${rounds(later)};${caught}`;
	}

	// The try body pushes a scope of its own, so the handler restores the try statement's
	// environment and drops the copy's scope with the inner one.
	function caughtWhereTryScopes(stop) {
		const later = [];
		let caught = 0;
		for (let round = 0; round < 3; round++) {
			const collect = (limit) => {
				for (let step = 7; step < 10; step++) {
					later.push(() => round * 100 + step);
					if (step === limit) throw step;
				}
				return -1;
			};
			later.push(() => round);
			try {
				collect(round === 1 ? -1 : stop);
				for (let lane = 0; lane < 2; lane++) later.push(() => round * 10 + lane);
			} catch (step) {
				caught += step;
			}
			later.push(() => round + caught * 1000);
		}
		return `${rounds(later)};${caught}`;
	}

	function returnedFromLoop(stop) {
		const later = [];
		let total = 0;
		for (let round = 0; round < 3; round++) {
			const collect = (limit) => {
				for (let step = 7; step < 10; step++) {
					later.push(() => round * 100 + step);
					if (step === limit) return step;
				}
				return -1;
			};
			later.push(() => round);
			total += collect(stop);
			later.push(() => round + total * 1000);
		}
		return `${rounds(later)};${total}`;
	}

	// Without a handler here, the throw leaves this frame and its chain with it.
	function escapesCaller(stop, later) {
		for (let round = 0; round < 2; round++) {
			const collect = (limit) => {
				for (let step = 7; step < 10; step++) {
					later.push(() => round * 100 + step);
					if (step === limit) throw step;
				}
				return -1;
			};
			later.push(() => round);
			collect(round === 1 ? stop : -1);
		}
	}

	function consumerCaught(stop) {
		const later = [];
		let seen = 0;
		for (let round = 0; round < 3; round++) {
			later.push(() => round);
			try {
				each(
					[4, 5, 6],
					(value) => {
						seen += value;
					},
					stop,
				);
			} catch (index) {
				seen += index * 1000;
			}
			later.push(() => round + seen * 10);
		}
		return `${rounds(later)};${seen}`;
	}

	function consumerReturned(wanted) {
		const later = [];
		let found = 0;
		for (let round = 0; round < 3; round++) {
			later.push(() => round);
			found += firstMatch([4, 5, 6], (value) => value === wanted + round);
			later.push(() => round + found * 10);
		}
		return `${rounds(later)};${found}`;
	}

	// A call the recording saw run may carry the callee's loop into the caller.
	function recordedCalls(stop) {
		const later = [];
		let caught = 0;
		for (let round = 0; round < 3; round++) {
			later.push(() => round);
			try {
				caught += scan("abc", stop);
			} catch {
				caught += 1;
			}
			try {
				caught += scanScoped("abc", stop);
			} catch {
				caught += 10;
			}
			later.push(() => round + caught * 10);
		}
		return `${rounds(later)};${caught}`;
	}

	for (let pass = 0; pass < 3; pass++) {
		pending.length = 0;
		console.log(caughtInCaller(8));
		console.log(caughtWhereTryScopes(8));
		console.log(returnedFromLoop(8));
		const attempts = [];
		for (let attempt = 0; attempt < 2; attempt++) {
			const later = [];
			try {
				escapesCaller(8 + attempt, later);
			} catch (step) {
				attempts.push(`${attempt}:${step}:${rounds(later)}`);
			}
		}
		console.log(attempts.join(" "));
		console.log(consumerCaught(1));
		console.log(consumerReturned(5 + pass));
		console.log(recordedCalls(1));
		console.log(rounds(pending));
	}
}

main();
