"use strict";

// Methods assigned to a constructor's prototype guess the callee of a method call by
// name. A guarded call enters the guessed body; any other callee the receiver holds
// takes the generic call. Every case must print what Node prints.

function Layer(path) {
	if (!(this instanceof Layer)) return new Layer(path);
	this.path = path;
}

// The methods read their own bindings so count exercises guarded direct calls.
Layer.prototype.match = function match(path) {
	if (path === match) return 0;
	return path === this.path ? 1 : 0;
};

// Reads `arguments.length`, so its body also takes the argument count.
Layer.prototype.handle = function handle(request, response) {
	if (request === "throw") throw new RangeError(`rejected ${this.path}`);
	return `${this.path}:${request}:${response}:${arguments.length}`;
};

function count(layers, path) {
	let hits = 0;
	for (let index = 0; index < layers.length; index++) hits += layers[index].match(path);
	return hits;
}

function handleOne(layer, request, response) {
	return layer.handle(request, response);
}

function handleShort(layer) {
	return layer.handle("short");
}

function handleLong(layer) {
	return layer.handle("long", "response", "extra");
}

function handleLogged(layer, order) {
	return layer.handle(order.push("request"), order.push("response"));
}

function attempt(run) {
	try {
		return run();
	} catch (error) {
		return error instanceof RangeError ? error.message : error.constructor.name;
	}
}

const layers = [];
for (let index = 0; index < 8; index++)
	layers.push(index % 3 === 0 ? Layer("/b") : new Layer("/a"));

let warm = 0;
for (let round = 0; round < 500; round++) warm += count(layers, "/a");
console.log("prototype", warm);

const first = layers[1];
console.log(
	"handle",
	handleOne(first, "get", "ok"),
	handleShort(first),
	handleLong(first),
);
console.log(
	"throws",
	attempt(() => handleOne(first, "throw", "x")),
);
console.log(
	"foreign handle",
	handleOne(
		{
			path: "/foreign",
			handle(request) {
				return `foreign ${this.path} ${request} ${arguments.length}`;
			},
		},
		"get",
		"ok",
	),
);

layers[1].match = function own() {
	return 10;
};
layers.push({
	path: "/a",
	match: function foreign(path) {
		if (path === foreign) return 0;
		return path === "/a" ? 100 : 0;
	},
});
console.log("own and foreign", count(layers, "/a"));

Layer.prototype.match = function prefix(path) {
	if (path === prefix) return 0;
	return this.path.startsWith(path) ? 1000 : 0;
};
console.log("reassigned", count(layers, "/"));

layers[2].match = 7;
console.log(
	"not callable",
	attempt(() => count(layers, "/")),
);

const order = [];
const broken = new Layer("/broken");
broken.handle = 7;
console.log(
	"not callable handle",
	attempt(() => handleLogged(broken, order)),
	order.join(","),
);
