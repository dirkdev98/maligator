import { value, set } from "./cyclic-reader-state.mjs";

export let early;
try {
	early = value;
} catch (error) {
	early = error.name;
}
export { set as change };
