import * as path from "node:path";
import * as ns from "./barrel.mjs";
import { barrel, other, stock } from "./barrel.mjs";
import * as data from "./data.json" with { type: "json" };
import { seen } from "./early.mjs";
import { loadPartly } from "./loads.mjs";
import * as partly from "./partly.mjs";
import { add } from "./stock.mjs";
import * as trade from "./trade.cjs";

export let late = "late";
export function hoisted() {
	return "hoisted";
}

const outcome = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error.name}: ${error.message} at ${/:(\d+:\d+)\)?$/m.exec(error.stack)?.[1]}`;
	}
};

const scenarios = {
	members() {
		console.log(ns.amount, ns["long label"], ns.default, ns.own, ns.table.inner.pine);
		console.log(ns.missing, typeof ns.missing, ns.overlap, ns?.amount, ns?.missing?.gone);
	},
	variables() {
		function* each() {
			yield ns.amount;
			yield ns.amount;
		}
		class Item {
			static made = ns.amount;
			held = ns.amount;
			shadowed(ns) {
				return ns.amount;
			}
		}
		const steps = each();
		const inner = (value = ns.amount) => (() => value + ns.amount)();
		const before = [steps.next().value, inner(), Item.made, new Item().held];
		add(10);
		console.log(before, steps.next().value, inner(), Item.made, new Item().held);
		console.log(new Item().shadowed({ amount: "own" }));
	},
	calls() {
		const order = [];
		const note = (value) => (order.push(value), value);
		console.log(
			ns.add(),
			ns["add"](2),
			ns.add?.(3),
			ns?.add(4),
			ns.missing?.(note("no")),
		);
		console.log(
			ns.self() === ns,
			ns["self"]() === ns,
			ns.nested()() === ns,
			(0, ns.self)(),
		);
		console.log(ns.arrow("a"), ns.tag`x${1}y${2}`, new ns.Crate(3).size, ns.self.call(4));
		console.log(
			outcome(() => ns.missing(note("argument"))),
			order,
		);
		console.log(ns.current(1));
		stock.install(function (value) {
			return [this === ns, this === stock, value];
		});
		console.log(ns.current(1), stock.current(2));
	},
	errors() {
		for (const run of [
			() => ns.missing.gone,
			() => ns.missing(),
			() => new ns.missing(),
			() => {
				ns.amount = 1;
			},
			() => {
				ns.missing = 1;
			},
			() => delete ns.amount,
			() => delete ns.missing,
		])
			console.log(outcome(run));
		console.log(seen);
	},
	object() {
		const key = (long) => (long ? "long label" : "amount");
		console.log(ns[key(true)], ns[key(false)], "amount" in ns, "overlap" in ns);
		console.log(Object.keys(ns), { ...other }, Object.prototype.toString.call(ns));
		console.log(((held) => held.own)(other), Reflect.get(ns, "own"));
	},
	reexported() {
		console.log(stock.amount, stock.table.inner.pine, stock.missing, other.own);
		console.log(stock.self() === stock, ns.stock === stock, ns.stock.self() === stock);
		console.log(ns.barrel.barrel.stock.table.oak, barrel.stock.missing, barrel === ns);
		console.log(
			outcome(() => ns.stock.missing.gone),
			outcome(() => barrel.missing()),
		);
		stock.add(100);
		console.log(ns.barrel.stock.amount, barrel.amount);
	},
	others() {
		console.log(path.sep, path.join("a", "b"), path.missing, path.posix.basename("/a/b"));
		console.log(data.default.amount, data.amount);
		console.log(trade.label, trade.default.label, trade.missing);
		console.log(trade.self() === trade, trade.default.self() === trade.default);
	},
	passed() {
		const amounts = () =>
			[stock, ns, { amount: "own" }, data, other, stock].map((from) => from.amount);
		console.log(amounts(), amounts());
		add(10);
		console.log(amounts());
	},
	async elsewhere() {
		console.log(partly.named);
		const whole = await loadPartly();
		console.log(Object.keys(whole), whole.unnamed(), whole.named === partly.named);
	},
};
await scenarios[process.env.NAMESPACE_CASE]();
