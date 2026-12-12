import { once } from "node:events";

export const MESSAGE_WINDOW = 256;

function createMessage(kind, index) {
	if (kind === "text") return `event:${index}:ready`;
	return { index, text: "ready", values: [index * 2, index * 2 + 1] };
}

function readMessage(kind, message, index) {
	if (kind === "text") {
		const prefix = "event:";
		const suffix = ":ready";
		const received = Number(message.slice(prefix.length, -suffix.length));
		if (!message.startsWith(prefix) || !message.endsWith(suffix) || received !== index)
			throw new Error(`Text payload mismatch at ${index}`);
		return received;
	}
	if (
		message.index !== index ||
		message.text !== "ready" ||
		message.values[0] !== index * 2 ||
		message.values[1] !== index * 2 + 1
	) {
		throw new Error(`Object payload mismatch at ${index}`);
	}
	return message.index;
}

export async function sendMessages(target, kind, count) {
	let checksum = 0;
	for (let start = 0; start < count; start += MESSAGE_WINDOW) {
		const end = Math.min(start + MESSAGE_WINDOW, count);
		const acknowledged = once(target, "message");
		for (let index = start; index < end; index++) {
			target.postMessage(createMessage(kind, index));
		}
		const [{ received, sum }] = await acknowledged;
		if (received !== end) throw new Error(`Expected acknowledgement of ${end} messages`);
		checksum += sum;
	}
	return checksum;
}

export function receiveMessages(target, kind, count, finish) {
	return new Promise((resolve, reject) => {
		let received = 0;
		let sum = 0;
		let checksum = 0;
		function receive(message) {
			try {
				sum += readMessage(kind, message, received++);
				if (received === count) {
					target.off("message", receive);
					finish?.();
				}
				if (received % MESSAGE_WINDOW === 0 || received === count) {
					target.postMessage({ received, sum });
					checksum += sum;
					sum = 0;
				}
				if (received === count) resolve(checksum);
			} catch (error) {
				target.off("message", receive);
				reject(error);
			}
		}
		target.on("message", receive);
	});
}

export function writeTransferMarker(view, index) {
	view.setUint32(0, index, true);
	view.setUint32(view.byteLength / 2, index ^ 0x12345678, true);
	view.setUint32(view.byteLength - 4, index ^ 0xcafe1234, true);
}

export function checkTransferMarker(buffer, bytes, index) {
	const view = new DataView(buffer);
	if (
		view.byteLength !== bytes ||
		view.getUint32(0, true) !== index ||
		view.getUint32(bytes / 2, true) !== (index ^ 0x12345678) >>> 0 ||
		view.getUint32(bytes - 4, true) !== (index ^ 0xcafe1234) >>> 0
	) {
		throw new Error(`Transferred payload mismatch at ${index}`);
	}
	return view;
}

export function postBuffer(target, buffer) {
	target.postMessage(buffer, [buffer]);
	if (buffer.byteLength !== 0) throw new Error("ArrayBuffer transfer failed to detach");
}
