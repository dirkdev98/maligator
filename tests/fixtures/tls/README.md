# TLS fixtures

`forged-name-*.pem` and `forged-san-*.pem` are self-signed P-256 certificates whose names hold
bytes certificate tooling refuses to write: a UTF8String CN with embedded NUL bytes, BMPString,
T61String and UniversalString attributes, and subject alternative names containing `, DNS:`,
quotes, non-ASCII bytes, an IPv6 and a malformed IP address. `make-forged-certs.mjs` builds
their DER by hand and signs it with `node:crypto`; run it with Node to regenerate them, then
update the copies embedded in `tests/local/node-tls-server.mjs` and
`tests/local/node-crypto-asymmetric.mjs`.

`pfx-*.p12` are PKCS#12 files whose passphrase is `correct horse`. The client files hold a
`CN=client.example.test` certificate signed by `pfx-client-ca-cert.pem`, with that CA as its
chain, in OpenSSL 3's default encryption, in 3DES, and in the RC2 that `-legacy` and macOS
Keychain exports use and Node refuses. `pfx-server.p12` holds the `localhost-server-*` credentials.
`make-pfx.sh` regenerates them with OpenSSL 3.
