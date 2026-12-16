const text = "λϻ😀\ud83dx\ude00";
const scenario = process.env.MAL_TEST_CODE_UNIT;
switch (scenario) {
	case "indexed":
		for (let i = 0; i < text.length; i++) {
			console.log(i, text[i].length, text[i].charCodeAt(0), text.charAt(i).charCodeAt(0));
		}
		break;
	case "iteration":
		for (const character of text) {
			console.log(character.length, character.codePointAt(0));
		}
		break;
	case "collection": {
		const read = (input, index) => input[index];
		const collect = globalThis.__mal_collect_garbage ?? globalThis.gc;
		let checksum = 0;
		for (let attempt = 0; attempt < 18; attempt++) {
			const retained = read(text, 0);
			read(text, 1);
			collect();
			checksum += read(text, 1).charCodeAt(0);
			for (let index = 0; index < text.length; index++) {
				checksum += read(text, index).charCodeAt(0);
			}
			checksum += retained.charCodeAt(0);
		}
		console.log(checksum);
		break;
	}
}
