import { early, change } from "./cyclic-reader-peer.mjs";
import * as state from "./cyclic-reader-state.mjs";

function read() {
	return state.value;
}

console.log(early, read());
change(19);
console.log(read());
