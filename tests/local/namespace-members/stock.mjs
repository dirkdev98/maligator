export let amount = 5;
export const overlap = 2;
export const table = { oak: 1, inner: { pine: 2 } };
const label = "printed";
export { label as "long label" };
export default "default";
export function add(more = 1) {
	amount += more;
	return amount;
}
export function self() {
	return this;
}
export const nested = function () {
	return () => this;
};
export const arrow = (value) => [typeof this, value];
export let current = (value) => value + 1;
export function install(replacement) {
	current = replacement;
}
export const tag = (parts, ...values) => parts.raw.join("|") + values.join();
export class Crate {
	constructor(size) {
		this.size = size;
	}
}
