// Handlers that catch inside loops whose bindings closures capture. Each loop gives its
// iterations their own scope, and a handler must run in the scope the try statement
// had, whatever scopes the throw left. A handler that keeps an inner scope makes the
// enclosing loop copy the wrong bindings, so every case records each round its loops
// run. Sloppy mode, for `with`.

function values(pending) {
	return pending.map((read) => read()).join(",");
}

function thrower(value) {
	throw value;
}

const cases = {
	caughtInLoop() {
		const pending = [];
		for (let i = 0; i < 3; i++) {
			pending.push(() => i);
			try {
				for (let j = 10; j < 12; j++) {
					pending.push(() => j);
					throw 0;
				}
			} catch {}
		}
		return values(pending);
	},

	finallyBeforeOuterCatch() {
		const pending = [];
		for (let i = 0; i < 3; i++) {
			pending.push(() => i);
			try {
				try {
					for (let j = 10; j < 12; j++) {
						pending.push(() => j);
						throw 0;
					}
				} finally {
					for (let k = 20; k < 21; k++) pending.push(() => `f${i}:${k}`);
				}
			} catch {}
		}
		return values(pending);
	},

	nestedScopes() {
		const pending = [];
		for (let i = 0; i < 3; i++) {
			pending.push(() => i);
			try {
				for (let j = 10; j < 11; j++) {
					pending.push(() => j);
					for (let k = 20; k < 21; k++) {
						pending.push(() => k);
						{
							let block = i * 100;
							pending.push(() => block);
							if (i !== 1) throw 0;
						}
					}
				}
			} catch {}
		}
		return values(pending);
	},

	catchBodyThrows() {
		const pending = [];
		for (let i = 0; i < 3; i++) {
			pending.push(() => i);
			try {
				try {
					for (let j = 10; j < 11; j++) {
						pending.push(() => j);
						throw j;
					}
				} catch (error) {
					pending.push(() => error);
					for (let k = 20; k < 21; k++) {
						pending.push(() => k);
						throw k;
					}
				} finally {
					pending.push(() => `f${i}`);
				}
			} catch {}
		}
		return values(pending);
	},

	forInAndForOf() {
		const pending = [];
		for (let i = 0; i < 3; i++) {
			pending.push(() => i);
			try {
				for (const key in { a: 1, b: 2 }) {
					pending.push(() => key);
					for (const item of [i * 10, i * 10 + 1]) {
						pending.push(() => item);
						throw item;
					}
				}
			} catch {}
		}
		return values(pending);
	},

	classBody() {
		const pending = [];
		for (let i = 0; i < 3; i++) {
			pending.push(() => i);
			try {
				for (let j = 10; j < 11; j++) {
					pending.push(() => j);
					class Keyed {
						static [(pending.push(() => `c${j}`), "first")] = 1;
						static [thrower(j)] = 2;
					}
					pending.push(() => Keyed);
				}
			} catch {}
		}
		return values(pending);
	},

	switchCase() {
		const pending = [];
		for (let i = 0; i < 3; i++) {
			pending.push(() => i);
			try {
				switch (i % 2) {
					case 0:
						let even = i * 10;
						pending.push(() => even);
						throw even;
					default:
						let odd = i * 10 + 1;
						pending.push(() => odd);
						for (let j = 10; j < 11; j++) {
							pending.push(() => j);
							thrower(odd);
						}
				}
			} catch {}
		}
		return values(pending);
	},

	calleesAndRuntimeHelpers() {
		const pending = [];
		const failures = [
			() => thrower(0),
			() => null.property,
			() => undefinedBinding,
			() => JSON.parse("{"),
			() => [].reduce((sum, value) => sum + value),
			() => Symbol() + "",
		];
		for (let i = 0; i < failures.length; i++) {
			pending.push(() => i);
			try {
				for (let j = 10; j < 12; j++) {
					pending.push(() => j);
					failures[i]();
				}
			} catch (error) {
				pending.push(() => (error === 0 ? 0 : error.constructor.name));
			}
		}
		return values(pending);
	},

	withObject() {
		const pending = [];
		const scope = { i: "with" };
		for (let i = 0; i < 3; i++) {
			pending.push(() => i);
			try {
				with (scope) {
					pending.push(() => i);
					throw 0;
				}
			} catch {}
			pending.push(() => i);
		}
		return values(pending);
	},

	labeledJumpsThroughFinally() {
		const pending = [];
		outer: for (let i = 0; i < 4; i++) {
			pending.push(() => i);
			try {
				for (let j = 10; j < 12; j++) {
					pending.push(() => j);
					if (i === 0) continue outer;
					if (i === 1) continue;
					if (i === 2) throw j;
					break outer;
				}
			} catch {
				pending.push(() => `c${i}`);
			} finally {
				for (let k = 20; k < 21; k++) pending.push(() => `f${i}:${k}`);
			}
		}
		return values(pending);
	},

	generatorThrowAtYield() {
		const pending = [];
		function* rounds() {
			for (let i = 0; i < 3; i++) {
				pending.push(() => i);
				try {
					for (let j = 10; j < 12; j++) {
						pending.push(() => j);
						yield j;
					}
				} catch (error) {
					pending.push(() => error);
				}
			}
		}
		const iterator = rounds();
		let step = iterator.next();
		while (!step.done) step = iterator.throw(`t${step.value}`);
		return values(pending);
	},

	generatorReturnThroughFinally() {
		const pending = [];
		function* rounds() {
			for (let i = 0; i < 3; i++) {
				pending.push(() => i);
				try {
					for (let j = 10; j < 12; j++) {
						pending.push(() => j);
						yield j;
					}
				} finally {
					pending.push(() => `f${i}`);
				}
			}
		}
		const iterator = rounds();
		iterator.next();
		iterator.return(0);
		return values(pending);
	},
};

async function asyncRejectAtAwait() {
	const pending = [];
	for (let i = 0; i < 3; i++) {
		pending.push(() => i);
		try {
			for (let j = 10; j < 12; j++) {
				pending.push(() => j);
				await Promise.reject(j);
			}
		} catch (error) {
			pending.push(() => `c${error}`);
		}
	}
	return values(pending);
}

async function* asyncGeneratorThrowAtYield(pending) {
	for (let i = 0; i < 3; i++) {
		pending.push(() => i);
		try {
			for (let j = 10; j < 12; j++) {
				pending.push(() => j);
				yield j;
			}
		} catch (error) {
			pending.push(() => error);
		}
	}
}

for (const [name, run] of Object.entries(cases)) console.log(`${name}: ${run()}`);

(async () => {
	console.log(`asyncRejectAtAwait: ${await asyncRejectAtAwait()}`);
	const pending = [];
	const iterator = asyncGeneratorThrowAtYield(pending);
	let step = await iterator.next();
	while (!step.done) step = await iterator.throw(`t${step.value}`);
	console.log(`asyncGeneratorThrowAtYield: ${values(pending)}`);
})();
