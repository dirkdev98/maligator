const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" });
const amount = new Intl.NumberFormat("en-GB", { style: "currency", currency: "EUR" });
console.log(date.format(new Date(0)), amount.format(1234.5));
