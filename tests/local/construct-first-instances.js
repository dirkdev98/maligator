// Makes only a few instances of each class, whose methods give them more fields. The variable
// says how many, and every line must match Node.

const count = Number(process.env.FIRST_INSTANCES ?? 20);

class Options {
	constructor(at) {
		this.at = at;
	}
	complete() {
		for (let field = 0; field < 8; field++) this["later" + field] = field;
		return this;
	}
}

class Base {
	constructor(at) {
		this.base = at;
	}
}
class Tokens extends Base {
	tokens = 1;
	line = 2;
	column = 3;
}
class Expressions extends Tokens {
	constructor(at) {
		super(at);
		this.depth = 4;
		this.inside = 5;
	}
}
class Statements extends Expressions {
	labels = 6;
	scope = 7;
}
class Parser extends Statements {
	constructor(at) {
		super(at);
		this.input = 8;
	}
	complete() {
		this.plugins = 9;
		this.errors = 10;
		this.comments = 11;
		this.file = 12;
		return this;
	}
}

for (const create of [(at) => new Options(at), (at) => new Parser(at)]) {
	const made = Array.from({ length: count }, (_, at) => create(at).complete());
	console.log(made.map((instance) => JSON.stringify(instance)).join("\n"));
}
