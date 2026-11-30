const trace = [];
const property = Symbol("balance");

function key(name = property) {
	trace.push("key expression");
	return {
		[Symbol.toPrimitive](hint) {
			trace.push(hint);
			return name;
		},
	};
}

const parent = {
	get [property]() {
		trace.push("get");
		return this.balance;
	},
	set [property](value) {
		trace.push("set");
		this.balance = value;
	},
	method(value) {
		trace.push("call");
		return this.balance + value;
	},
};

function amount() {
	trace.push("rhs");
	return 3;
}

const account = {
	balance: 2,
	read() {
		return super[key()];
	},
	assign() {
		return (super[key()] = amount());
	},
	invoke() {
		return super[key("method")](amount());
	},
	credit() {
		return (super[key()] += amount());
	},
	andAssign() {
		return (super[key()] &&= amount());
	},
	orAssign() {
		return (super[key()] ||= amount());
	},
	nullishAssign() {
		return (super[key()] ??= amount());
	},
	preIncrement() {
		return ++super[key()];
	},
	postIncrement() {
		return super[key()]++;
	},
	preDecrement() {
		return --super[key()];
	},
	postDecrement() {
		return super[key()]--;
	},
};

const cases = [
	["read", 2],
	["assign", 2],
	["invoke", 2],
	["credit", 2],
	["andAssign", 2],
	["orAssign", 0],
	["nullishAssign", null],
	["preIncrement", 2],
	["postIncrement", 2],
	["preDecrement", 2],
	["postDecrement", 2],
];
const observations = [];
for (const base of [parent, null]) {
	Object.setPrototypeOf(account, base);
	for (const [form, initialBalance] of cases) {
		trace.length = 0;
		account.balance = initialBalance;
		let result;
		try {
			result = account[form]();
		} catch (error) {
			result = error.name;
		}
		observations.push({
			nullBase: base === null,
			form,
			result,
			balance: account.balance,
			trace: trace.slice(),
		});
	}
}
console.log(JSON.stringify(observations));
