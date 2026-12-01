"use strict";

// Methods stored on a mixin object call each other through `this`, and module functions
// arrive through `require`. A guarded call enters the guessed function; any other callee
// takes the generic call. Every case must print what Node prints.

const measure = require("./mixin-method-dispatch-lib.cjs");
const { shout } = require("./mixin-method-dispatch-lib.cjs");
const measured = require("./mixin-method-dispatch-lib.cjs").measure;

const response = {};
// Reads `arguments.length`, as Express's `res.set` does.
response.set = function assign(field, value) {
	if (arguments.length === 1) return this.headers[field];
	this.headers[field] = String(value);
	return this;
};
response.get = function lookup(field) {
	return this.headers[field];
};
response.send = function send(body) {
	if (this.get("type") === undefined) this.set("type", "text");
	this.set("length", body.length);
	this.setHeader("sent", "yes");
	return `${this.get("type")}/${this.get("length")}/${this.headers.sent}`;
};
response.status = function status(code) {
	return this.set("status", code).get("status");
};
response.logged = function logged(order) {
	return this.get(order.push("field"), order.push("fallback"));
};

// Each response holds its own header method, like the object a server hands Express.
function makeResponse() {
	const headers = {};
	return Object.setPrototypeOf(
		{
			headers,
			setHeader(name, value) {
				headers[name] = value;
			},
		},
		response,
	);
}

const application = {};
application.set = function set(setting, value) {
	if (arguments.length === 1) return this.settings[setting];
	this.settings[setting] = value;
	return this;
};
application.enabled = function enabled(setting) {
	return Boolean(this.set(setting));
};
application.handle = function handle(request) {
	return this.enabled("powered") ? `powered ${request}` : request;
};

// Like Express, an application is a function its mixin's methods are copied onto.
function createApplication() {
	const app = function (request) {
		return app.handle(request);
	};
	Object.assign(app, application);
	app.settings = {};
	return app;
}

function measureOne(text) {
	return measure(text);
}

function measureScaled(text, scale) {
	return measure(text, scale);
}

function measureExtra(text) {
	return measure(text, 2, 3);
}

function measureNamed(text) {
	return measured(text);
}

function shoutOne(text) {
	return shout(text);
}

function attempt(run) {
	try {
		return run();
	} catch (error) {
		return error instanceof RangeError ? error.message : error.constructor.name;
	}
}

exports.callers = { measureOne, measureScaled, measureExtra, measureNamed, shoutOne };

let warm = 0;
for (let round = 0; round < 300; round++) {
	warm += makeResponse().send("x".repeat(round % 7)).length;
	warm += measureOne("abc").length + shoutOne("hi").length;
}
console.log("warm", warm);

console.log("send", makeResponse().send("hello"), makeResponse().status(201));
console.log(
	"required",
	measureOne("abc"),
	measureScaled("abc", 2),
	measureExtra("abc"),
	measureNamed("abcd"),
	shoutOne("hi"),
);
console.log(
	"throws",
	attempt(() => measureOne("throw")),
);

const own = makeResponse();
own.get = function ownLookup(field) {
	return `own ${field}`;
};
console.log("own method", own.send("body"));

console.log("collection receiver", response.status.call(new Map(), 404));

const order = [];
const broken = makeResponse();
broken.get = 7;
console.log(
	"not callable",
	attempt(() => broken.logged(order)),
	order.join(","),
);

const app = createApplication();
console.log("application", app("plain"), app.set("powered", true) === app, app("next"));

response.set = function replaced(field, value) {
	this.headers[field] = `replaced ${value}`;
	return this;
};
console.log("reassigned", makeResponse().send("again"));
