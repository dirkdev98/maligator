// Events a stream still emits when destroy() runs after 'finish' or 'end' was scheduled.
import { Duplex, Readable, Writable } from "node:stream";

function trace(stream) {
	const events = [];
	for (const name of ["prefinish", "finish", "end", "close", "error"]) {
		stream.on(name, (error) =>
			events.push(
				`${name}${name === "error" ? `(${error.message})` : ""}${stream.destroyed ? "/destroyed" : ""}`,
			),
		);
	}
	return events;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const write = (chunk, encoding, callback) => callback();

async function scenario(label, run) {
	const events = await run();
	console.log(`${label}: ${events.join(" ")}`);
}

await scenario("sync _final, then destroy", async () => {
	const stream = new Writable({ write, final: (callback) => callback() });
	const events = trace(stream);
	stream.end("oak");
	stream.destroy();
	await settle();
	return events;
});

await scenario("async _final completes, then destroy", async () => {
	const { promise: finalCallback, resolve: enteredFinal } = Promise.withResolvers();
	const stream = new Writable({ write, final: enteredFinal });
	const events = trace(stream);
	stream.end("oak");
	const complete = await finalCallback;
	complete();
	stream.destroy();
	await settle();
	return events;
});

await scenario("destroy while _final is pending", async () => {
	const { promise: finalCallback, resolve: enteredFinal } = Promise.withResolvers();
	const stream = new Writable({ write, final: enteredFinal });
	const events = trace(stream);
	stream.end("oak");
	const complete = await finalCallback;
	stream.destroy();
	complete();
	await settle();
	return events;
});

await scenario("no _final, end then destroy", async () => {
	const stream = new Writable({ write });
	const events = trace(stream);
	stream.end("oak");
	stream.destroy();
	await settle();
	return events;
});

await scenario("_final then destroy with an error", async () => {
	const stream = new Writable({ write, final: (callback) => callback() });
	const events = trace(stream);
	stream.end("oak");
	stream.destroy(new Error("felled"));
	await settle();
	return events;
});

await scenario("end callback and state after _final then destroy", async () => {
	const stream = new Writable({ write, final: (callback) => callback() });
	const events = trace(stream);
	stream.end("oak", (error) => events.push(`callback(${error?.code ?? "none"})`));
	stream.destroy();
	await settle();
	events.push(`writableFinished=${stream.writableFinished}`);
	return events;
});

await scenario("readable end scheduled, then destroy", async () => {
	const stream = new Readable({ read() {} });
	const events = trace(stream);
	stream.push("pine");
	stream.push(null);
	await settle();
	events.push(`read(${stream.read()})`);
	stream.destroy();
	await settle();
	events.push(`readableEnded=${stream.readableEnded}`);
	return events;
});

await scenario("readable end scheduled, then destroy with an error", async () => {
	const stream = new Readable({ read() {} });
	const events = trace(stream);
	stream.push("pine");
	stream.push(null);
	await settle();
	events.push(`read(${stream.read()})`);
	stream.destroy(new Error("felled"));
	await settle();
	return events;
});

await scenario("duplex ended both ways, then destroy", async () => {
	const stream = new Duplex({ read() {}, write, final: (callback) => callback() });
	const events = trace(stream);
	stream.push(null);
	stream.resume();
	await settle();
	stream.end("oak");
	stream.destroy();
	await settle();
	return events;
});
