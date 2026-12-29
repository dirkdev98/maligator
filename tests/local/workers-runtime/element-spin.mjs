// The typed array gives this loop a second version, which has to stop as well.
setTimeout(() => {
	parentPort.postMessage("spinning");
	const counts = new Float64Array(8);
	for (let at = 0; at < counts.length; at = (at + 1) & 7) counts[at] += 1;
	console.log("left the loop", counts[0]);
}, 0);
import { parentPort } from "maligator:workers";
