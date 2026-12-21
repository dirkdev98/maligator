import { pathToFileURL } from "node:url";

export async function load() {
	if (false) {
		await import("../dynamic-import-computed-target.mjs");
		await import("./commonjs.cjs");
	}
	const target = import.meta.dirname + "/../dynamic-import-computed-target.mjs";
	let coercions = 0;
	const relative = {
		toString() {
			coercions++;
			return "../dynamic-import-computed-target.mjs";
		},
	};
	const [first, second, third] = await Promise.all([
		import(relative),
		import(target),
		import(pathToFileURL(target).href),
	]);
	const repeated = await import(target);
	const literal = await import("../dynamic-import-computed-target.mjs");
	console.log(
		first.value,
		first === second,
		first === third,
		first === repeated,
		first === literal,
	);
	console.log(coercions, globalThis.dynamicImportInitCount);

	const cjs = await import("./" + "commonjs.cjs");
	console.log(
		Object.keys(cjs).join(","),
		cjs.named,
		cjs.default === cjs["module.exports"],
	);

	const builtin = await import("http" + "2");
	const url = await import("node:" + "url");
	console.log(typeof builtin.connect, url.pathToFileURL === pathToFileURL);
	const asyncHooks = await import("node:async_hooks");
	const bareAsyncHooks = await import("async_" + "hooks");
	const https = await import("node:https");
	const timers = await import("node:timers/promises");
	console.log(
		typeof asyncHooks.AsyncLocalStorage,
		asyncHooks === bareAsyncHooks,
		new https.Agent() instanceof https.Agent,
		typeof https.request,
		await timers.setTimeout(0, "ready"),
	);

	try {
		await import("./" + "missing.mjs");
	} catch (error) {
		console.log(error.code);
	}
}
