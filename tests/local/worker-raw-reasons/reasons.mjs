export const reasons = {
	error: () => new TypeError("rejected"),
	number: () => 42,
	undefined: () => undefined,
	object: () => ({ marker: 42 }),
};
