import { S3Client, ListBucketsCommand } from "@aws-sdk/client-s3";
const c = new S3Client({
	region: "eu-west-1",
	endpoint: "http://127.0.0.1:1",
	maxAttempts: 1,
	credentials: { accessKeyId: "a", secretAccessKey: "b" },
});
try {
	await c.send(new ListBucketsCommand({}));
} catch (e) {
	console.log(e.code);
}
