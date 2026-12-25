const every = Uint8Array.from({ length: 256 }, (_, index) => index);
const scenario = process.env.TEXT_DECODER_CASE;

// Every single-byte label of the Encoding Standard, by encoding.
const labels = {
	ibm866: "866 cp866 csibm866",
	"iso-8859-2":
		"csisolatin2 iso-ir-101 iso8859-2 iso88592 iso_8859-2 iso_8859-2:1987 l2 latin2",
	"iso-8859-3":
		"csisolatin3 iso-ir-109 iso8859-3 iso88593 iso_8859-3 iso_8859-3:1988 l3 latin3",
	"iso-8859-4":
		"csisolatin4 iso-ir-110 iso8859-4 iso88594 iso_8859-4 iso_8859-4:1988 l4 latin4",
	"iso-8859-5":
		"csisolatincyrillic cyrillic iso-ir-144 iso8859-5 iso88595 iso_8859-5 iso_8859-5:1988",
	"iso-8859-6":
		"arabic asmo-708 csiso88596e csiso88596i csisolatinarabic ecma-114 iso-8859-6-e iso-8859-6-i iso-ir-127 iso8859-6 iso88596 iso_8859-6 iso_8859-6:1987",
	"iso-8859-7":
		"csisolatingreek ecma-118 elot_928 greek greek8 iso-ir-126 iso8859-7 iso88597 iso_8859-7 iso_8859-7:1987 sun_eu_greek",
	"iso-8859-8":
		"csiso88598e csisolatinhebrew hebrew iso-8859-8-e iso-ir-138 iso8859-8 iso88598 iso_8859-8 iso_8859-8:1988 visual",
	"iso-8859-8-i": "csiso88598i logical",
	"iso-8859-10": "csisolatin6 iso-ir-157 iso8859-10 iso885910 l6 latin6",
	"iso-8859-13": "iso8859-13 iso885913",
	"iso-8859-14": "iso8859-14 iso885914",
	"iso-8859-15": "csisolatin9 iso8859-15 iso885915 iso_8859-15 l9",
	"iso-8859-16": "",
	"koi8-r": "cskoi8r koi koi8 koi8_r",
	"koi8-u": "koi8-ru",
	macintosh: "csmacintosh mac x-mac-roman",
	"windows-874": "dos-874 iso-8859-11 iso8859-11 iso885911 tis-620",
	"windows-1250": "cp1250 x-cp1250",
	"windows-1251": "cp1251 x-cp1251",
	"windows-1252":
		"ansi_x3.4-1968 ascii cp1252 cp819 csisolatin1 ibm819 iso-8859-1 iso-ir-100 iso8859-1 iso88591 iso_8859-1 iso_8859-1:1987 l1 latin1 us-ascii x-cp1252",
	"windows-1253": "cp1253 x-cp1253",
	"windows-1254":
		"cp1254 csisolatin5 iso-8859-9 iso-ir-148 iso8859-9 iso88599 iso_8859-9 iso_8859-9:1989 l5 latin5 x-cp1254",
	"windows-1255": "cp1255 x-cp1255",
	"windows-1256": "cp1256 x-cp1256",
	"windows-1257": "cp1257 x-cp1257",
	"windows-1258": "cp1258 x-cp1258",
	"x-mac-cyrillic": "x-mac-ukrainian",
	"x-user-defined": "",
};

const cases = {
	labels() {
		for (const [encoding, aliases] of Object.entries(labels)) {
			for (const label of [encoding, ...aliases.split(" ").filter(Boolean)])
				console.log(label, new TextDecoder(` ${label.toUpperCase()}\n`).encoding);
		}
	},
	bytes() {
		for (const encoding of Object.keys(labels))
			console.log(encoding, JSON.stringify(new TextDecoder(encoding).decode(every)));
	},
	unsupported() {
		for (const label of ["", "latin", "latin1 l1", "iso-8859-17", "replacement"]) {
			try {
				console.log(label, new TextDecoder(label).encoding);
			} catch (error) {
				console.log(label, error.name, error.code, error.message);
			}
		}
	},
	fatal() {
		const decoder = new TextDecoder("windows-1253", { fatal: true });
		for (const byte of [0x41, 0xd2, 0xc1]) {
			try {
				console.log(decoder.decode(new Uint8Array([byte])));
			} catch (error) {
				console.log(byte, error.name, error.code, error.message);
			}
		}
	},
	async chunks() {
		const decoder = new TextDecoder("koi8-r", { ignoreBOM: true });
		const [head, tail] = [new Uint8Array([0xf0, 0xd2]), new Uint8Array([0xc9])];
		console.log(
			decoder.decode(head, { stream: true }),
			decoder.decode(tail, { stream: true }),
			JSON.stringify(decoder.decode()),
			decoder.ignoreBOM,
		);
		const stream = new TextDecoderStream("koi8-r");
		const writer = stream.writable.getWriter();
		for (const chunk of [head, tail]) writer.write(chunk);
		writer.close();
		let text = "";
		for await (const part of stream.readable) text += part;
		console.log(stream.encoding, text);
	},
};
await cases[scenario]();
