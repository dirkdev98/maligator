import { Buffer } from "node:buffer";
import { runRuntimeGapCase } from "../case-runner.mjs";

const records = [
	[3, -120, "café"],
	[7, 513, "north station"],
	[1, 24, "桜"],
	[5, -4, "blue lantern"],
];
const frames = records.map(([kind, delta, label]) => {
	const payload = Buffer.from(label, "utf8");
	const header = Buffer.alloc(7);
	header.writeUInt32BE(payload.length + 3);
	header.writeInt16BE(delta, 4);
	header.writeUInt8(kind, 6);
	return Buffer.concat([header, payload]);
});
const packet = Buffer.concat(frames);
const end = packet.length;

function run(scale) {
	const packets = 2048 * scale;
	let checksum = 0;
	for (let i = 0; i < packets; i++) {
		let offset = 0;
		while (offset < end) {
			const next = offset + 4 + packet.readUInt32BE(offset);
			const delta = packet.readInt16BE(offset + 4);
			const kind = packet.readUInt8(offset + 6);
			const label = packet.subarray(offset + 7, next).toString("utf8");
			checksum += delta + kind + label.length + label.charCodeAt(label.length - 1);
			offset = next;
		}
	}
	return { operations: packets * records.length, checksum };
}

runRuntimeGapCase("buffer-frame-parser", run);
