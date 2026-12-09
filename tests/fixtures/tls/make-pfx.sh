#!/bin/sh
# Regenerates the pfx-* fixtures with OpenSSL 3: sh tests/fixtures/tls/make-pfx.sh
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
pass="pass:correct horse"

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7300 \
	-subj "/CN=PFX Test Client CA" -keyout "$work/ca-key.pem" -out pfx-client-ca-cert.pem
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
	-subj "/CN=client.example.test" -keyout "$work/client-key.pem" -out "$work/client.csr"
openssl x509 -req -days 7300 -set_serial 1 -in "$work/client.csr" \
	-CA pfx-client-ca-cert.pem -CAkey "$work/ca-key.pem" -out "$work/client-cert.pem"

identity() {
	openssl pkcs12 -export -passout "$pass" -in "$work/client-cert.pem" \
		-inkey "$work/client-key.pem" -certfile pfx-client-ca-cert.pem "$@"
}
# OpenSSL 3's default: PBES2 with AES-256-CBC and an HMAC-SHA256 MAC.
identity -out pfx-client.p12
# PKCS#12 PBE with 3DES and an HMAC-SHA1 MAC.
identity -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 -out pfx-client-3des.p12
# RC2-40 certificates, as macOS Keychain also exports them, which Node's OpenSSL 3
# refuses without its legacy provider.
identity -legacy -out pfx-client-legacy.p12
openssl pkcs12 -export -passout "$pass" -in localhost-server-cert.pem \
	-inkey localhost-server-key.pem -certfile localhost-cert.pem -out pfx-server.p12
