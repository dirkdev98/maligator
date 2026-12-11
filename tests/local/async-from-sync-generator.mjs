// for await and yield* over intrinsic generators, interleaved with a microtask
// ticker so each step's tick count and the awaited completion values show in order.
const log = [];

function ticker(count) {
	let promise = Promise.resolve();
	for (let i = 0; i < count; i++) promise = promise.then(() => log.push(`t${i}`));
}

function* values() {
	yield 1;
	yield Promise.resolve(2);
	const sent = yield 3;
	log.push(`sent:${sent}`);
	return {
		then(resolve) {
			log.push("values:then");
			resolve("ret");
		},
	};
}

function* inner() {
	yield "a";
	return {
		then(resolve) {
			log.push("then");
			resolve("inner-return");
		},
	};
}

async function* delegate() {
	const returned = yield* inner();
	log.push(`delegate:${returned}`);
}

function* rejecting() {
	try {
		yield 1;
		yield Promise.reject(new Error("rejected"));
		yield 3;
	} finally {
		log.push("rejecting:finally");
	}
}

function* throwing() {
	yield 1;
	throw new Error("thrown");
}

function* delegating() {
	yield* [10, 11];
	yield 12;
}

async function consume(name, iterable) {
	try {
		for await (const value of iterable) log.push(`${name}:${value}`);
		log.push(`${name}:end`);
	} catch (error) {
		log.push(`${name}:caught:${error.message}`);
	}
}

async function breakEarly() {
	const generator = values();
	for await (const value of generator) {
		log.push(`break:${value}`);
		break;
	}
	log.push(`break:after:${JSON.stringify(generator.next())}`);
}

ticker(40);
await Promise.all([
	consume("values", values()),
	consume("delegate", delegate()),
	consume("rejecting", rejecting()),
	consume("throwing", throwing()),
	consume("delegating", delegating()),
	breakEarly(),
]);
console.log(log.join(" "));
