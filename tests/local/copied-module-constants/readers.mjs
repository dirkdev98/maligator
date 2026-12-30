import {
	Changed,
	DEBUG,
	Frozen,
	Kind,
	LARGE,
	LIMIT,
	live,
	MISSING,
	NAME,
	NEGATIVE_ZERO,
	NOT_A_NUMBER,
	NOTHING,
	plain,
} from "./values.mjs";

const OWN = 7;
const DERIVED = OWN * LIMIT + 1;
const Own = { Add: 11, Sub: 12 };
let state = 5;
export function setState(value) {
	state = value;
}

export const primitives = {
	below: (x) => x < LIMIT,
	belowOwn: (x) => x < OWN,
	derived: (x) => x + DERIVED,
	named: (x) => x === NAME,
	absent: (x) => (x === NOTHING ? "null" : x === MISSING ? "undefined" : "neither"),
	negativeZero: (x) => x * NEGATIVE_ZERO,
	notANumber: (x) => x + NOT_A_NUMBER,
	large: (x) => (x | 0) + LARGE,
	choice(x) {
		if (x === NAME) return LIMIT;
		return x === OWN ? DERIVED : OWN;
	},
	debug(x) {
		if (DEBUG) throw new Error(`debug ${x}`);
		return x;
	},
};

export const objects = {
	imported: (x) => x === Kind.Add || x === Kind.Sub,
	importedText: () => Kind.Name,
	own: (x) => x === Own.Add || x === Own.Sub,
	frozen: (x) => (x === Frozen.One ? Frozen.Text : Frozen.Missing),
	flags: (x) => x & (Kind.Add | Kind.Sub | Own.Add),
	changed: (x) => x === Changed.Add || x === Changed.Sub,
};

export const variables = {
	imported: (x) => x === live,
	own: (x) => x === state,
};

export const isPlain = (x) => x === plain;
export const isReader = (x) => x === isPlain;

export class Box {
	constructor(x) {
		this.x = x;
		this.kind = Kind.Add;
		this.limit = LIMIT;
	}
}

let late;
export const readLate = () => late.value + Late.Value;
export const makeLate = () => {
	late = { value: 1 };
};
export const beforeLate = () => typeof late;
const Late = { Value: 2 };
