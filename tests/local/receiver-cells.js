// Accesses on one receiver that share the test of whether it is an object.
function ok(name, condition) {
	if (!condition) throw new Error(`receiver-cells failure: ${name}`);
}

function thrown(run) {
	try {
		run();
	} catch (error) {
		return error.constructor.name;
	}
	return "nothing";
}

class Account {
	constructor(balance, rate) {
		this.balance = balance;
		this.rate = rate;
	}
	settle(entry) {
		const before = this.balance + entry.amount;
		this.balance = before;
		this.note(entry);
		this.last = entry.label;
		return this.balance * this.rate + entry.amount + entry.label.length;
	}
	note(entry) {
		return [entry, { copy: entry.amount }];
	}
	rated(entry) {
		return [this.balance, this.rate, entry.amount, entry.label].join();
	}
	total(first, second, third, fourth, fifth, sixth, seventh, eighth, ninth) {
		const before =
			first.amount +
			second.amount +
			third.amount +
			fourth.amount +
			fifth.amount +
			sixth.amount +
			seventh.amount +
			eighth.amount +
			ninth.amount;
		this.note(first);
		this.balance += before;
		this.note(second);
		return (
			this.balance +
			this.rate +
			first.label +
			second.label +
			third.label +
			fourth.label +
			fifth.label +
			sixth.label +
			seventh.label +
			eighth.label +
			ninth.label
		);
	}
}

const rent = { amount: 5, label: "rent" };
const account = new Account(10, 2);
ok("an object", account.settle(rent) === 39 && account.last === "rent");

const { settle, rated } = Account.prototype;
ok("undefined", thrown(() => rated.call(undefined, rent)) === "TypeError");
ok("null", thrown(() => rated.call(null, rent)) === "TypeError");
for (const value of [5, "text", true, 10n, Symbol.iterator])
	ok(`reads of a ${typeof value}`, rated.call(value, rent) === ",,5,rent");
for (const value of [5, "text", true])
	ok(
		`a store to a ${typeof value}`,
		thrown(() => settle.call(value, rent)) === "TypeError",
	);

Number.prototype.rate = 3;
ok("a property its prototype has", rated.call(5, rent) === ",3,5,rent");
delete Number.prototype.rate;
ok("the prototype without it again", rated.call(5, rent) === ",,5,rent");

ok("an argument that is no object", account.rated(7) === "15,2,,");
ok("an argument that is null", thrown(() => account.rated(null)) === "TypeError");

const frozen = Object.freeze({ balance: 1, rate: 1, note() {} });
ok("a frozen receiver", thrown(() => settle.call(frozen, rent)) === "TypeError");
ok("a frozen receiver is read", rated.call(frozen, rent) === "1,1,5,rent");

const seen = [];
const watched = new Proxy(new Account(1, 2), {
	get(target, key, receiver) {
		seen.push(`get ${String(key)}`);
		return Reflect.get(target, key, receiver);
	},
	set(target, key, value, receiver) {
		seen.push(`set ${String(key)}`);
		return Reflect.set(target, key, value, receiver);
	},
});
ok("a proxy", settle.call(watched, rent) === 21);
ok(
	"the order a proxy sees",
	seen.join() === "get balance,set balance,get note,set last,get balance,get rate",
);

let reads = 0;
const counted = {
	get balance() {
		return ++reads;
	},
	rate: 4,
};
ok("a getter", rated.call(counted, rent) === "1,4,5,rent" && reads === 1);

const entries = Array.from({ length: 9 }, (_, at) => ({ amount: at, label: `e${at}` }));
ok("many receivers", new Account(1, 2).total(...entries) === "39e0e1e2e3e4e5e6e7e8");
entries[7] = 7;
ok(
	"one of them no object",
	new Account(1, 2).total(...entries) === "NaNe0e1e2e3e4e5e6undefinede8",
);

let sum = 0;
for (let turn = 0; turn < 3000; turn++) {
	const fresh = new Account(turn, 1);
	sum += fresh.settle({ amount: 1, label: `turn ${turn}` }) + fresh.last.length;
}
ok("fresh receivers", sum === 4556280);

function advance(state, make) {
	const before = state.at + state.step;
	const made = make(state);
	state.at = before;
	const text = state.text;
	state.last = made;
	return [state.at, state.step, text, state.last === made].join();
}

const churn = () => Array.from({ length: 20 }, (_, at) => ({ at })).length;
const scanner = { at: 1, step: 2, text: "scan" };
ok("a parameter", advance(scanner, churn) === "3,2,scan,true");
ok("a parameter again", advance(scanner, churn) === "5,2,scan,true");
ok("a parameter without the fields", advance({}, churn) === "NaN,,,true");
for (const value of [undefined, null, 5, "text", Object.freeze({ at: 1, step: 1 })])
	ok(`a parameter that is ${value}`, thrown(() => advance(value, churn)) === "TypeError");
ok(
	"a parameter whose fields change between two reads",
	advance({ at: 1, step: 1, text: "old" }, (state) => {
		delete state.text;
		Object.defineProperty(state, "step", { get: () => 9 });
	}) === "2,9,,true",
);
for (let turn = 0; turn < 2000; turn++) {
	const text = `turn ${turn}`;
	ok(
		"fresh parameters",
		advance({ at: turn, step: 1, text }, churn) === `${turn + 1},1,${text},true`,
	);
}

console.log("receiver-cells PASS");
