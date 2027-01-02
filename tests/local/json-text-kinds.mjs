const scenario = process.env.JSON_TEXT_CASE ?? "stringify";

const controls = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join(
	"",
);
const texts = [
	"",
	"plain ascii text",
	"café crème brûlée",
	"€uro ✓ ok",
	"😀 grin",
	'item "5"\n café 😀',
	"\u001f| |~|\u007f|\u0080| |ÿ",
	"</script><!--",
	"line separator paragraph",
	controls,
	"\ud800",
	"\udc00",
	"tail high \ud83d",
	"\ude00 head low",
	'\ud83d"\ude00',
	"\ud83d\\\ude00",
	"😀\ud83d",
	"x😀\udc00y",
	"􏿿𐀀",
	'abcdefghijklmnop"qrstuvwxyz0123456789',
	"ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏ\\ÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞß",
	"αβγδεζηθικλμνξο\tπρστυφχψω",
	"12345678\u0000abcdefgh",
	"word".repeat(30) + "😀",
];

function record(id, name) {
	return {
		id,
		name,
		price: id * 1.25,
		active: (id & 3) !== 0,
		tags: ["local", name],
		details: { quantity: id & 7, note: id & 1 ? null : name },
	};
}

function wideRecord(id, name) {
	const result = {};
	for (let index = 0; index < 20; index++)
		result[`field${index}`] = index === id % 20 ? name : index;
	return result;
}

if (scenario === "stringify") {
	const records = texts.map((text, id) => record(id, text));
	for (const text of texts) console.log(JSON.stringify(text));
	for (const item of records) console.log(JSON.stringify(item));
	console.log(JSON.stringify({ batch: 1, records }));
	console.log(JSON.stringify(records.slice(0, 6), null, 2));
	console.log(JSON.stringify(records.slice(6, 12), null, "\t"));
	console.log(
		JSON.stringify(records.slice(12), (key, value) =>
			typeof value === "string" ? `${key}:${value} ` : value,
		),
	);
	console.log(JSON.stringify(records, ["id", "name", "details", "note"]));
	console.log(
		JSON.stringify(
			texts.map((text, id) => ({ toJSON: (key) => record(id, `${key}|${text}`) })),
		),
	);
	console.log(JSON.stringify(texts.map((text, id) => wideRecord(id, text))));
	console.log(
		JSON.stringify(texts.map((text) => ({ outer: { middle: { inner: { text } } } }))),
	);
	console.log(
		JSON.stringify(
			[
				-0,
				0,
				-7,
				2147483647,
				-2147483648,
				2147483648,
				1.5,
				1e21,
				1e-7,
				NaN,
				Infinity,
			].map((value) => ({ value, nested: [value] })),
		),
	);
	console.log(
		JSON.stringify({ skipped: undefined, fn() {}, symbol: Symbol("s"), kept: "ok" }),
	);
	// Every stop at every place of texts around the sizes that are copied at once.
	for (const filler of ["a", "\u00e9", "\u0434"]) {
		for (const before of ["", "\u0434"]) {
			for (const stop of ['"', "\\", "\u001f", "\ud800", "\ud83d\ude00"]) {
				const texts = [before];
				for (const length of [7, 8, 15, 16, 33]) {
					for (let at = 0; at <= length; at++) {
						texts.push(filler.repeat(at) + stop + filler.repeat(length - at));
					}
				}
				const text = JSON.stringify(texts);
				let sum = text.length;
				for (let i = 0; i < text.length; i++) sum = (sum * 31 + text.charCodeAt(i)) | 0;
				console.log(JSON.stringify([filler, before, stop]), text.length, sum);
			}
		}
	}
	console.log(
		JSON.stringify("\u0434 plain Latin-1 in a slice of two-byte text".slice(2)),
	);
}
