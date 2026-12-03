#!/bin/sh
set -eu

PASTE_IMAGE=${1:?Usage: sh scripts/verify-docker.sh IMAGE [PREVIOUS_IMAGE]}
PASTE_PREVIOUS_IMAGE=${2:-}
PASTE_TEST_NAME="paste-docker-test-$(date +%s)-$$"
PASTE_TEST_VOLUME="$PASTE_TEST_NAME-data"

cleanup() {
    result=$?
    trap - EXIT
    if [ "$result" -ne 0 ]; then
        docker logs "$PASTE_TEST_NAME" || echo "Could not read logs for $PASTE_TEST_NAME; continuing cleanup" >&2
    fi
    if docker container inspect "$PASTE_TEST_NAME" > /dev/null 2>&1; then
        if ! docker rm --force "$PASTE_TEST_NAME" > /dev/null; then
            if [ "$result" -eq 0 ]; then result=1; fi
        fi
    fi
    if ! docker volume rm "$PASTE_TEST_VOLUME" > /dev/null; then
        if [ "$result" -eq 0 ]; then result=1; fi
    fi
    exit "$result"
}
docker image inspect "$PASTE_IMAGE" > /dev/null
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker volume create "$PASTE_TEST_VOLUME" > /dev/null
start_image() {
    docker create --name "$PASTE_TEST_NAME" --network none \
        --mount "type=volume,source=$PASTE_TEST_VOLUME,target=/app/data" \
        --env "ADMIN_PASSWORD_HASH=$PASTE_ADMIN_HASH" \
        "$1" > /dev/null
    docker start "$PASTE_TEST_NAME" > /dev/null
}

reject_credentials() {
    status=0
    docker run --rm --network none --env "$1" \
        "$PASTE_IMAGE" node -e 'process.exit(99)' || status=$?
    if [ "$status" -ne 1 ]; then
        echo "Invalid admin credentials were not rejected before application startup" >&2
        exit 1
    fi
}
reject_credentials ADMIN_PASSWORD=your-admin-password
reject_credentials ADMIN_PASSWORD_HASH=not-a-bcrypt-hash
PASTE_EXAMPLE_HASH=$(docker run --rm --network none --entrypoint node "$PASTE_IMAGE" -e 'console.log(require("bcryptjs").hashSync("your-admin-password", 4))')
reject_credentials "ADMIN_PASSWORD_HASH=$PASTE_EXAMPLE_HASH"
# Keep the signing credentials stable so replacement checks can distinguish live and revoked sessions.
PASTE_ADMIN_HASH=$(docker run --rm --network none --entrypoint node "$PASTE_IMAGE" -e 'console.log(require("bcryptjs").hashSync("docker-smoke-admin-password", 4))')

if [ -n "$PASTE_PREVIOUS_IMAGE" ]; then
    docker image inspect "$PASTE_PREVIOUS_IMAGE" > /dev/null
    start_image "$PASTE_PREVIOUS_IMAGE"
    phases="initial upgraded restarted"
else
    start_image "$PASTE_IMAGE"
    phases="initial restarted"
fi

for phase in $phases; do
    if [ "$phase" = upgraded ] || [ "$phase" = restarted ]; then
        docker stop --time 10 "$PASTE_TEST_NAME" > /dev/null
        docker rm "$PASTE_TEST_NAME" > /dev/null
        # The old entrypoint saved root-owned 0600 secrets and could leave root-owned SQLite files.
        docker run --rm --network none --entrypoint sh \
            --mount "type=volume,source=$PASTE_TEST_VOLUME,target=/app/data" \
            "$PASTE_IMAGE" -c 'set -e; for file in .secrets paste.db paste.db-wal paste.db-shm; do if [ -f "/app/data/$file" ]; then chown 0:0 "/app/data/$file"; chmod 600 "/app/data/$file"; fi; done'
        start_image "$PASTE_IMAGE"
    fi
    attempts=0
    until docker exec "$PASTE_TEST_NAME" node -e \
        'fetch("http://127.0.0.1:3000/",{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'; do
        attempts=$((attempts + 1))
        if [ "$attempts" -ge 30 ]; then
            echo "Application did not become ready" >&2
            exit 1
        fi
        sleep 1
    done

    docker exec --interactive "$PASTE_TEST_NAME" node - "$phase" "$PASTE_PREVIOUS_IMAGE" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const { createHash } = require('node:crypto');
