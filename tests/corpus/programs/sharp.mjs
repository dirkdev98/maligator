import sharp from "sharp";
console.log(
	(
		await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } })
			.png()
			.toBuffer()
	).length > 10,
);
