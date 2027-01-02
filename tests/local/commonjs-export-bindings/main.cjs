"use strict";

const table = require("./table.cjs");

function inspect() {
	return [
		table.value,
		table.Kind.Ready,
		(0, table.invoke)(3),
		table.method(),
		table.mutable,
	];
}

function log(...values) {
	console.log(JSON.stringify(values));
}

async function main() {
	switch (process.env.BINDING_CASE) {
		case "write":
			log(inspect());
			table.value = 8;
			table.invoke = (value) => value * 2;
			log(inspect());
			break;
		case "mutable":
			table.changeMutable();
			log(inspect());
			break;
		case "assign":
			Object.assign(table, { value: 11 });
			Object.assign(table.Kind, { Ready: 13 });
			log(inspect());
			break;
		case "freeze":
			Object.freeze(table);
			try {
				table.value = 11;
			} catch (error) {
				log(error.name, Object.isFrozen(table), inspect());
			}
			break;
		case "define": {
			let calls = 0;
			Object.defineProperty(table, "value", {
				get: () => ++calls,
				configurable: true,
			});
			log(inspect(), inspect(), calls);
			break;
		}
		case "proxy": {
			let calls = 0;
			log(inspect());
			table.Kind = new Proxy(
				{},
				{
					get() {
						calls++;
						throw new Error("property trap");
					},
				},
			);
			try {
				inspect();
			} catch (error) {
				log(error.message, calls);
			}
			break;
		}
		case "delete":
			delete table.Kind.Ready;
			delete table.value;
			log(inspect());
			break;
		case "reflection":
			log(Object.keys(table));
			log(
				"value" in table,
				Object.hasOwn(table, "__esModule"),
				Object.getOwnPropertyDescriptor(table, "value"),
				Object.getOwnPropertyDescriptor(table, "__esModule"),
			);
			break;
		case "cycle": {
			const cycle = require("./cycle.cjs");
			log(cycle.observed, cycle.late, (0, cycle.finish)());
			break;
		}
		case "getter-cycle": {
			const reader = require("./getter-reader.cjs");
			log(reader.call(4), reader.rate());
			break;
		}
		case "getter-redefine": {
			const kit = require("./getter-bridge.cjs");
			const { call } = require("./getter-reader.cjs");
			let reads = 0;
			log(call(4));
			Object.defineProperty(kit, "invoke", {
				get: () => {
					const read = ++reads;
					return (step) => step + read;
				},
			});
			log(call(4), call(4), reads);
			break;
		}
		case "forwarding-write": {
			const source = require("./forwarding-source.cjs");
			const forwarded = require("./forwarding-reader.cjs");
			const amount = () => forwarded.amount;
			const measure = () => forwarded.measure(2);
			log(amount(), amount(), measure(), measure());
			source.amount = 11;
			source.measure = function (delta) {
				return this.amount * delta;
			};
			log(amount(), amount(), measure(), measure());
			break;
		}
		case "forwarding-redefine": {
			const source = require("./forwarding-source.cjs");
			const forwarded = require("./forwarding-reader.cjs");
			const amount = () => forwarded.amount;
			log(amount(), amount());
			delete source.amount;
			log(amount());
			let reads = 0;
			Object.defineProperty(source, "amount", { get: () => ++reads });
			log(amount(), amount(), reads);
			break;
		}
		case "getter-readonly": {
			const kit = require("./getter-bridge.cjs");
			const { call } = require("./getter-reader.cjs");
			log(call(4), call(4));
			try {
				kit.invoke = 0;
			} catch (error) {
				log(error.name);
			}
			const descriptor = Object.getOwnPropertyDescriptor(kit, "invoke");
			log(descriptor.get() === kit.invoke, descriptor.set, descriptor.configurable);
			break;
		}
		case "getter-live": {
			const kit = require("./getter-bridge.cjs");
			const { rate } = require("./getter-reader.cjs");
			const { snapshot } = require("./getter-snapshot.mjs");
			log(rate(), snapshot());
			kit.advance();
			log(rate(), snapshot());
			break;
		}
		case "getter-replace": {
			const { call } = require("./getter-reader.cjs");
			const kit = require("./getter-bridge.cjs");
			log(call(4));
			kit.replace();
			log(call(4), (0, kit.invoke)(4));
			break;
		}
		case "snapshot": {
			const { snapshot } = await import("./snapshot.mjs");
			table.value = 11;
			log(snapshot(), inspect());
			break;
		}
	}
}

main();
