"use strict";

const object = {};
Object.defineProperty(object, 4_294_967_294, {
	value: "large",
	writable: true,
	enumerable: true,
	configurable: true,
});
object["-2"] = "negative";

const key = Number(process.env.NUMBERED_PROPERTY_KEY) | 0;
if (process.env.NUMBERED_PROPERTY_ACTION === "read") {
	console.log(object[key], object[4_294_967_294]);
} else {
	object[key] = "changed";
	console.log(object["-2"], object[4_294_967_294]);
}
