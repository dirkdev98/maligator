import { Worker } from "maligator:workers";

const REASONS = ["error", "number", "undefined", "object"];

/** What `value` says of the reason itself, which a wrapping error would replace. */
const describe = (value) =>
	value instanceof Error
		? `${value.name} ${value.message}`
		: (JSON.stringify(value) ?? "undefined");

async function fail(entry, reason) {
	const worker = new Worker(entry, { data: reason });
	worker.ready.catch(() => {});
	const events = [];
	const errors = [];
	worker.addEventListener("error", ({ error }) => {
		errors.push(error);
		events.push(`error ${describe(error)}`);
	});
	worker.port.onmessage = ({ data }) => events.push(`message ${data}`);
	const closed = await worker.closed;
	// A second delivery would follow the first in a later turn.
	await new Promise((resolve) => setTimeout(resolve, 5));
	events.push(`closed ${closed.reason} ${closed.code}`);
	if ("error" in closed) events.push(`same reason ${closed.error === errors[0]}`);
	return events;
}

/** Prints what the parent of a worker that rejects sees, for each kind of reason. */
export async function reportFailures(entry) {
	for (const reason of REASONS)
		console.log(`${reason}: ${(await fail(entry, reason)).join(", ")}`);
}
