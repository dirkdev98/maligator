function matched(value) {
	return value.match(/a(b)/) !== null;
}

function parsed(text) {
	const result = JSON.parse(text);
	return `${result.index} ${result.input} ${result.length}`;
}

switch (process.env.MAL_TEST_MATCH_EXISTS) {
	case "result":
		console.log(matched("zab"), matched("zbc"));
		break;
	case "legacy":
		console.log(
			matched("zabq"),
			RegExp.$1,
			RegExp.lastMatch,
			RegExp.leftContext,
			RegExp.rightContext,
		);
		console.log(matched("no"), RegExp.$1, RegExp.lastMatch);
		break;
	case "string-match": {
		const original = String.prototype.match;
		String.prototype.match = () => ({});
		console.log(matched("no"));
		String.prototype.match = original;
		break;
	}
	case "json-parse": {
		const original = JSON;
		String.prototype.parse = String.prototype.match;
		JSON = "zabq";
		const result = parsed(/a(b)/);
		JSON = original;
		console.log(result);
		break;
	}
	case "symbol-match": {
		const original = RegExp.prototype[Symbol.match];
		RegExp.prototype[Symbol.match] = () => null;
		console.log(matched("ab"));
		RegExp.prototype[Symbol.match] = original;
		break;
	}
	case "exec": {
		const original = RegExp.prototype.exec;
		let reads = 0;
		RegExp.prototype.exec = function (subject) {
			reads += this.lastIndex === 0;
			Object.defineProperty(this, "lastIndex", {
				value: {
					valueOf() {
						reads++;
						return 0;
					},
				},
			});
			return original.call(this, subject);
		};
		const result = matched("ab");
		RegExp.prototype.exec = original;
		console.log(result, reads);
		break;
	}
}
