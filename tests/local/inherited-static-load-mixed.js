let passed = 0;

function ok(name, condition) {
	if (!condition) throw new Error("FAIL " + name);
	passed++;
}

function original(value) {
	return value + 1;
}

function replacement(value) {
	return value + 2;
}

function loadMethod(receiver) {
	return receiver.method;
}

const holder = { method: original };
const ordinary = Object.create(holder);
const dictionary = Object.create(holder);
for (let index = 0; index < 48; index++) dictionary["field" + index] = index;

let proxyGets = 0;
const proxy = new Proxy(Object.create(holder), {
	get(target, key, receiver) {
		proxyGets++;
		return Reflect.get(target, key, receiver);
	},
});

for (let index = 0; index < 200; index++) {
	ok("ordinary warm", loadMethod(ordinary) === original);
}

for (let index = 0; index < 100; index++) {
	ok("ordinary mixed", loadMethod(ordinary) === original);
	ok("dictionary mixed", loadMethod(dictionary) === original);
	ok("primitive mixed", loadMethod(index) === undefined);
	ok("proxy mixed", loadMethod(proxy) === original);
}
ok("proxy trap preserved", proxyGets === 100);

holder.method = replacement;
ok("ordinary invalidated", loadMethod(ordinary) === replacement);
ok("dictionary invalidated", loadMethod(dictionary) === replacement);
ok("proxy invalidated", loadMethod(proxy) === replacement);
ok("proxy trap after invalidation", proxyGets === 101);

// One closure family keeps the called site's target a single function, so these
// receivers reach the ordinary method-load probe rather than finite dispatch.
function adder(amount) {
	return (value) => value + amount;
}

function callMethods(receivers, value) {
	let results = "";
	for (let index = 0; index < receivers.length; index++) {
		results += receivers[index].method(value) + ",";
	}
	return results;
}

const calledHolder = { method: adder(1) };
const calledOrdinary = Object.create(calledHolder);
const calledReparented = Object.create(calledHolder);
const calledShadowed = Object.create(calledHolder);
const calledDictionary = Object.create(calledHolder);
for (let index = 0; index < 48; index++) calledDictionary["field" + index] = index;

for (let index = 0; index < 50; index++) {
	const expected = `${index + 1},${index + 1},${index + 1},`;
	ok(
		"called warm",
		callMethods([calledOrdinary, calledReparented, calledShadowed], index) === expected,
	);
}
Object.setPrototypeOf(calledReparented, { method: adder(2) });
ok("called reparented", callMethods([calledOrdinary, calledReparented], 1) === "2,3,");
calledShadowed.method = adder(3);
ok("called shadowed", callMethods([calledOrdinary, calledShadowed], 1) === "2,4,");
ok(
	"called dictionary mixed",
	callMethods([calledDictionary, calledOrdinary, calledDictionary], 1) === "2,2,2,",
);
calledHolder.method = adder(2);
ok("called invalidated", callMethods([calledOrdinary, calledDictionary], 1) === "3,3,");

ok("checks ran", passed === 659);
console.log("inherited-static-load-mixed PASS");
