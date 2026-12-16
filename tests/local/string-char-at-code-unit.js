function unit(receiver, position) {
	return receiver.charAt(position).charCodeAt(0);
}

switch (process.env.MAL_TEST_CHAR_AT_CODE_UNIT) {
	case "bmp":
		console.log(unit("aλ", 1));
		break;
	case "surrogate":
		console.log(unit("𐐷", 1));
		break;
	case "past-end":
		console.log(Number.isNaN(unit("λ", 1)));
		break;
	case "negative":
		console.log(Number.isNaN(unit("λ", -1)));
		break;
	case "fraction":
		console.log(unit("aλ", 1.75));
		break;
	case "undefined-index":
		console.log(unit("λ", undefined));
		break;
	case "index-conversion": {
		const index = {
			valueOf() {
				console.log("index");
				return 1;
			},
		};
		console.log(unit("aλ", index));
		break;
	}
	case "receiver-conversion": {
		const receiver = {
			charAt: String.prototype.charAt,
			toString() {
				console.log("receiver");
				return "λ";
			},
		};
		console.log(unit(receiver, 0));
		break;
	}
	case "null":
	case "undefined-receiver": {
		const receiver = process.env.MAL_TEST_CHAR_AT_CODE_UNIT === "null" ? null : undefined;
		try {
			unit(receiver, 0);
		} catch (error) {
			console.log(error.name);
		}
		break;
	}
	case "patch-char-at":
		String.prototype.charAt = () => "Z";
		console.log(unit("λ", 0));
		break;
	case "patch-char-code-at":
		String.prototype.charCodeAt = function () {
			return this.length + 100;
		};
		console.log(unit("λ", 0));
		break;
	case "patch-during-conversion":
		console.log(
			unit("λ", {
				valueOf() {
					String.prototype.charCodeAt = () => 100;
					return 0;
				},
			}),
		);
		break;
}
