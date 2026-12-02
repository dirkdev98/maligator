for (const tag of ["en", "en-GB", "en-US-u-rg-gbzzzz", "fr-CA", "en-US-u-hc-h24"]) {
	const locale = new Intl.Locale(tag);
	const cycles = locale.getHourCycles();
	cycles.pop();
	console.log(tag, locale.getHourCycles().join());
}
