export const LIMIT = 10;
export const NAME = "limit";
export const NOTHING = null;
export const MISSING = undefined;
export const NEGATIVE_ZERO = -0;
export const NOT_A_NUMBER = 0 / 0;
export const LARGE = 2 ** 40;
export const DEBUG = false;
export let live = 1;
export function setLive(value) {
	live = value;
}
export const Kind = { Add: 1, Sub: 2, Name: "kind" };
export const Changed = { Add: 1, Sub: 2 };
export const Frozen = Object.freeze({ One: 1, Text: "text" });
export function plain() {}
