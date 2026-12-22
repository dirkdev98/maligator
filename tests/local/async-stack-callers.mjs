// Prints the frames of errors created after a suspension, with the callers that await them.
const frames = (error) =>
	error.stack
		.split("\n")
		.slice(1)
		.map((line) => {
			const [, awaited, name, position] =
				/^ {4}at (async )?(?:(\S+) \()?.*?:(\d+:\d+)\)?$/.exec(line);
			// Node leaves a module's own frame unnamed.
			return `${awaited ?? ""}${name === "<anonymous>" ? "" : (name ?? "")} ${position}`;
		});
const report = (label, error) => console.log(label, JSON.stringify(frames(error)));

function inner() {
	return new Error("inner");
}
async function leaf() {
	await null;
	return inner();
}
async function middle() {
	const error = await leaf();
	return error;
}
async function outer() {
	return await middle();
}
report("nested awaits", await outer());

async function failing() {
	await null;
	throw new Error("failed");
}
async function catching() {
	try {
		await failing();
	} catch (error) {
		return error;
	}
}
report("a rejection", await catching());

async function* values() {
	yield await leaf();
}
async function consume() {
	for await (const error of values()) return error;
}
const [first, awaiting] = frames(await consume()).slice(1);
console.log("an async generator", first, awaiting);

async function resumedTwice() {
	await leaf();
	return await leaf();
}
report("a later suspension", await resumedTwice());

async function detached() {
	await null;
	return inner();
}
const pending = detached();
await null;
report("a caller that awaits later", await pending);

async function sibling() {
	await null;
	await null;
	return inner();
}
const [, second] = await Promise.all([outer(), sibling()]);
console.log("a sibling of an awaited call", second.stack.includes("outer"));
