const events = [];

function resource(name) {
	return {
		[Symbol.dispose]() {
			events.push(name);
		},
	};
}

function* suspended() {
	using first = resource("first");
	using second = {
		[Symbol.dispose]() {
			throw "dispose";
		},
	};
	yield "ready";
}

async function* asyncSuspended(reject) {
	await using first = {
		async [Symbol.asyncDispose]() {
			await 0;
			events.push("first");
			if (reject) throw "async dispose";
		},
	};
	using second = resource("second");
	yield "ready";
}

switch (process.env.RESOURCE_EXIT_CASE) {
	case "generator-throw": {
		const generator = suspended();
		events.push(generator.next().value);
		try {
			generator.throw("body");
		} catch (error) {
			events.push(error.name, error.error, error.suppressed);
		}
		break;
	}
	case "generator-return": {
		const generator = suspended();
		events.push(generator.next().value);
		try {
			generator.return("returned");
		} catch (error) {
			events.push(error);
		}
		break;
	}
	case "async-generator-return": {
		const generator = asyncSuspended();
		events.push((await generator.next()).value);
		const result = await generator.return("returned");
		events.push(result.value, result.done);
		break;
	}
	case "async-generator-throw": {
		const generator = asyncSuspended(true);
		events.push((await generator.next()).value);
		try {
			await generator.throw("body");
		} catch (error) {
			events.push(error.name, error.error, error.suppressed);
		}
		break;
	}
	case "iteration-exit": {
		function* items() {
			try {
				yield resource("dispose continued item");
				yield resource("dispose broken item");
			} finally {
				events.push("close iterator");
			}
		}

		let first = true;
		outer: for (using item of items()) {
			using inner = resource("dispose inner scope");
			if (first) {
				first = false;
				continue outer;
			}
			break outer;
		}
		break;
	}
	case "async-iteration-exit": {
		async function* items() {
			try {
				yield resource("dispose continued item");
				events.push("advance async iterator");
				yield {
					async [Symbol.asyncDispose]() {
						await 0;
						events.push("dispose broken item");
					},
				};
			} finally {
				events.push("close async iterator");
			}
		}

		let first = true;
		for await (await using item of items()) {
			if (first) {
				first = false;
				continue;
			}
			break;
		}
		break;
	}
}

console.log(JSON.stringify(events));
