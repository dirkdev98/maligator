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
		case "snapshot": {
			const { snapshot } = await import("./snapshot.mjs");
			table.value = 11;
			log(snapshot(), inspect());
			break;
		}
	}
}

main();
