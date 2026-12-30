import {
	beforeLate,
	Box,
	isPlain,
	isReader,
	makeLate,
	objects,
	primitives,
	readLate,
	setState,
	variables,
} from "./readers.mjs";
import { Changed, plain, setLive } from "./values.mjs";

// The names of the other modules, with other values.
const LIMIT = 99;
const OWN = -5;
const Own = { Add: 1000, Sub: 2000 };
const Kind = { Add: -1, Sub: -2, Name: "main" };

const inputs = [
	0,
	-0,
	1,
	2,
	7,
	9,
	10,
	11,
	12,
	1.5,
	NaN,
	Infinity,
	2 ** 31,
	-(2 ** 31),
	"1",
	"limit",
	"",
	null,
	undefined,
	true,
	{ valueOf: () => 3 },
	[5],
];
const show = (value) => (Object.is(value, -0) ? "-0" : String(value));

function readPrimitives(x) {
	const found = [];
	for (let i = 0; i < 2; i++)
		found.push(
			primitives.below(x),
			primitives.belowOwn(x),
			primitives.derived(x),
			primitives.named(x),
			primitives.absent(x),
			primitives.negativeZero(x),
			primitives.notANumber(x),
			primitives.large(x),
			primitives.choice(x),
			primitives.debug(x) === x,
			LIMIT + OWN,
		);
	return found.map(show).join(" ");
}

function readObjects(x) {
	const found = [];
	for (let i = 0; i < 2; i++) {
		const box = new Box(x);
		found.push(
			objects.imported(x),
			objects.importedText(),
			objects.own(x),
			objects.frozen(x),
			objects.flags(x),
			objects.changed(x),
			box.kind,
			box.limit,
			Own.Add + Own.Sub + Kind.Add + Kind.Sub,
			Kind.Name,
		);
	}
	return found.map(show).join(" ");
}

const readVariables = (x) => {
	const found = [];
	for (let i = 0; i < 2; i++) found.push(variables.imported(x), variables.own(x));
	return found.join(" ");
};

const thrown = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error.name}: ${error.message}`;
	}
};

const scenarios = {
	primitives() {
		for (const x of inputs) console.log(readPrimitives(x));
		console.log(thrown(() => readPrimitives(1n)));
		console.log(thrown(() => readPrimitives(Symbol("s"))));
	},
	objects() {
		for (const x of inputs) console.log(readObjects(x));
		console.log(thrown(() => readObjects(Symbol("s"))));
	},
	"a changed object"() {
		console.log([1, 2, 4, 5].map((x) => objects.changed(x)).join(" "));
		Changed.Add = 4;
		Changed[process.env.UNSET ?? "Sub"] = 5;
		console.log([1, 2, 4, 5].map((x) => objects.changed(x)).join(" "));
	},
	variables() {
		console.log(readVariables(1), readVariables(5), readVariables("x"));
		setLive("x");
		setState("x");
		console.log(readVariables(1), readVariables(5), readVariables("x"));
	},
	functions() {
		const found = [];
		for (const x of [plain, isPlain, isReader, undefined])
			found.push(isPlain(x), isReader(x));
		console.log(found.join(" "));
	},
	"an object that is made later"() {
		console.log(beforeLate(), thrown(readLate));
		makeLate();
		console.log(beforeLate(), thrown(readLate));
	},
};
scenarios[process.env.COPIED_CONSTANT_CASE]();
