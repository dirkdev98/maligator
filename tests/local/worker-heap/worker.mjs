import { parentPort } from "maligator:workers";

function temporaryBuffer(index) {
	return new Uint8Array(new ArrayBuffer(2 ** 20))[index];
}

parentPort.onmessage = ({ data }) => {
	if (data === "managed") {
		const retained = [];
		for (let index = 0; index < 512_000; index++) retained.push({ index });
		parentPort.postMessage(retained.length);
	} else if (data === "backing stores") {
		const retained = [];
		for (let index = 0; index < 64; index++) retained.push(new ArrayBuffer(2 ** 20));
		parentPort.postMessage(retained.length);
	} else if (data === "reclaimable") {
		let zeroes = 0;
		for (let index = 0; index < 64; index++) {
			if (temporaryBuffer(index) === 0) zeroes++;
		}
		parentPort.postMessage(zeroes);
	} else {
		parentPort.postMessage(data + 1);
	}
	parentPort.close();
};
