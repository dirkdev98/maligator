const scenario = process.env.MAL_TEST_PROMISE_ALL;
const events = [];

if (scenario === "fulfilled") {
	const symbol = Symbol("input");
	const promise = Promise.resolve(2);
	queueMicrotask(() => events.push("before"));
	const result = Promise.all([1, promise, true, "text", undefined, null, 3n, symbol]);
	promise.then(() => events.push("other reaction"));
	queueMicrotask(() => events.push("after"));
	const [number, resolved, boolean, string, undef, nil, bigint, returnedSymbol] =
		await result;
	events.push(number, resolved, boolean, string, undef === undefined, nil === null);
	events.push(bigint === 3n, returnedSymbol === symbol);
} else if (scenario === "pending") {
	const { promise, resolve } = Promise.withResolvers();
	queueMicrotask(() => events.push("before"));
	const result = Promise.all([0, promise, false]);
	queueMicrotask(() => {
		events.push("settle");
		resolve("pending value");
	});
	promise.then(() => events.push("other reaction"));
	queueMicrotask(() => events.push("after"));
	events.push(...(await result));
} else if (scenario === "rejected") {
	const slow = Promise.withResolvers();
	const rejected = Promise.reject("first settled");
	queueMicrotask(() => {
		events.push("before");
		slow.reject("second settled");
	});
	const result = Promise.all([0, slow.promise, true, rejected, "last"]);
	rejected.catch(() => events.push("other rejection reaction"));
	queueMicrotask(() => events.push("after"));
	try {
		await result;
	} catch (error) {
		events.push(error);
	}
} else if (scenario === "thenable") {
	const thenable = {
		get then() {
			events.push("get then");
			return (resolve) => {
				events.push("call then");
				resolve("thenable");
			};
		},
	};
	const result = Promise.all([0, thenable, Promise.resolve(2)]);
	events.push("after call");
	events.push(...(await result));
} else if (scenario === "subclass") {
	class SubPromise extends Promise {
		then(...args) {
			events.push("subclass then");
			return super.then(...args);
		}
	}
	events.push(...(await Promise.all([0, SubPromise.resolve(2), true])));
} else if (scenario === "patch-resolve") {
	const resolve = Promise.resolve;
	Promise.resolve = function (value) {
		events.push("resolve", value);
		return resolve.call(this, value + 1);
	};
	const result = Promise.all([1, 2]);
	Promise.resolve = resolve;
	events.push(...(await result));
} else if (scenario === "patch-then") {
	const then = Promise.prototype.then;
	Promise.prototype.then = function (fulfilled, rejected) {
		events.push("then");
		return then.call(this, fulfilled, rejected);
	};
	const result = Promise.all([0, Promise.resolve(1)]);
	Promise.prototype.then = then;
	events.push(...(await result));
}

console.log(JSON.stringify(events));
