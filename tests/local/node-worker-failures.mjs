import { isMainThread, Worker, workerData } from "node:worker_threads";

// The worker names no listener and no `process`, whose hooks also shape a rejection.
const failures = {
	undefined: () => undefined,
	null: () => null,
	primitive: () => 7,
	object: () => ({ marker: 42 }),
	error: () => Object.assign(new RangeError("failed"), { code: "ECODE", hook() {} }),
};
const describe = (failure) =>
	failure instanceof Error
		? [failure.name, failure.code, failure.message, "hook" in failure]
		: [typeof failure, failure];

const run = (route, kind) =>
	new Promise((resolve) => {
		const events = [];
		new Worker(new URL("./node-worker-failures.mjs", import.meta.url), {
			workerData: { route, kind },
		})
			.on("error", (failure) => events.push(describe(failure)))
			.on("exit", (code) => resolve([route, kind, events, code]));
	});

if (isMainThread) {
	const runs = ["throw", "reject"].flatMap((route) =>
		Object.keys(failures).map((kind) => run(route, kind)),
	);
	// A function has no source text in a compiled program, so only its throw compares.
	for (const result of await Promise.all([...runs, run("throw", "function")]))
		console.log(JSON.stringify(result));

	const missing = new URL(`./${["no", "such", "worker"].join("-")}.mjs`, import.meta.url);
	const events = [];
	await new Promise((resolve) => {
		new Worker(missing)
			.on("online", () => events.push("online"))
			.on("error", ({ code, message, requireStack }) => {
				events.push([
					code,
					message === `Cannot find module '${missing.pathname}'`,
					requireStack,
				]);
			})
			.on("exit", (code) => resolve(events.push(code)));
	});
	console.log(JSON.stringify(events));

	// Nobody listens for this one's 'error'.
	const uncaught = new Promise((resolve) => process.once("uncaughtException", resolve));
	new Worker(missing);
	console.log("uncaught", (await uncaught).code);
} else {
	const { route, kind } = workerData;
	const failure = kind === "function" ? () => {} : failures[kind]();
	if (route === "reject") Promise.reject(failure);
	else
		setTimeout(() => {
			throw failure;
		}, 0);
}
