// A turn of this loop calls nothing and makes no garbage, so it only looks for a termination
// once in a while. All of its turns together take minutes.
const LAST = 2 ** 31 - 1;
setTimeout(() => {
	parentPort.postMessage("spinning");
	let x = 1;
	for (let turn = 0; turn < LAST; turn++) {
		x = 1 + 1 / (1 + 1 / (1 + 1 / (1 + 1 / (1 + 1 / (1 + x / (turn + 1))))));
		x = 1 + 1 / (1 + 1 / (1 + 1 / (1 + 1 / (1 + 1 / (1 + 1 / (1 + x))))));
	}
	console.log("left the loop", x);
}, 0);
import { parentPort } from "maligator:workers";
