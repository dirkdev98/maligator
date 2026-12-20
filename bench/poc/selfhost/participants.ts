/**
 * The Node control of the self-hosting probe: the encoder batch on a number of
 * participants, the coordinator thread plus helper threads, each encoding a
 * contiguous slice of about equal instruction words and digesting its own objects,
 * as a store keys records. Only the 32-byte digests cross threads, so the combined
 * checksum equals `encode.ts` for any participant count.
 *
 *   node bench/poc/selfhost/participants.ts <sizes.json> <participants>
 *
 * Prints one JSON line. Times are milliseconds since process start; CPU is the whole
 * process, every thread included.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { encodeBatch } from "./kernel.ts";

interface Slice {
	readonly first: number;
	readonly end: number;
}

interface Digested {
	readonly digests: Uint8Array<ArrayBuffer>;
	readonly objectBytes: number;
}

/** Epoch milliseconds; each thread has its own `performance` origin. */
const now = () => performance.timeOrigin + performance.now();

function digestSlice(sizes: ReadonlyArray<number>, slice: Slice): Digested {
	const objects = encodeBatch(sizes, slice.first, slice.end);
	const digests = new Uint8Array(32 * objects.length);
	let objectBytes = 0;
	for (let index = 0; index < objects.length; index++) {
		digests.set(createHash("sha256").update(objects[index]!).digest(), index * 32);
		objectBytes += objects[index]!.length;
	}
	return { digests, objectBytes };
}

/** Contiguous slices of about `total / count` instruction words each. */
function slices(sizes: ReadonlyArray<number>, count: number): Array<Slice> {
	let total = 0;
	for (const size of sizes) total += size;
	const out: Array<Slice> = [];
	let first = 0;
	let words = 0;
	for (let index = 0; index < sizes.length && out.length < count - 1; index++) {
		words += sizes[index]!;
		if (words >= (total * (out.length + 1)) / count) {
			out.push({ first, end: index + 1 });
			first = index + 1;
		}
	}
	out.push({ first, end: sizes.length });
	return out;
}

if (isMainThread) {
	const [sizesFile, countText] = process.argv.slice(2);
	if (sizesFile === undefined || countText === undefined)
		throw new Error("usage: participants.ts <sizes.json> <participants>");
	const participants = Number(countText);
	if (!Number.isInteger(participants) || participants < 1)
		throw new Error("participants must be a positive integer");
	const sizes = JSON.parse(readFileSync(sizesFile, "utf8")) as Array<number>;
	const readyMs = performance.now();
	const [own, ...helped] = slices(sizes, participants);
	const helpers = helped.map((slice) => {
		const spawnedAt = now();
		const worker = new Worker(new URL(import.meta.url), { workerData: { sizes, slice } });
		const ready = new Promise<number>((resolve) => {
			worker.once("message", (message: { readyAt: number }) =>
				resolve(message.readyAt - spawnedAt),
			);
		});
		const done = new Promise<Digested>((resolve, reject) => {
			worker.on("message", (message: Digested | { readyAt: number }) => {
				if ("digests" in message) resolve(message);
			});
			worker.once("error", reject);
		});
		return { ready, done };
	});
	const mine = digestSlice(sizes, own!);
	const results = [mine, ...(await Promise.all(helpers.map((helper) => helper.done)))];
	const helperReadyMs = await Promise.all(helpers.map((helper) => helper.ready));
	const combined = createHash("sha256");
	let objectBytes = 0;
	for (const result of results) {
		combined.update(result.digests);
		objectBytes += result.objectBytes;
	}
	const checksum = combined.digest("hex");
	const doneMs = performance.now();
	const cpu = process.cpuUsage();
	console.log(
		JSON.stringify({
			checksum,
			participants,
			functions: sizes.length,
			objectBytes,
			readyMs,
			helperReadyMs,
			doneMs,
			cpuUserMs: cpu.user / 1000,
			cpuSystemMs: cpu.system / 1000,
		}),
	);
} else {
	parentPort!.postMessage({ readyAt: now() });
	const { sizes, slice } = workerData as { sizes: Array<number>; slice: Slice };
	const result = digestSlice(sizes, slice);
	parentPort!.postMessage(result, [result.digests.buffer]);
}
