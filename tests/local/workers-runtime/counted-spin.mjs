// The test of this loop only compares Numbers, so a turn ends with a copy of it.
setTimeout(() => {
	parentPort.postMessage("spinning");
	let total = 0;
	for (let turn = 0; turn < Infinity; turn += 0.5) total = (total + turn) % 1024;
	console.log("left the loop", total);
}, 0);
import { parentPort } from "maligator:workers";
