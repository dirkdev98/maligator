import "./cyclic-reader-peer.mjs";

export let value = 5;
export function set(next) {
	value = next;
}
