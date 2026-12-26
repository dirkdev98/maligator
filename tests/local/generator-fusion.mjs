function* sequence(seed) {
	for (let index = 0; index < 12; index++) yield (seed + index * 3) & 255;
	return 999;
}

function traversal() {
	let checksum = 0;
	for (let round = 0; round < 16; round++) {
		for (const value of sequence(round)) checksum += value;
		for (const value of sequence(round)) {
			if (value & 1) continue;
			checksum += value;
			if (value > 9) break;
		}
	}
	return checksum;
}

function* sentSequence(seed) {
	for (let index = 0; index < 4; index++) {
		const sent = yield seed + index;
		if (sent !== undefined) throw 123;
	}
}

function sentValues() {
	let checksum = 0;
	for (let round = 0; round < 8; round++) {
		for (const value of sentSequence(round)) checksum += value;
	}
	return checksum;
}

function* throwingSequence(seed) {
	for (let index = 0; index < 5; index++) {
		if (index === 3) throw seed + index;
		yield seed + index;
	}
}

function exceptions() {
	let checksum = 0;
	const caught = [];
	for (let round = 0; round < 4; round++) {
		try {
			for (const value of throwingSequence(round)) checksum += value;
		} catch (error) {
			caught.push(error);
		}
	}
	return { checksum, caught };
}

function consumerExceptions() {
	let checksum = 0;
	const caught = [];
	for (let round = 0; round < 4; round++) {
		try {
			for (const value of sequence(round)) {
				if (value > 6) throw value;
				checksum += value;
			}
		} catch (error) {
			caught.push(error);
		}
	}
	return { checksum, caught };
}

function consumerAllocation() {
	const retained = [];
	for (let round = 0; round < 16; round++) {
		for (const value of sequence(round)) retained.push({ value, label: String(value) });
	}
	return retained.map((entry) => entry.value).join(",");
}

function* specialSequence(seed) {
	for (let index = 0; index < 3; index++) yield seed / (index + 1);
}

function specialNumbers() {
	const result = [];
	for (const value of specialSequence(-0)) result.push(Object.is(value, -0));
	for (const value of specialSequence(NaN)) result.push(Number.isNaN(value));
	for (const value of specialSequence(Infinity)) result.push(value === Infinity);
	for (const value of specialSequence(-Infinity)) result.push(value === -Infinity);
	return result;
}

function* initializedSequence(seed) {
	if (seed < 0) return;
	const step = seed + 2;
	for (let index = 0; index < 3; index++) yield step + index;
}

function earlyCompletion() {
	let checksum = 0;
	for (let round = -2; round < 3; round++) {
		for (const value of initializedSequence(round)) checksum += value;
	}
	return checksum;
}

function* observedSequence(seed) {
	for (let index = 0; index < 3; index++) yield seed + index;
}

function prototypeObservation() {
	const prototype = Object.getPrototypeOf(observedSequence(0));
	prototype.next = () => ({ value: 71, done: true });
	let checksum = 0;
	for (const value of observedSequence(1)) checksum += value;
	return checksum;
}

const cleanup = [];
function* cleanupSequence(seed) {
	try {
		for (let index = 0; index < 3; index++) yield seed + index;
	} finally {
		cleanup.push(seed);
	}
}

function closing() {
	let checksum = 0;
	for (let round = 0; round < 3; round++) {
		for (const value of cleanupSequence(round)) {
			checksum += value;
			break;
		}
	}
	return { checksum, cleanup };
}

function* coercingSequence(seed) {
	for (let index = 0; index < 3; index++) yield seed + index;
}

function coercion() {
	const events = [];
	let checksum = 0;
	for (const value of coercingSequence({
		valueOf() {
			events.push("coerce");
			return 5;
		},
	}))
		checksum += value;
	return { checksum, events };
}

function* range(start, limit) {
	for (let index = 0; index < limit; ++index) yield start + index;
}

function dynamicArguments() {
	const events = [];
	const observed = {
		valueOf() {
			events.push("coerce");
			return 2;
		},
	};
	function drain(start, limit) {
		for (const value of range(start, limit)) {
			events.push(value);
			if (value === 3) break;
		}
	}
	drain(1, 3);
	drain(observed, 4);
	drain(2, observed);
	try {
		drain(1, Symbol());
	} catch (error) {
		events.push(error.name);
	}
	return events;
}

function* counting(limit, events) {
	try {
		for (let index = 0; index < limit; index++) yield { index, text: `v${index}` };
		return "result";
	} finally {
		events.push("closed");
	}
}

/** What a consumer sees when something besides the loop moves or replaces its generator. */
function sharedIterators() {
	const consume = (change) => {
		const events = [];
		const iterator = counting(6, events);
		try {
			for (const { index, text } of iterator) {
				events.push(text);
				if (index === 1) change(iterator, events);
			}
		} catch (error) {
			events.push(`${error.name} ${error.message}`);
		}
		events.push(iterator.next().done);
		return events;
	};
	return [
		consume(() => {}),
		consume((iterator, events) => events.push(iterator.next().value.text)),
		consume((iterator, events) => events.push(iterator.return("early"))),
		consume((iterator) => iterator.throw(new RangeError("thrown"))),
		consume((iterator) => {
			iterator.next = () => ({ done: true });
		}),
		consume((iterator, events) => {
			iterator.return = () => events.push("own return");
			throw new RangeError("left");
		}),
	];
}

function ownNext() {
	const iterator = counting(3, []);
	let calls = 0;
	iterator.next = () => ({ value: calls, done: calls++ === 2 });
	return [...iterator];
}

function reentered() {
	const events = [];
	function* outer() {
		yield 1;
		try {
			for (const value of active) events.push(value);
		} catch (error) {
			events.push(error.name);
		}
		yield 2;
	}
	const active = outer();
	for (const value of active) events.push(value);
	return events;
}

function delegated() {
	const events = [];
	const results = {
		[Symbol.iterator]() {
			let at = 0;
			return {
				next: () => ({
					get done() {
						events.push("done");
						return at === 2;
					},
					get value() {
						events.push("value");
						return at++;
					},
				}),
				return: () => (events.push("return"), {}),
			};
		},
	};
	function* outer() {
		events.push(yield* counting(1, events));
		yield* results;
		yield* results;
	}
	for (const value of outer()) {
		events.push(value);
		if (value === 0 && events.length > 12) break;
	}
	return events;
}

/** Nothing but the suspended body refers to what it reads back, across many collections. */
function* keeping(rounds) {
	for (let round = 0; round < rounds; round++) {
		const kept = { round, list: [round, `r${round}`] };
		yield Array.from({ length: 8 }, (_, index) => ({ index }));
		if (kept.list[1] !== `r${round}` || kept.round !== round) throw new Error("lost");
	}
}

function suspendedState() {
	let total = 0;
	for (const list of keeping(300)) total += list.length + list[7].index;
	return total;
}

console.log(
	JSON.stringify({
		sharedIterators: sharedIterators(),
		ownNext: ownNext(),
		reentered: reentered(),
		delegated: delegated(),
		suspendedState: suspendedState(),
		traversal: traversal(),
		dynamicArguments: dynamicArguments(),
		sentValues: sentValues(),
		exceptions: exceptions(),
		consumerExceptions: consumerExceptions(),
		consumerAllocation: consumerAllocation(),
		specialNumbers: specialNumbers(),
		earlyCompletion: earlyCompletion(),
		prototypeObservation: prototypeObservation(),
		closing: closing(),
		coercion: coercion(),
	}),
);
