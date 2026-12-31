module.exports = new Uint16Array(
	"abcdefghijklmnopqrstuvwxyz😀éß日本語\0"
		.split("")
		.map((character) => character.charCodeAt(0)),
);
