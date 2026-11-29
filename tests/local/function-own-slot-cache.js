function check(condition, message) {
	if (!condition) throw new Error(message);
}

const script = function (left, right) {
	return left + right;
};
const native = Math.max;
const bound = script.bind(null, 1);

function scriptLength() {
	return script.length;
}
function nativeLength() {
	return native.length;
}
function boundLength() {
	return bound.length;
}

let checksum = 0;
for (let index = 0; index < 2_000; index++) {
	checksum += scriptLength() + nativeLength() + boundLength();
}
check(checksum === 10_000, "callable own slots");

Object.defineProperty(script, "length", { value: 5, configurable: true });
check(scriptLength() === 5, "redefined length");

let getterCalls = 0;
Object.defineProperty(script, "length", {
	configurable: true,
	get() {
		getterCalls++;
		return 7;
	},
});
check(
	scriptLength() === 7 && scriptLength() === 7 && getterCalls === 2,
	"accessor length",
);

delete script.length;
check(scriptLength() === 0, "inherited length after delete");

function readSettings(target) {
	return target.settings;
}
function readHandle(target) {
	return target.handle;
}
function readName(target) {
	return target.name;
}
function readPrototype(target) {
	return target.prototype;
}

// Express's `app`: a function given its methods by merge-descriptors and its state by
// assignment, read at static sites in a steady loop.
const application = {
	handle(req, res) {
		return req + res;
	},
	set(name, value) {
		this.settings[name] = value;
		return this;
	},
};
function createApp() {
	const app = function (req, res) {
		return app.handle(req, res);
	};
	for (const name of Object.getOwnPropertyNames(application)) {
		Object.defineProperty(app, name, Object.getOwnPropertyDescriptor(application, name));
	}
	app.settings = { env: "app" };
	return app;
}

const apps = [createApp(), createApp()];
let steady = 0;
for (let index = 0; index < 2_000; index++) {
	const app = apps[index & 1];
	if (readSettings(app).env === "app" && readHandle(app) === application.handle) steady++;
}
check(steady === 2_000, "mixed-in function properties");
check(apps[1](2, 3) === 5 && apps[1].set("x", 1) === apps[1], "mixed-in methods");

apps[0].later = 1;
check(readSettings(apps[0]).env === "app" && apps[0].later === 1, "property added later");

const plainTwin = { length: 0, name: "twin", settings: { env: "plain" } };
const assigned = function () {};
assigned.settings = { env: "assigned" };
for (let index = 0; index < 100; index++) {
	check(
		readSettings(index & 1 ? plainTwin : assigned).env ===
			(index & 1 ? "plain" : "assigned"),
		"plain object and function at one slot",
	);
}

delete apps[1].settings;
check(readSettings(apps[1]) === undefined, "deleted own property");
Function.prototype.settings = { env: "inherited" };
check(readSettings(apps[1]).env === "inherited", "inherited after delete");
delete Function.prototype.settings;

let accessorReads = 0;
Object.defineProperty(apps[0], "settings", {
	configurable: true,
	get() {
		accessorReads++;
		return { env: "accessor" };
	},
});
check(
	readSettings(apps[0]).env === "accessor" &&
		readSettings(apps[0]).env === "accessor" &&
		accessorReads === 2,
	"accessor replaces data property",
);

function Named() {}
check(readName(Named) === "Named" && readName(apps[0]) === "app", "metadata name");
Object.defineProperty(Named, "name", { value: "Renamed" });
check(readName(Named) === "Renamed", "redefined name");
const lazy = [function first() {}, function second() {}];
const prototypes = [readPrototype(lazy[0]), readPrototype(lazy[1])];
for (let index = 0; index < 100; index++) {
	check(
		readPrototype(lazy[index & 1]) === prototypes[index & 1],
		"lazy prototype identity",
	);
}
check(prototypes[0].constructor === lazy[0], "lazy prototype constructor");
lazy[1].prototype = { replaced: true };
check(
	readPrototype(lazy[1]).replaced === true && readPrototype(lazy[0]) === prototypes[0],
	"assigned prototype",
);
check(readPrototype(() => 0) === undefined, "arrow function has no prototype");

const dictionary = function () {};
for (let index = 0; index < 80; index++) dictionary["m" + index] = index;
dictionary.settings = { env: "dictionary" };
for (let index = 0; index < 100; index++) {
	check(readSettings(dictionary).env === "dictionary", "dictionary function");
}
delete dictionary.settings;
check(readSettings(dictionary) === undefined, "dictionary delete");
dictionary.settings = { env: "readded" };
check(
	readSettings(dictionary).env === "readded" && dictionary.m79 === 79,
	"dictionary re-add",
);

const boundApp = apps[1].bind(null);
boundApp.settings = { env: "bound" };
check(
	readSettings(boundApp).env === "bound" && readName(boundApp) === "bound app",
	"bound function",
);
check(readPrototype(boundApp) === undefined, "bound function has no prototype");

class Router {
	static settings = { env: "class" };
	static handle() {}
}
class Lazy {
	static get settings() {
		return { env: "static getter" };
	}
}
for (let index = 0; index < 100; index++) {
	check(
		readSettings(index & 1 ? Lazy : Router).env ===
			(index & 1 ? "static getter" : "class"),
		"class statics",
	);
}
check(
	readHandle(Router) === Router.handle && readName(Router) === "Router",
	"class methods",
);
check(
	readPrototype(Router) === Router.prototype &&
		!Object.getOwnPropertyDescriptor(Router, "prototype").writable,
	"class prototype",
);

const proxy = new Proxy(function () {}, {
	get(target, key, receiver) {
		return key === "settings" ? { env: "proxy" } : Reflect.get(target, key, receiver);
	},
});
check(
	readSettings(proxy).env === "proxy" && readSettings(apps[1]) === undefined,
	"callable proxy",
);

Math.min.settings = { env: "native" };
check(
	readSettings(Math.min).env === "native" && readName(Math.min) === "min",
	"native function",
);

console.log("function-own-slot-cache PASS");
