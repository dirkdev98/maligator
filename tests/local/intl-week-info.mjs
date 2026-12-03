for (const [tag, options] of [
	["en"],
	["eo"],
	["fa"],
	["en-IN"],
	["en-u-sd-inka"],
	["fa-JP-u-sd-inka"],
	["fa-JP-u-rg-afzzzz-sd-inka"],
	["en-US-u-rg-zzzzzz"],
	["en-AF-u-rg-aqzzzz"],
	["en-u-ca-iso8601"],
	["en-u-ca-iso8601-rg-uszzzz"],
	["en-AF-u-fw-sun"],
	["en-US", { firstDayOfWeek: 2 }],
]) {
	const locale = new Intl.Locale(tag, options);
	const first = locale.getWeekInfo();
	first.firstDay = 0;
	first.weekend.length = 0;
	console.log(JSON.stringify([locale.toString(), locale.getWeekInfo()]));
}
