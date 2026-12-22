// Prints one JSON line per case: its name and the receiver or outcome of a call.
var seen = [];
function observe(name, run) {
	seen = [];
	let result;
	try {
		result = run();
	} catch (error) {
		result = error.name;
	}
	console.log(JSON.stringify([name, seen.join(","), result ?? null]));
}
function note(entry, value) {
	seen.push(entry);
	return value;
}
const object = {
	id: "object",
	who() {
		return this?.id;
	},
	inner: {
		id: "inner",
		who() {
			return this?.id;
		},
		Made: function () {},
	},
};
const missing = undefined;

observe("a?.b()", () => object?.who());
observe("a.b?.()", () => object.who?.());
observe("a?.b?.()", () => object?.who?.());
observe("a?.[k]?.()", () => object?.[note("key", "who")]?.());
// The formatter drops parentheses it takes for redundant, and they are the case here.
// oxfmt-ignore
const parenthesized = {
	"(a.b)()": () => (object.who)(),
	"(a.b)?.()": () => (object.who)?.(),
	"(a?.b)()": () => (object?.who)(),
	"(a?.b)?.()": () => (object?.who)?.(),
	"((a?.b))()": () => ((object?.who))(),
	"(a?.b.c)()": () => (object?.inner.who)(),
	"(a?.b)(...list)": () => (object?.who)(...[1, 2]),
	"(a?.b)().c": () => (object?.who)().length,
	"(a?.[k])()": () => (object?.[note("key", "who")])(),
	"(a?.b).c()": () => (object?.inner).who(),
	"a skipped optional call ends its own chain only": () =>
		((missing?.who)?.(note("argument"))).length,
	"a parenthesized skip ends the chain": () => (missing?.inner).who(),
	"new (a?.b)()": () => typeof new (object?.inner.Made)(),
};
for (const [name, run] of Object.entries(parenthesized)) observe(name, run);
observe("a sequence drops the receiver", () => (0, object?.who)() ?? "none");

observe("a skipped chain gives an undefined function", () =>
	(missing?.who)(note("argument")),
);
observe("a skipped optional call skips its arguments", () =>
	missing?.who?.(note("argument")),
);
observe("a skipped link skips the calls after it", () =>
	missing?.who(note("argument")).inner(),
);
observe("a null method is skipped", () => object.absent?.(note("argument")));

observe("a getter runs once with the object", () => {
	const holder = {
		get method() {
			note("get");
			return function () {
				return this === holder;
			};
		},
	};
	return holder?.method?.();
});

class Base {
	who() {
		return this.id;
	}
}
class Derived extends Base {
	id = "derived";
	#who() {
		return this.id;
	}
	#field = function () {
		return this.id;
	};
	viaSuper() {
		return super.who?.();
	}
	viaSuperKey() {
		return super["who"]?.();
	}
	viaMissingSuper() {
		return super.absent?.(note("argument")) ?? "skipped";
	}
	viaPrivate(other) {
		return other?.#who();
	}
	viaPrivateChain(other) {
		return (other?.#who)();
	}
	viaPrivateField(other) {
		return other?.#field?.();
	}
}
observe("super.m?.()", () => new Derived().viaSuper());
observe("super[k]?.()", () => new Derived().viaSuperKey());
observe("super.absent?.()", () => new Derived().viaMissingSuper());
observe("a?.#m()", () => new Derived().viaPrivate(new Derived()));
observe("(a?.#m)()", () => new Derived().viaPrivateChain(new Derived()));
observe("a?.#f?.()", () => new Derived().viaPrivateField(new Derived()));
observe("a skipped private link", () => new Derived().viaPrivateField(null) ?? "skipped");

function tag(strings, ...values) {
	seen.push(strings.raw.join("_") + (values.length ? "=" + values.join() : ""));
	return tag;
}
tag.member = function (strings) {
	seen.push(strings[0]);
	return this === tag;
};
tag.nested = { tag };

observe("chained tags", () => tag`x``y``z` === tag);
observe("chained tags with substitutions", () => tag`a${1}b``c${2}d${3}e` === tag);
observe("a member tag after a chained tag", () => tag`x``y`.member`z`);
observe("an element tag after a chained tag", () => tag`x`["member"]`z`);
observe(
	"a call between tags",
	() => tag`x`(["called"].concat([]).raw ?? { raw: ["called"] })`y` === tag,
);
observe("a tag after a call", () => tag({ raw: ["called"] })`y` === tag);
observe("an optional member tag", () => (tag?.member)`x`);
observe("new of a tagged template", () => typeof new tag`x`({ raw: ["constructed"] }));
observe("a tag in a substitution", () => tag`a${tag`b` === tag}c` === tag);
observe("chained tags keep one strings array per site", () => {
	const arrays = [];
	const collect = (strings) => (arrays.push(strings), collect);
	const site = () => collect`x``x`;
	site();
	site();
	return [arrays[0] === arrays[2], arrays[1] === arrays[3], arrays[0] === arrays[1]];
});
