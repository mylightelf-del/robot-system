#!/usr/bin/env bash
# 로컬: 서버 공개키(PEM)로 파일을 봉인해 base64 한 줄로 출력(ops.yml payload 용). 사용: scripts/seal.sh server.pub 파일
# 작은 값(≤446B)도 같은 하이브리드 형식으로 보낸다(서버 unseal 이 크기로 판별).
set -euo pipefail
pub=$1; in=$2; t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
head -c 32 /dev/urandom > "$t/key"; head -c 16 /dev/urandom > "$t/iv"; cat "$t/key" "$t/iv" > "$t/kv"
openssl pkeyutl -encrypt -pubin -inkey "$pub" -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -in "$t/kv" -out "$t/k"
openssl enc -aes-256-cbc -K "$(od -An -tx1 "$t/key" | tr -d ' \n')" -iv "$(od -An -tx1 "$t/iv" | tr -d ' \n')" -in "$in" -out "$t/d"
cat "$t/k" "$t/d" | base64 -w0
