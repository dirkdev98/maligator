import {
	below,
	cached,
	counter,
	depthOf,
	Named,
	register,
	sizeOf,
	Span,
	unsigned,
	Words,
} from "./checks.mjs";

const log = [];
const show = (value) =>
	Object.is(value, -0)
		? "-0"
		: typeof value === "object"
			? JSON.stringify(value)
			: String(value);

/** What a call gives, or the error and the functions that it went through. */
function outcome(run) {
	try {
		return show(run());
	} catch (error) {
		const through = [
			...error.stack.matchAll(/at (?:new )?([\w.]+) \(.*?(\w+)\.mjs:(\d+):(\d+)\)/g),
		]
			.map(([, name, file, line, column]) => `${name} ${file}:${line}:${column}`)
			.filter((frame) =>
				/^(fail|register|unsigned|below|Span|encode|protectedSum) /.test(frame),
			);
		return [error.name, error.message, ...through].join(" | ");
	}
}

/** An object whose conversions are counted, as each of them can be observed. */
const counted = (value) => ({
	toJSON: () => `counted ${value}`,
	valueOf() {
		log.push(`converted ${value}`);
		return value;
	},
});

const values = () => [
	0,
	-0,
	1,
	7,
	31,
	32,
	-1,
	1.5,
	NaN,
	Infinity,
	2 ** 31,
	2 ** 32,
	2 ** 32 - 1,
	"7",
	"",
	null,
	undefined,
	true,
	5n,
	Symbol("s"),
	counted(3),
	counted(40),
	[4],
];

function encode(first, second) {
	return register(first) | (register(second) << 5) | (unsigned(first, 5) << 10);
}

function protectedSum(value, other) {
	let sum = 0;
	try {
		sum += register(value);
		sum += below(value, other);
	} catch (error) {
		log.push(`${error.name} after ${show(sum)}`);
		sum = -1;
	} finally {
		sum += 0.5;
	}
	return sum;
}

async function waits(value) {
	const before = register(value);
	await null;
	return before + register(value + 1);
}

const scenarios = {
	numbers() {
		for (const value of values()) {
			log.push(
				outcome(() => encode(value, 2)),
				outcome(() => encode(2, value)),
			);
			log.push(
				outcome(() => below(value, 9)),
				outcome(() => below(3, value)),
			);
		}
	},
	handlers() {
		for (const value of values()) log.push(outcome(() => protectedSum(value, 9)));
	},
	getters() {
		let reads = 0;
		const record = {
			get size() {
				log.push(`read ${++reads}`);
				return reads % 2 === 0 ? 0 : reads;
			},
		};
		const watched = new Proxy(
			{ size: 0 },
			{
				get(target, name) {
					log.push(`get ${String(name)}`);
					return target[name];
				},
			},
		);
		for (let i = 0; i < 4; i++)
			log.push(sizeOf(record), sizeOf(watched), sizeOf({ size: i, i }));
	},
	state() {
		const keys = ["a", "b", {}, NaN];
		for (let i = 0; i < 24; i++) {
			const entry = cached(keys[(i >> 1) % 4]);
			entry.uses++;
			log.push(entry.uses);
		}
		const words = new Words();
		for (let i = 0; i < 20; i++) words.add(i * 3).add(2 ** 32 + i);
		log.push(words.list().join(" "));
		log.push(outcome(() => Words.prototype.add.call({}, 1)).split(" | ")[0]);
	},
	constructors() {
		class Wide extends Span {
			constructor(start) {
				super(start, start + 10);
				this.wide = new.target === Wide;
			}
		}
		for (const [start, end] of [
			[1, 2],
			[2, 1],
			["a", "b"],
			[NaN, 0],
			[undefined, 1],
		])
			log.push(outcome(() => new Span(start, end)));
		log.push(
			outcome(() => new Wide(3)),
			outcome(() => new Wide(3) instanceof Span),
		);
		log.push(outcome(() => new Span(counted(1), counted(2))));
		log.push(outcome(() => new Span(counted(2), counted(1))));
	},
	methods() {
		const named = [new Named("x"), new Named("y")];
		const read = (prefix) => named.map((each) => each.label(prefix)).join();
		log.push(read(), read("the"));
		Named.prototype.join = () => "replaced";
		log.push(read(), read("the"));
		named[1].label = (prefix) => `own ${prefix}`;
		log.push(read(), read("the"));
		Named.prototype.label = function () {
			return this.name.length;
		};
		log.push(read(), read("the"));
	},
	closures() {
		const [low, high] = [counter(9), counter(40)];
		const steps = [0, 4, 0, "3", 5, undefined, 0, 1];
		const read = (each) => steps.map((step) => [each.twice(step), each.run(step)].join());
		log.push(...read(low), ...read(high));
		high.replace((next) => (step) => (step === 0 ? "none" : `other ${next(0)}`));
		low.replace(() => String);
		log.push(...read(low), ...read(high));
		low.replace(() => undefined);
		log.push(outcome(() => low.run(0)).split(" | ")[0]);
	},
	recursion() {
		let node = null;
		for (let i = 0; i < 9; i++)
			node = { left: node, right: i % 2 ? null : { left: null, right: null } };
		log.push(
			depthOf(node),
			depthOf(null),
			outcome(() => depthOf({ left: null })),
		);
	},
	async suspended() {
		log.push(await waits(3), await waits(30));
		log.push(await waits(31).catch((error) => error.message));
	},
};

await scenarios[process.env.QUICK_PATH_CASE]();
console.log(log.map(show).join("\n"));
