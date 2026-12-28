const results = [];
function run(name, body) {
	let text;
	try {
		text = String(body());
	} catch (error) {
		text = `threw ${error.name}`;
	}
	results.push(`${name}: ${text}`);
}

run("private methods and getters pass results through a second call", () => {
	class Gauge {
		#make(value) {
			return value === null ? 4 : `${value}`;
		}
		#pass(value) {
			return this.#make(value);
		}
		get #label() {
			return "gauge";
		}
		get #name() {
			return this.#label;
		}
		read(value) {
			return [this.#pass(value) + 1, this.#name + 1].join("/");
		}
	}
	const gauge = new Gauge();
	return [gauge.read(null), gauge.read("four")].join(",");
});

run("a read changes the fields of a passed call result", () => {
	class Ticket {
		end = 4;
		get seen() {
			this.end = "changed";
			return false;
		}
	}
	function make() {
		return new Ticket();
	}
	function pass(again) {
		let ticket = make();
		while (again()) {
			if (ticket.seen) break;
			ticket = make();
		}
		ticket.seen;
		return ticket;
	}
	function optional(take) {
		if (!take) return;
		const ticket = make();
		ticket.seen;
		return ticket;
	}
	let steps = 0;
	return [pass(() => steps++ < 2).end + 1, optional(false) + 1, steps].join(",");
});

run(
	"reads of constructed objects, iterators and promises keep the returned objects",
	() => {
		function Ticket() {
			this.end = 4;
			return 7;
		}
		function* tickets() {
			yield 4;
			return 7;
		}
		async function send() {
			return 7;
		}
		function make() {
			return new Ticket();
		}
		function pass() {
			const ticket = make();
			ticket.seen;
			return ticket;
		}
		function next() {
			const iterator = tickets();
			iterator.seen;
			return iterator;
		}
		function sent() {
			const promise = send();
			promise.seen;
			return promise;
		}
		const iterator = next();
		return [
			pass().end + 1,
			iterator.next().value,
			iterator.next().value,
			sent() + 1,
		].join(",");
	},
);

run("a private setter leaves the assigned value as the result", () => {
	class Dial {
		#raw = 1;
		get #level() {
			return `level ${this.#raw}`;
		}
		set #level(value) {
			this.#raw = value * 2;
		}
		set(value) {
			return (this.#level = value);
		}
		bump() {
			return this.#raw++;
		}
		read() {
			return this.#level;
		}
	}
	const dial = new Dial();
	return [dial.set(4) + 1, dial.bump() + 1, dial.read() + 1].join(",");
});

run("static, generator and async private methods pass their own objects on", () => {
	class Feed {
		static #count(items) {
			return items.length;
		}
		static count(items) {
			return Feed.#count(items);
		}
		*#each(items) {
			yield* items;
			return "done";
		}
		each(items) {
			return this.#each(items);
		}
		async #load() {
			return 7;
		}
		load() {
			return this.#load();
		}
	}
	const feed = new Feed();
	const each = feed.each([1, 2]);
	return [
		Feed.count([1, 2, 3]) + 1,
		each.next().value + 1,
		typeof feed.load().then,
		feed.load() + 1,
	].join(",");
});

run("a private result read before it is returned keeps every kind it can be", () => {
	const log = [];
	class Parser {
		#token(text) {
			return text === "" ? undefined : text.length > 1 ? text : text.charCodeAt(0);
		}
		#checked(text) {
			const token = this.#token(text);
			if (token === undefined) return "none";
			log.push(typeof token);
			return token;
		}
		parse(text) {
			return this.#checked(text) + 1;
		}
	}
	const parser = new Parser();
	return [parser.parse(""), parser.parse("a"), parser.parse("ab"), log.join("/")].join(
		",",
	);
});

run("a result that is logged before it is returned stays what the callee gave", () => {
	const seen = [];
	function measure(input) {
		return input.length > 2 ? input.length : input;
	}
	function logged(input) {
		const size = measure(input);
		seen.push(size);
		return size;
	}
	return [logged("abcd") + 1, logged("ab") + 1, seen.join("/")].join(",");
});

run("a helper changes the shape and prototype of a result before it is returned", () => {
	function make() {
		return { end: 4, start: 1 };
	}
	function reshape(ticket) {
		delete ticket.start;
		ticket.end = "late";
		Object.setPrototypeOf(ticket, {
			start: "inherited",
			valueOf() {
				return 40;
			},
		});
	}
	function pass() {
		const ticket = make();
		reshape(ticket);
		return ticket;
	}
	const ticket = pass();
	return [
		ticket.end + 1,
		ticket.start + 1,
		ticket + 1,
		Object.keys(ticket).join("/"),
	].join(",");
});

run("a closure writes to a result after its maker returned it", () => {
	function make() {
		return { end: 4 };
	}
	function pass(writers) {
		const ticket = make();
		writers.push((value) => {
			ticket.end = value;
		});
		return ticket;
	}
	const writers = [];
	const ticket = pass(writers);
	const before = ticket.end + 1;
	writers[0]("moved");
	return [before, ticket.end + 1].join(",");
});

run("a result returned through finally is the one the call gave", () => {
	let passes = 0;
	function make(flag) {
		return flag ? { end: 4 } : 4;
	}
	function pass(flag) {
		try {
			const ticket = make(flag);
			if (flag) ticket.end = "set";
			return ticket;
		} finally {
			passes++;
		}
	}
	return [pass(true).end + 1, pass(false) + 1, passes].join(",");
});

run("a constructor that returns a read result gives that object or its instance", () => {
	const log = [];
	function make(flag) {
		return flag ? { end: 4, kind: "made" } : 7;
	}
	function Ticket(flag) {
		this.kind = "instance";
		const made = make(flag);
		log.push(typeof made);
		return made;
	}
	return [
		new Ticket(true).kind,
		new Ticket(false).kind,
		Ticket.call({}, false) + 1,
		log.join("/"),
	].join(",");
});

run("a result that meets a literal at a branch keeps both", () => {
	const seen = [];
	function make() {
		return { end: 4 };
	}
	function pass(flag) {
		let ticket = make();
		if (flag) ticket = 5;
		seen.push(typeof ticket);
		return ticket;
	}
	return [pass(true) + 1, pass(false).end + 1, seen.join("/")].join(",");
});

run("a recursion changes a field of its base result on the way out", () => {
	function build(depth) {
		if (depth === 0) return { end: 4 };
		const ticket = build(depth - 1);
		ticket.end = `${ticket.end}+`;
		return ticket;
	}
	return [build(0).end + 1, build(2).end + 1].join(",");
});

run("two functions pass a result back and forth and one changes it", () => {
	function even(count) {
		if (count === 0) return { end: 0 };
		return odd(count - 1);
	}
	function odd(count) {
		const ticket = even(count - 1);
		ticket.end += "o";
		return ticket;
	}
	return [even(0).end + 1, even(2).end + 1, even(4).end + 1].join(",");
});

run("a callee that is replaced between calls gives the new result", () => {
	let make = () => ({ end: 4 });
	function pass() {
		const ticket = make();
		ticket.seen;
		return ticket;
	}
	const first = pass().end + 1;
	make = () => "text";
	return [first, pass() + 1].join(",");
});

console.log(results.join("\n"));