const phase = process.argv[2];
const legacyInitial = phase === 'initial' && Boolean(process.argv[3]);
const origin = 'http://127.0.0.1:3000';
const content = 'Docker cold-start regression\n文件与文本\n';
const password = 'docker-smoke-share-password';
const statePath = '/app/data/.docker-smoke-state.json';
const secretsDigest = () => createHash('sha256').update(fs.readFileSync('/app/data/.secrets')).digest('hex');

async function json(response, status) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(body.success, true);
  return body.data;
}
function post(path, body, cookie) {
  return fetch(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
}
async function read(state, remaining) {
  const textResponse = await post(`/api/pastes/${state.textId}/verify`, { password });
  if (!legacyInitial) assert.equal(textResponse.headers.get('cache-control'), 'no-store');
  const text = await json(textResponse, 200);
  assert.equal(text.content, content);
  assert.equal(text.remainingViews, remaining);
  const file = await post(`/api/files/${state.fileId}/download`, { password });
  assert.equal(file.status, 200);
  if (!legacyInitial) assert.equal(file.headers.get('cache-control'), 'no-store');
  assert.equal(file.headers.get('x-downloads-remaining'), String(remaining));
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(content));
}
async function login() {
  const response = await post('/api/admin/login', { password: 'docker-smoke-admin-password' });
  await json(response, 200);
  const header = response.headers.get('set-cookie');
  const cookie = header?.match(/(?:^|,\s*)(admin_session=[^;]+)/)?.[1];
  assert.ok(cookie, 'login did not set an admin session');
  for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=604800']) {
    assert.ok(header.toLowerCase().includes(attribute.toLowerCase()), `missing cookie attribute ${attribute}`);
  }
  return cookie;
}
async function session(cookie, allowed) {
  const headers = { Cookie: cookie };
  const response = await fetch(origin + '/api/admin/stats', { headers, signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, allowed ? 200 : 401, 'admin API session status');
  await response.arrayBuffer();
  const page = await fetch(origin + '/admin', { headers, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  assert.equal(page.status, allowed ? 200 : 307, 'admin page session status');
  if (!allowed) assert.equal(new URL(page.headers.get('location'), origin).pathname, '/admin/login');
  await page.arrayBuffer();
}

(async () => {
  if (phase !== 'initial') {
    const previous = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(secretsDigest(), previous.secretsDigest, 'persisted key bytes changed');
    await read(previous, 1);
    if (previous.legacySession) await session(previous.legacySession, false);
    if (previous.activeSession) {
      await session(previous.activeSession, true);
      await session(previous.revokedSession, false);
    }
  }
  const text = await json(await post('/api/pastes', {
    content, password, expiresIn: 1440, burnAfterRead: 3,
  }), 201);
  const form = new FormData();
  form.append('file', new Blob([content]), 'docker-smoke.txt');
  form.append('password', password);
  form.append('expiresIn', '1440');
  form.append('downloadLimit', '3');
  const file = await json(await fetch(origin + '/api/files', {
    method: 'POST', body: form, signal: AbortSignal.timeout(10000),
  }), 201);
  const state = { textId: text.id, fileId: file.id, secretsDigest: secretsDigest() };
  await read(state, 2);
  if (legacyInitial) {
    state.legacySession = await login();
    await session(state.legacySession, true);
  } else {
    const missing = await post('/api/files/docker-smoke-missing/download', {});
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    await missing.arrayBuffer();
    state.revokedSession = await login();
    state.activeSession = await login();
    await session(state.revokedSession, true);
    await json(await post('/api/admin/logout', {}, state.revokedSession), 200);
    await session(state.revokedSession, false);
    await session(state.activeSession, true);
  }
  if (phase !== 'restarted') fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
  for (const name of ['.secrets', 'paste.db', 'paste.db-wal', 'paste.db-shm']) {
    const path = `/app/data/${name}`;
    if (fs.existsSync(path) && !legacyInitial) assert.equal(fs.statSync(path).uid, 1001, `${name} owner`);
  }
  const database = new Database('/app/data/paste.db', { readonly: true });
  assert.equal(database.pragma('integrity_check', { simple: true }), 'ok');
  database.close();
  console.log(`${phase}: text/file creation, password, decrypt, counts, key bytes, ownership and admin sessions${legacyInitial ? '' : ', revocation and cache headers'} passed`);
})().catch((error) => { console.error(error); process.exit(1); });
NODE
done
