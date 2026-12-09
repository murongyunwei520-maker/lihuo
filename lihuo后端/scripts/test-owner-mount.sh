#!/usr/bin/env bash
set -euo pipefail

backend=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
project="movra-owner-${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"
cd "$fixture"
cp -r "$backend"/{Dockerfile,package.json,package-lock.json,src,.dockerignore,docker-compose.yml,docker-compose.owner.yml} .
touch .env.docker
export MOVRA_OWNER_FILE="$fixture/owners.json"
printf 'services:\n  api:\n    image: %s:fixture\n' "$project" > fixture-image.yml
compose=(docker compose -p "$project" -f docker-compose.yml -f docker-compose.owner.yml -f fixture-image.yml)
container="$project-api"
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  "${compose[@]}" down -v >/dev/null
  docker image rm "$project:fixture" >/dev/null 2>&1 || true
  rm -rf -- "$fixture"
}
trap cleanup EXIT

write_directory() {
  printf '{"version":1,"administrators":[{"userId":1,"personId":"admin"}],"owners":[{"issuer":"fixture","subject":"owner","personId":"other","credentialId":"%s","publicKey":"Ag"}]}\n' "$1" > owners.next
  chmod 0444 owners.next
  mv owners.next "$MOVRA_OWNER_FILE"
}
start_api_user() {
  "${compose[@]}" run -d --no-deps --name "$container" api sleep infinity >/dev/null
  test "$(docker exec "$container" id -un)" = lihuo
  test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/run/movra/owners.json"}}{{.Type}}:{{.RW}}{{end}}{{end}}' "$container")" = bind:false
}
verify_owner() {
  docker exec -i "$container" node --experimental-strip-types --input-type=module - "$1" "$2" <<'JS'
import assert from "node:assert/strict";
import { writeFile, rename, unlink } from "node:fs/promises";
import { recoveryApprover } from "./src/core/platform-owner.ts";
const path = process.env.LIHUO_PLATFORM_OWNER_DIRECTORY;
const [current, retired] = process.argv.slice(2);
assert.equal((await recoveryApprover(path, 1, 1, current)).subject, "owner");
await assert.rejects(recoveryApprover(path, 1, 1, retired), /需要独立的平台 Owner/);
await writeFile("/tmp/owner-replacement.json", "{}");
const denied = error => ["EACCES", "EROFS", "EBUSY", "EPERM", "EXDEV"].includes(error.code);
await assert.rejects(writeFile(path, "{}"), denied);
await assert.rejects(rename("/tmp/owner-replacement.json", path), denied);
await assert.rejects(unlink(path), denied);
assert.equal((await recoveryApprover(path, 1, 1, current)).credentialId, current);
JS
}

write_directory AQ
"${compose[@]}" build api
start_api_user
verify_owner AQ Aw
write_directory Aw
# A file bind mount pins the original inode. Recreate the container after atomic host rotation.
verify_owner AQ Aw
docker rm -f "$container" >/dev/null
start_api_user
verify_owner Aw AQ
echo "PASS: non-root API read-only mount, denied mutation, and atomic rotation with recreation"
