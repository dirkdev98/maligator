function record(key) {
	return { key, child: { key: key * 2 } };
}

function throughReceiver(receiver, make) {
	const zero = make(0);
	const one = make(1);
	const two = make(2);
	const three = make(3);
	const four = make(4);
	const five = make(5);
	const six = make(6);
	const seven = make(7);
	const eight = make(8);
	const nine = make(9);
	const ten = make(10);
	const eleven = make(11);
	const twelve = make(12);
	const thirteen = make(13);
	const fourteen = make(14);
	const fifteen = make(15);
	const before = make(100).child.key;
	let outcome;
	try {
		outcome = receiver.value;
	} catch (error) {
		outcome = error.message;
	}
	const kept = [
		zero,
		one,
		two,
		three,
		four,
		five,
		six,
		seven,
		eight,
		nine,
		ten,
		eleven,
		twelve,
		thirteen,
		fourteen,
		fifteen,
	];
	console.log(outcome, before, kept.map((value) => value.child.key).join(","));
}

function collect() {
	(globalThis.__mal_collect_garbage ?? globalThis.gc)();
}

function receiver(throws) {
	return new Proxy(
		{},
		{
			get() {
				collect();
				if (throws) throw new Error("caught");
				return "returned";
			},
		},
	);
}

throughReceiver(receiver(false), record);
throughReceiver(receiver(true), record);

// An inner function assigns the parameter, so a context is allocated before it is read.
const memo = (make, made) =>
	function read(again) {
		return again ? (made = make(made)) : made;
	};
const reads = [];
for (let at = 0; at < 40; at++)
	reads.push(memo((made) => made + at, ["first", at].join("-")));
for (let at = 0; at < 40; at++)
	reads.push(memo((made) => at + made, ["second", at].join("-")));
console.log(reads.map((read) => read(true) + read(false)).join(" "));

// Each half of a rotation converts an object by itself, which allocates.
const rotate = (value) => (value >>> 25) | (value << 7);
const converted = [];
let conversions = 0;
const counting = {
	valueOf() {
		converted.push({ text: `conversion ${conversions}` });
		return 0x12345678 + conversions++;
	},
};
const rotations = [];
for (let at = 0; at < 20; at++) rotations.push(rotate(at % 2 === 0 ? counting : at));
console.log(rotations.join(" "), converted.at(-1).text);
