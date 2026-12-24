import n from "nodemailer";
const t = n.createTransport({ jsonTransport: true });
const i = await t.sendMail({
	from: "a@example.com",
	to: "b@example.com",
	subject: "s",
	text: "t",
	messageId: "<x@example.com>",
});
console.log(JSON.parse(i.message).subject);
