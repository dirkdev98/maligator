async function* sequence(value) {
	yield 0;
	yield value;
}

function check(condition, message) {
	if (!condition) throw new Error(message);
}

async function main() {
	for (let i = 0; i < 128; i++) {
		const iterator = sequence(i);
		const first = iterator.next();
		const second = iterator.next();
		const end = iterator.return(i + 1);
		const a = await first;
		const b = await second;
		const c = await end;
		check(!a.done && a.value === 0, "first queued next");
		check(!b.done && b.value === i, "second queued next");
		check(c.done && c.value === i + 1, "queued return");
	}
	const iterator = sequence("value");
	const first = iterator.next();
	const second = iterator.next();
	const error = new Error("queued throw");
	const rejected = iterator.throw(error).then(
		() => false,
		(reason) => reason === error,
	);
	const afterThrow = iterator.next();
	check((await first).value === 0, "next before throw");
	check((await second).value === "value", "second next before throw");
	check(await rejected, "queued throw rejection");
	check((await afterThrow).done, "next after throw");

	for (let i = 0; i < 128; i++) {
		const abandoned = sequence({ value: i });
		check((await abandoned.next()).value === 0, "abandoned first yield");
	}
	globalThis.__mal_collect_garbage?.();
	console.log("async-generator-snapshot PASS");
}
await main();
