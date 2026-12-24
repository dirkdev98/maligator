import iconv from "iconv-lite";
console.log(
	iconv.encode("héllo", "win1252"),
	iconv.decode(Buffer.from([0x93, 0xfa]), "shift_jis"),
);
