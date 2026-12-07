const value = { tag: Number(process.argv[2] ?? "7") };
let trace = "";

class Feed {
	*[Symbol.iterator]() {
		try {
			const sent = yield value;
			yield sent;
		} finally {
			trace += "i";
		}
	}
}

class SubFeed extends Feed {
	*[Symbol.iterator]() {
		yield* super[Symbol.iterator]();
	}
}

function* walk(feed) {
	try {
		return yield* feed;
	} finally {
		trace += "o";
	}
}

const seen = [];
for (const feed of [new Feed(), new SubFeed()]) {
	const suspended = walk(feed);
	seen.push(suspended.next().value === value);
	globalThis.__mal_collect_garbage?.();
	seen.push(suspended.next(value).value === value);
	seen.push(suspended.return(value).value === value);
	for (const first of walk(feed)) {
		seen.push(first.tag);
		break;
	}
}
console.log(JSON.stringify([seen, trace]));
