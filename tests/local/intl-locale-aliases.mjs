for (const tags of [
	["en-u-ms-imperial-ks-primary", "en-u-ks-level1-ms-uksystem"],
	["en-u-ks-tertiary", "en-u-ks-level3"],
	["en-u-tz-cnckg", "en-u-tz-cnsha"],
	["en-u-tz-eire", "en-u-tz-iedub"],
	["en-u-tz-est", "en-u-tz-papty"],
	["en-t-iw-m0-names", "en-t-he-m0-prprname"],
	["en-t-d0-name", "en-t-d0-charname"],
	["en-t-m0-true", "en-u-zz-imperial", "en-u-ks-primary-extra"],
]) {
	console.log(JSON.stringify(Intl.getCanonicalLocales(tags)));
}
