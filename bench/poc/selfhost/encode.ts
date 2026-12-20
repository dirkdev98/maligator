/**
 * Host entry of the self-hosting probe: reads the batch, runs the encoder kernel
 * over it and digests every object as the store keys records, so the checksum
 * equals `bench/poc/native-host/encode.ts` on the same sizes. The probe compiles
 * this file with the new compiler; on Node it is the control.
 *
 *   node bench/poc/selfhost/encode.ts <sizes.json>
 *
 * Prints one JSON line.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { encodeBatch } from "./kernel.ts";

const sizesFile = process.argv[2];
if (sizesFile === undefined) throw new Error("usage: encode.ts <sizes.json>");
const sizes = JSON.parse(readFileSync(sizesFile, "utf8")) as Array<number>;
const readyMs = performance.now();
const encodeStart = process.cpuUsage();
const objects = encodeBatch(sizes, 0, sizes.length);
const encodeCpu = process.cpuUsage(encodeStart);
const encodedMs = performance.now();
const hashStart = process.cpuUsage();
const combined = createHash("sha256");
let objectBytes = 0;
for (const object of objects) {
	combined.update(createHash("sha256").update(object).digest());
	objectBytes += object.length;
}
const checksum = combined.digest("hex");
const hashCpu = process.cpuUsage(hashStart);
const hashedMs = performance.now();
console.log(
	JSON.stringify({
		checksum,
		functions: sizes.length,
		objectBytes,
		readyMs,
		encodeMs: encodedMs - readyMs,
		hashMs: hashedMs - encodedMs,
		encodeCpuUs: encodeCpu.user + encodeCpu.system,
		hashCpuUs: hashCpu.user + hashCpu.system,
	}),
);
