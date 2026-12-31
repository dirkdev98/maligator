import assert from "node:assert/strict";

const allocations = Number(process.env.GENERATOR_GC_ALLOCATIONS ?? 1_000_000);

function churn() {
	const before = process.memoryUsage().heapUsed;
	let last;
	for (let index = 0; index < allocations; index++) last = { index };
	return { last, growth: process.memoryUsage().heapUsed - before };
}

function* values() {
	const keep = { marker: "live" };
	yield churn();
	assert.equal(keep.marker, "live");
}

function* nested() {
	for (const value of values()) yield value;
}

function* delegated() {
	yield* values();
}

async function* asyncDelegated(iterator) {
	return yield* iterator;
}

function* sends() {
	const keep = { marker: "live" };
	const sent = yield;
	const sample = churn();
	assert.equal(keep.marker, "live");
	assert.equal(sent.marker, "sent");
	yield sample;
}

function* catches() {
	const keep = { marker: "live" };
	try {
		yield;
	} catch (error) {
		const sample = churn();
		assert.equal(keep.marker, "live");
		assert.equal(error.marker, "thrown");
		yield sample;
		return;
	}
}

function* returns() {
	const keep = { marker: "live" };
	try {
		yield;
	} finally {
		const sample = churn();
		assert.equal(keep.marker, "live");
		yield sample;
	}
}

function check(route, { last, growth }) {
	assert.equal(last.index, allocations - 1);
	assert.ok(growth < 24 * 1024 * 1024, `${route} retained ${growth} bytes in one step`);
}

for (const value of values()) check("for-of", value);
for (const value of nested()) check("nested for-of", value);
check("next", values().next().value);
check("spread", [...values()][0]);
const [destructured] = values();
check("destructuring", destructured);
check("yield*", delegated().next().value);
check("Array.from", Array.from(values())[0]);

const send = sends();
send.next();
check("next with argument", send.next({ marker: "sent" }).value);
const throwing = catches();
throwing.next();
check("throw", throwing.throw({ marker: "thrown" }).value);
const returning = returns();
returning.next();
check("return", returning.return({ marker: "returned" }).value);
assert.equal(returning.next().value.marker, "returned");

for await (const value of values()) check("for await", value);

const asyncSend = asyncDelegated(sends());
await asyncSend.next();
check("async yield* next", (await asyncSend.next({ marker: "sent" })).value);
const asyncThrow = asyncDelegated(catches());
await asyncThrow.next();
check("async yield* throw", (await asyncThrow.throw({ marker: "thrown" })).value);
const asyncReturn = asyncDelegated(returns());
await asyncReturn.next();
check("async yield* return", (await asyncReturn.return({ marker: "returned" })).value);
assert.equal((await asyncReturn.next()).value.marker, "returned");

console.log("generator resume permits collection");
