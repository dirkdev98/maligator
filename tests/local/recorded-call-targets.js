// Calls only a recording can resolve: `settings` and the helpers arrive as
// parameters. `settings.get` and `settings.set` carry Map method names, which the
// compiler would otherwise guess as Map.prototype.get and .set. The helpers read
// `arguments`, a rest parameter, `new.target` and sloppy `this`, or take six
// parameters, so none has a register body entry. `check` then calls the same sites
// with a real Map, a reassigned method, another closure of each method and functions
// the recording never saw.
const rounds = Number(process.argv[3] ?? 300);

function makeSettings(size) {
	return {
		values: { size },
		get(name) {
			return this.values[name];
		},
		set(name, value) {
			if (arguments.length === 1) return this.values[name];
			this.values[name] = value;
			return this;
		},
	};
}

function counted() {
	return `${arguments.length}:${Array.prototype.join.call(arguments, "-")}`;
}

function labelled(label, ...parts) {
	return `${label}=${parts.join(",")}`;
}

function wide(a, b, c, d, e, f) {
	return a + b + c + d + e + (f === undefined ? 0 : f);
}

function invoked() {
	return new.target === undefined ? "call" : "new";
}

function receiver(step) {
	return `${typeof this}${step}`;
}

const helpers = { counted, labelled, wide, invoked, receiver };

function run(settings, use, steps) {
	let total = 0;
	let text = "";
	for (let index = 0; index < steps; index++) {
		settings.set("size", settings.get("size") + 1);
		total += use.wide(index, 1, 2, 3, 4, index % 2 === 0 ? undefined : 5);
		if (index % 50 === 0) {
			text += use.counted(index, "x") + use.labelled("l", index, index + 1);
			text += use.invoked() + use.receiver(index);
		}
	}
	return `${settings.get("size")} ${total} ${text.length} ${text.slice(0, 80)}`;
}

console.log(run(makeSettings(0), helpers, rounds));
if (process.argv[2] === "check") {
	console.log(run(makeSettings(10), helpers, 20));
	const map = new Map([["size", 4]]);
	console.log(run(map, helpers, 20), map.get("size"));
	const reassigned = makeSettings(3);
	reassigned.get = function (name) {
		return this.values[name] * 2;
	};
	console.log(run(reassigned, helpers, 5));
	console.log(
		run(
			makeSettings(1),
			{
				counted: (...values) => values.length,
				labelled: String,
				wide: (a, b) => a - b,
				invoked: () => "arrow",
				receiver: (step) => step * 3,
			},
			20,
		),
	);
}
