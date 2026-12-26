function check(actual, expected) {
	if (!Object.is(actual, expected))
		throw new Error(`field entry: ${actual} != ${expected}`);
}
class Standard {
	quote(order) {
		return order.net + 7;
	}
}
class Volume {
	quote(order) {
		return order.net - Math.floor(order.net / 12);
	}
}
class Priority {
	quote(order) {
		return order.net + Math.max(15, order.quantity * 3);
	}
}
const rules = [new Standard(), new Volume(), new Priority()];
let initializers = 0;
let total = 0;
for (let index = 0; index < 60; index++) {
	const order = {
		net: index * 7,
		quantity: (initializers++, (index % 9) + 1),
		category: "retail",
		active: true,
	};
	total += rules[index % 3].quote(order);
	const garbage = [{ value: index }];
	if (garbage[0].value !== index) throw new Error("surrounding allocation");
}
check(total, 12588);
check(initializers, 60);
let retained;
Standard.prototype.quote = function replacement(order) {
	retained = order;
	return order.net + order.quantity;
};
let replacementTotal = 0;
let metadataInitializers = 0;
function metadata(index) {
	metadataInitializers++;
	return { value: index, label: "order-" + index };
}
for (let index = 0; index < 6; index++) {
	const order = {
		net: index * 7,
		quantity: (initializers++, index + 1),
		metadata: metadata(index),
		category: "category-" + index,
	};
	replacementTotal += rules[index % 3].quote(order);
}
check(replacementTotal, 141);
check(retained.net, 21);
check(retained.quantity, 4);
check(retained.metadata.value, 3);
check(retained.metadata.label, "order-3");
check(retained.category, "category-3");
check(metadataInitializers, 6);
check(initializers, 66);
let getterReads = 0;
const getter = {
	get net() {
		getterReads++;
		return 120;
	},
	quantity: 2,
};
check(rules[1].quote(getter), 110);
check(getterReads, 2);
const alias = { net: 24, quantity: 2 };
check(rules[1].quote(alias), 22);
alias.net = 48;
check(rules[1].quote(alias), 44);
class Identity {
	read(order) {
		return [order, order.net];
	}
}
class Retainer {
	read(order) {
		retained = order;
		return order.net;
	}
}
class Mutator {
	read(order) {
		order.net++;
		return order.net;
	}
}
const negative = [new Identity(), new Retainer(), new Mutator()];
const identityInput = { net: 4 };
const returned = negative[0].read(identityInput);
check(returned[0], identityInput);
check(returned[1], 4);
check(negative[1].read({ net: 8 }), 8);
check(retained.net, 8);
check(negative[2].read({ net: 10 }), 11);
const zeroRules = [new Volume(), new Priority()];
for (let index = 0; index < 8; index++) {
	const net = index % 2 ? -0 : Infinity;
	const actual = zeroRules[index % 2].quote({ net, quantity: 0 });
	check(actual, index % 2 ? 15 : NaN);
}
class PrimitiveFields {
	calculate(order) {
		return order.net + (order.quantity > 0);
	}
}
class NullableFields {
	calculate(order) {
		return order.net + (order.quantity > 0 ? null : undefined);
	}
}
class MathFields {
	calculate(order) {
		return Math.abs(order.net) + Math.ceil(order.quantity);
	}
}
const broaderRules = [new PrimitiveFields(), new NullableFields(), new MathFields()];
for (let index = 0; index < 9; index++) {
	const quantity = index % 2 ? -0.5 : 0.5;
	const result = broaderRules[index % 3].calculate({
		net: -index,
		quantity,
		metadata: { index },
	});
	check(
		result,
		index % 3 === 0
			? -index + (quantity > 0)
			: index % 3 === 1
				? quantity > 0
					? -index
					: NaN
				: index + Math.ceil(quantity),
	);
}
PrimitiveFields.prototype.calculate = function replacement(order) {
	retained = order;
	return order.net;
};
for (let index = 0; index < 3; index++) {
	broaderRules[index].calculate({ net: index, quantity: 1, metadata: { index } });
}
check(retained.metadata.index, 0);
const collect = globalThis.__mal_collect_garbage;
const failure = { message: "mixed field coercion" };
class MixedFields {
	format(order) {
		const base = +order.payload;
		return order.active ? order.label + (order.net + base) : order.label;
	}
}
const mixedRules = [new MixedFields()];
function mixedDrive(payload) {
	let last;
	for (let index = 0; index < 6; index++) {
		last = mixedRules[index % mixedRules.length].format({
			net: index * 7,
			active: index > 0,
			label: "mixed-" + index + ":",
			payload,
		});
	}
	return last;
}
let coercions = 0;
const payload = {
	fail: false,
	valueOf() {
		coercions++;
		if (typeof collect === "function") collect();
		if (this.fail) throw failure;
		return 2;
	},
};
check(mixedDrive(payload), "mixed-5:37");
check(coercions, 6);
payload.fail = true;
let caught = false;
try {
	mixedDrive(payload);
} catch (error) {
	caught = error === failure;
}
check(caught, true);
payload.fail = false;
check(mixedDrive(payload), "mixed-5:37");
let retainedMixed;
MixedFields.prototype.format = function replacement(order) {
	if (typeof collect === "function") collect();
	retainedMixed = order;
	return order.label + order.net;
};
check(mixedDrive(payload), "mixed-5:35");
check(retainedMixed.payload, payload);
check(retainedMixed.active, true);
check(retainedMixed.net, 35);
check(retainedMixed.label, "mixed-5:");
let reachedArguments = "unset";
function audit(value) {
	try {
		reachedArguments = Audited.prototype.total.arguments;
	} catch (error) {
		reachedArguments = error instanceof TypeError ? "blocked" : "other";
	}
	if (typeof collect === "function") collect();
	return value * 2;
}
class Audited {
	total(order) {
		return audit(order.net) + order.quantity;
	}
}
class Plain {
	total(order) {
		return order.net - order.quantity;
	}
}
function auditDrive() {
	const audits = [new Audited(), new Plain()];
	let total = 0;
	for (let index = 0; index < 20; index++)
		total += audits[index % 2].total({ net: index, quantity: 1 });
	return total;
}
check(auditDrive(), 280);
check(reachedArguments, "blocked");
const originalFloor = Math.floor;
let floorCalls = 0;
try {
	Math.floor = function scaledFloor(value) {
		floorCalls++;
		return value * 100;
	};
} catch {}
const floorReplaced = Math.floor !== originalFloor;
let replacedTotal = 0;
for (let index = 0; index < 4; index++)
	replacedTotal += rules[1 + (index & 1)].quote({ net: 24, quantity: 1 });
check(replacedTotal, floorReplaced ? -274 : 122);
check(floorCalls, floorReplaced ? 2 : 0);
try {
	Math.floor = originalFloor;
} catch {}
console.log("read-only-field-entries PASS");
