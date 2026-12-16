# Runbook: KB service deploy (`kb.swcstudio.space`)

Public OpenDeepWiki instance built from the vendored source in `kb/`: a C#
API plus a Next.js web app, run with Docker Compose behind nginx. It
generates per-repository wiki catalogs that the TypeScript side mirrors
with `ultrathink-kb sync` (see `src/kb/lifecycle.ts`). This runbook covers
first deploy, repo ingestion, backup, rollback and disk watch. The TS sync
daemon has its own runbook (`docs/ops/runbook-kb.md`); the two services
share no state and no env file.

Files in this bundle:

| File | Purpose |
| --- | --- |
| `deploy/kb/compose.override.yaml` | Production override layered on `kb/compose.yaml` |
| `deploy/kb/kb.env.example` | Template for `/etc/ultrathink/kb-app.env` (placeholders only) |
| `deploy/nginx-kb.swcstudio.space.conf` | Public vhost, installed under `/etc/nginx/sites-available/` |
| `docs/ops/runbook-kb-deploy.md` | This runbook |

Standing facts (from the override):

- Compose project `ultrathink-kb`; containers `ultrathink-kb-api` and
  `ultrathink-kb-web`. The upstream docs site stays parked behind the
  `docs` profile.
- Images are built on the host from `kb/` and tagged
  `ultrathink-kb/*:0.0.0-local` with `pull_policy: never`. The prebuilt
  third-party images named in `kb/compose.yaml` are never pulled.
- Ports bind loopback only: API `127.0.0.1:18081`, web `127.0.0.1:8090`.
  nginx is the only public entry point.
- All service state sits in the named volume `ultrathink-kb-data`:
  `/data/db` (sqlite), `/data/repositories` (clones),
  `/data/graphify-artifacts`, `/data/logs` (app error logs).
- Commands below assume an operator shell that can run docker (root or
  docker group) and sudo for system paths. Run Compose commands from the
  repository checkout root.

Set this shell variable once per session; every Compose command below
uses it:

```sh
COMPOSE="docker compose -p ultrathink-kb --env-file /etc/ultrathink/kb-app.env -f kb/compose.yaml -f deploy/kb/compose.override.yaml"
```

If a local muse adapter override exists (section 2), append its `-f` flag
after the bundle override.

## 1. Prerequisites and stop conditions

1. **DNS (owner only).** `kb.swcstudio.space` does not resolve yet. The
   owner creates the record pointing at this host (the address the sibling
   vhosts listen on). Decide at the same time whether the record is
   Cloudflare-proxied: if proxied, set Cloudflare SSL to Full (strict).
   Do not continue to section 6 until both checks pass:

   ```sh
   dig +short kb.swcstudio.space
   dig +short @1.1.1.1 kb.swcstudio.space
   ```

2. **Compose version.** The override uses the `!override` merge tag:

   ```sh
   docker compose version   # need 2.24 or later
   ```

3. **Disk.** The host had about 39G free when this bundle was written.
   Recheck; the .NET SDK and Node build layers plus five repository
   clones need several GB of headroom:

   ```sh
   df -h / /var/lib/docker
   docker system df
   ```

4. **Ports free:**

   ```sh
   ss -ltn '( sport = :8090 or sport = :8091 or sport = :18081 )'
   ```

5. **Checkout.** A clean checkout of this repository at the deploy
   commit, including the vendored `kb/` tree.

## 2. Choose the model path before first start

Model settings seed into the database on first start
(`AiConfigurationMigrationService` reads the `WIKI_*` and `CHAT_*` env
values and writes provider rows). Pick the path first; changing env
values later does not rewrite seeded providers, and later changes belong
in the admin settings screens.

### What the app supports (verified in the vendored code)

- Request types: `OpenAI`, `OpenAIResponses`, `AzureOpenAI`,
  `Anthropic`, `DeepSeekOpenAI`, `MuseCode`
  (`kb/src/OpenDeepWiki/Agents/AgentFactory.cs`).
- `MuseCode` is real Muse subscription support: it spawns the local
  `muse` CLI once per model call (`muse exec`, preset `empty`,
  300 s default timeout), translates tool calls through a JSON envelope,
  and never reads an API key (`Agents/MuseCodeChatClient.cs`). The
  catalog, content and chat providers can each use it through
  `WIKI_CATALOG_REQUEST_TYPE`, `WIKI_CONTENT_REQUEST_TYPE` and
  `CHAT_REQUEST_TYPE`; catalog and content take a model id from
  `WIKI_CATALOG_MODEL` and `WIKI_CONTENT_MODEL`. There is no chat model
  env variable; the chat model is set in the admin settings.
- Graphify code-graph generation cannot use `MuseCode`: its provider
  binding is fixed to OpenAI type in the migration code. It stays off on
  the muse path (all `GRAPHIFY_*` values blank). Wiki generation does not
  depend on it.

### The gap

The API image (`kb/src/OpenDeepWiki/Dockerfile`) is the ASP.NET runtime
plus Python tooling. It contains no `muse` binary and no login session,
and the base compose file mounts neither. As shipped in this bundle, the
containers therefore cannot reach the owner's Muse subscription.
With `MuseCode` selected and no adapter, catalog generation, content
generation and chat fail with a `muse CLI was not found` error while
browsing already generated pages still works. Nothing in the bundle
pretends otherwise; pick one adapter below, or fall back to an
OpenAI-compatible HTTP endpoint by setting every `*_REQUEST_TYPE` to
`OpenAI` with matching endpoint and key values.

### Adapter option A (smallest): binary mount plus dedicated profile volume

Reuse the tested in-process client; give the API container its own muse
installation and login. Keep this glue out of git, because binary paths
are host facts: write it as `/etc/ultrathink/compose.kb-muse.yaml` and
append `-f /etc/ultrathink/compose.kb-muse.yaml` to `COMPOSE`.

1. Check the host binary can run on the image's Debian userland:

   ```sh
   command -v muse
   file "$(command -v muse)"
   ldd "$(command -v muse)" || true
   ```

   A static or self-contained binary is the easy case. A binary linked
   against newer host libraries than the ASP.NET image carries will not
   start; use option B or C instead of copying host libraries in.
2. Write the local override: mount the binary read-only at
   `/usr/local/bin/muse`, mount a new named volume (for example
   `ultrathink-kb-muse-profile`) at `/home/kb-muse`, and set
   `HOME=/home/kb-muse` and `MUSE_BIN=/usr/local/bin/muse` for the
   `opendeepwiki` service. Never mount the owner's personal home
   directory or the host Docker socket.
3. After the section 4 build, create the profile volume and set its
   ownership to the API user (uid 1654, verified in section 4) with a
   throwaway `docker run`, for the capability reason given at the volume
   prep step in section 4. Then log in once as that user:

   ```sh
   docker volume create ultrathink-kb-muse-profile
   docker run --rm --user 0:0 -v ultrathink-kb-muse-profile:/home/kb-muse --entrypoint chown ultrathink-kb/opendeepwiki:0.0.0-local 1654:1654 /home/kb-muse
   $COMPOSE run --rm --entrypoint muse opendeepwiki login
   $COMPOSE run --rm --entrypoint muse opendeepwiki exec --help
   ```

   Confirm the login wrote its session files inside the profile volume
   (`find /home/kb-muse` in a one-off shell). If the CLI writes under
   XDG directories instead, set `XDG_CONFIG_HOME` and `XDG_DATA_HOME`
   into the profile volume in the local override and log in again.
4. Accept the residual risk in writing on the change ticket: any code
   execution inside the API container can spend the subscription behind
   that login. The profile volume mounts only into the API container,
   never into the web container.

### Adapter option B: OpenAI-compatible shim on the host

A small host service under a dedicated user (which ran `muse login`)
that accepts OpenAI-shaped chat requests and forwards them to
`muse exec`. Larger than option A: the app drives the OpenAI path with
streaming and native tool calls, so the shim must translate streaming
chunks and tool-call envelopes both ways. That translation is the bulk
of `MuseCodeChatClient.cs` (about 850 lines); the shim reimplements it
outside the app. Bind the shim to the Docker gateway address only (the
host address containers reach as `host.docker.internal`; read it from
`docker network inspect` on the project network), never to all
interfaces, and require a local bearer token stored in `kb-app.env` as
the `*_API_KEY` values. Then set every `*_REQUEST_TYPE` to `OpenAI` and
every `*_ENDPOINT` to `http://host.docker.internal:<port>/v1`.

### Adapter option C: hosted OpenAI-compatible endpoint

Configuration only: set the three request types to `OpenAI`, endpoints
to the provider base URL, keys in `kb-app.env`, models to provider model
ids. This spends API credit instead of the subscription, so it needs an
owner decision, not an operator shortcut.

### Embeddings (TEI)

The vendored app has no embedding configuration anywhere: no variable in
`kb/.env.example` or `kb/compose.yaml`, no section in
`appsettings.json`, no embedding client in the C# code. There is nothing
to point at the local TEI service (`http://127.0.0.1:8080/v1/embeddings`,
`BAAI/bge-small-en-v1.5`), and no placeholder in `kb.env.example` is read
by the app for this. TEI feeds the TypeScript unified index on the host
through `/etc/ultrathink/kb.env` for `kb-daemon`
(`ULTRATHINK_SUBSTRATE_EMBED_URL`, `ULTRATHINK_SUBSTRATE_EMBED_MODEL`,
see `docs/ops/runbook-kb.md`). If wiki semantic search inside the C# app
is ever wanted, it is an upstream feature request, not a deploy setting.

## 3. Environment file

```sh
sudo install -m 0755 -d /etc/ultrathink
( umask 077; sudo cp deploy/kb/kb.env.example /etc/ultrathink/kb-app.env )
sudoedit /etc/ultrathink/kb-app.env
openssl rand -base64 48   # paste the output as JWT_SECRET_KEY
sudo chmod 0600 /etc/ultrathink/kb-app.env
grep -n 'replace-with' /etc/ultrathink/kb-app.env   # must print nothing
```

Checklist inside the file: `JWT_SECRET_KEY` replaced; model path from
section 2 filled consistently across chat, catalog and content; model
ids match names on the subscription (the template carries the example id
from `kb/.env.example`); `WIKI_LANGUAGES=en`; Google pair blank;
Graphify block blank.

## 4. Build and prepare the volume

Render the merged config first. The render is fully interpolated, so it
contains the plaintext values from `/etc/ultrathink/kb-app.env`,
`JWT_SECRET_KEY` included. Write it only into a `mktemp` file (mode
0600), run the checks against it, and destroy it in the same step. Never
redirect `config` output to a fixed path under `/tmp` or keep the render
around for later reading; rerun this block instead.

```sh
(
  umask 077
  MERGED=$(mktemp /tmp/kb-merged.XXXXXX.yaml)
  $COMPOSE config > "$MERGED"
  grep -n 'aliyuncs' "$MERGED"        # must print nothing
  grep -n 'published:' -B2 -A1 "$MERGED"
  shred -u "$MERGED" 2>/dev/null || rm -f "$MERGED"
)
```

Every published port in the merged config must show host address
`127.0.0.1`. Any other result is a stop condition: the merge did not do
what the override header describes on this Compose version.

Vendored fix to preserve on any `kb/` resync: the `JWT_SECRET_KEY` entry in `kb/compose.yaml` is double-quoted locally (upstream leaves it unquoted, and the colon plus space inside its `${...:?}` message makes YAML parse that list item as a mapping, which fails the whole render); if a resync drops the quotes, reapply them before judging any other `config` output.

```sh
$COMPOSE build
df -h /
docker images 'ultrathink-kb/*'
```

Verify the API user id from the built image before trusting the
override's `1654`:

```sh
$COMPOSE run --rm --entrypoint sh opendeepwiki -c 'id; echo APP_UID=$APP_UID'
```

If the uid differs from 1654, fix `user:` and the chown below in the
same change; do not start the stack first.

Create the data volume layout once. The app creates its log directory
but not the sqlite parent directory, so this step is required, not
cosmetic:

```sh
docker run --rm --user 0:0 -v ultrathink-kb-data:/data --entrypoint sh ultrathink-kb/opendeepwiki:0.0.0-local -c 'mkdir -p /data/db /data/repositories /data/graphify-artifacts /data/logs && chown -R 1654:1654 /data'
```

This prep uses a plain throwaway `docker run`, on purpose not
`$COMPOSE run`: the long-running service drops ALL capabilities,
CAP_CHOWN included, so even uid 0 started through the service cannot
chown and the command fails with EPERM. The throwaway container runs
the same locally built image (no new image is pulled), once, with the
Docker default capability set, and `--user 0:0` because the image
default user is 1654. The volume name is the one pinned in the
override, so this is the exact volume Compose mounts at first start.
The service keeps `cap_drop: ALL`; nothing here widens it.

Record the built image IDs for later rollback
(`docker images --digests 'ultrathink-kb/*'`) in the change ticket.

## 5. First start and first-admin hardening (loopback only)

Do this before nginx serves the hostname. The database seed creates an
admin account `admin@routin.ai` with a password that sits in the
vendored source (`InitializeAdminUserAsync` in
`kb/src/OpenDeepWiki/Infrastructure/DbInitializer.cs`). Anyone who can
read the public upstream source knows it, so the seeded credential must
die before the site is reachable from the internet.

```sh
$COMPOSE up -d
$COMPOSE ps
curl -fsS http://127.0.0.1:18081/health
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/
ss -ltn '( sport = :8090 or sport = :18081 )'   # 127.0.0.1 only
```

Then, through an SSH tunnel (`ssh -L 8090:127.0.0.1:8090 <host>`) open
`http://127.0.0.1:8090/` and:

1. Log in with the seeded admin (password from the source file named
   above; it is not repeated here on purpose).
2. Create a named owner admin account with a fresh password, or change
   the seeded account's password in the user management screens. If a
   new account was created, disable or delete the seeded account.
3. Prove the seeded password is dead:

   ```sh
   curl -sS -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:18081/api/auth/login -H 'content-type: application/json' -d '{"email":"admin@routin.ai","password":"<seeded-password-from-source>"}'
   # expect a non-200 status
   ```

4. In the admin AI settings, confirm the catalog and content providers
   match the env seeding (type and model id), and set the chat model to
   the same provider. Seeded values come from section 3; this screen is
   the source of truth from now on.
5. If GitHub import will be used for private repositories, enter the
   GitHub App credentials in the admin settings (the app reads them from
   database settings; `AdminGitHubImportService`). They are not env
   values in this bundle. The seeded GitHub OAuth provider row carries
   placeholder client values; leave OAuth login off or replace them
   with a dedicated OAuth app before enabling it.
6. Registration: upstream has no off switch, so the nginx vhost refuses
   `POST /api/auth/register` with 403 (verified in section 7). The
   loopback API port still answers it directly, which is one more reason
   the loopback binding and tight VPS shell access are load-bearing.
   Accounts are created by an admin, or during a timed invite window
   using the commented swap inside the vhost.

Keep the stack loopback-only until the seeded credential check passes.

## 6. TLS and nginx

The final vhost references certificate files that do not exist yet, so
nginx cannot load it before issuance. Bootstrap with a port-80-only
server first (DNS must already resolve, section 1):

```sh
sudo install -m 0755 -d /var/www/letsencrypt
test -f /etc/letsencrypt/ssl-dhparams.pem   # created for the sibling vhosts
sudo tee /etc/nginx/sites-available/kb-bootstrap >/dev/null <<'EOF'
server {
    listen 187.77.130.10:80;
    server_name kb.swcstudio.space;
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/letsencrypt;
        default_type "text/plain";
        try_files $uri =404;
    }
    location / { return 404; }
}
EOF
sudo ln -s /etc/nginx/sites-available/kb-bootstrap /etc/nginx/sites-enabled/kb-bootstrap
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/letsencrypt -d kb.swcstudio.space
```

Certbot asks for an operator email on first use; that is an owner input.
Then swap in the real vhost:

```sh
sudo rm /etc/nginx/sites-enabled/kb-bootstrap
sudo install -m 0644 deploy/nginx-kb.swcstudio.space.conf /etc/nginx/sites-available/kb.swcstudio.space
sudo ln -s /etc/nginx/sites-available/kb.swcstudio.space /etc/nginx/sites-enabled/kb.swcstudio.space
sudo nginx -t && sudo systemctl reload nginx
curl -fsS https://kb.swcstudio.space/ -o /dev/null -w '%{http_code}\n'
```

Renewal runs through the existing certbot timer; the webroot location in
the installed vhost keeps HTTP-01 working. Check with
`sudo certbot certificates` after issuance.

## 7. Verification checklist

Run these in order; stop at the first failure.

```sh
# Reachability and headers (each security header at most once)
curl -sSI https://kb.swcstudio.space/ | grep -iE '^(HTTP|strict-transport|x-content-type|referrer|x-frame|content-security|permissions-policy)'
# HTTP redirects to HTTPS, ACME path answers from the webroot
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' http://kb.swcstudio.space/
# Registration is closed at the edge
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://kb.swcstudio.space/api/auth/register -H 'content-type: application/json' -d '{}'
# expect 403
# Case variants stay closed: upstream routing is case-insensitive, so this
# reaches the same handler unless the case-insensitive regex catches it first
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://kb.swcstudio.space/api/auth/Register -H 'content-type: application/json' -d '{}'
# expect 403; a 400 means the request fell through to the API and registration is open
# Login throttle probe, case variant: run it last, it spends your own login
# budget for up to a minute. Auth zone (10r/m burst 5) must cut in.
for i in $(seq 1 20); do curl -sS -o /dev/null -w '%{http_code} ' -X POST https://kb.swcstudio.space/api/auth/Login -H 'content-type: application/json' -d '{"email":"nobody@example.invalid","password":"wrong"}'; done; echo
# expect a short run of 400 (bad credentials) followed by 429; twenty 400s mean
# the request took the general /api/ limit and the auth throttle is bypassed
# API routing reaches the API, not the web tier (404 before any import is fine; 502/503 is not)
curl -sS -o /dev/null -w '%{http_code}\n' https://kb.swcstudio.space/api/v1/wiki/swcstudiospace/ultrathink/catalog
# Case-variant catalog read takes the same API route and read rate budget:
# status and content type must match the lowercase check above (a web-tier
# HTML 404 here means the case-insensitive wiki location is not matching)
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' https://kb.swcstudio.space/API/V1/WIKI/swcstudiospace/ultrathink/catalog
# API reference and health stay off the public site
curl -sS -o /dev/null -w '%{http_code}\n' https://kb.swcstudio.space/health
# expect 404 from the web app
$COMPOSE ps   # both services healthy
sudo tail -n 20 /var/log/nginx/kb.swcstudio.space.error.log
```

Optional outage-shape drill (proves the API and web error shapes stay
apart): with the site otherwise healthy, run `$COMPOSE stop web`, then
`curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' https://kb.swcstudio.space/`
and expect `503 text/html`. Start web again, run
`$COMPOSE stop opendeepwiki`, then the same probe against
`/api/v1/wiki/swcstudiospace/ultrathink/catalog` and expect
`503 application/json`. Start the API again and confirm both return to
their normal responses before continuing.

If a muse adapter from section 2 is in place, finish with a model smoke
test: trigger a tiny wiki generation or one chat turn in the UI and
watch `$COMPOSE logs -f opendeepwiki` for a clean muse call (no
`NotInstalled`, `NotAuthenticated` or timeout errors). If no adapter is
in place yet, record the deploy as browse-only in the change ticket.

## 8. Ingest the five target repositories

Targets: `swcstudiospace/ultrathink`, `swcstudiospace/swarm`,
`swcstudiospace/substrate`, `swcstudiospace/OmpOS`,
`swcstudiospace/realm`.

Generation is serialized (`WIKI_MAX_CONCURRENT_GENERATIONS=1`) and each
job reads repository files through model tool calls, so ingest one repo
at a time and start with `ultrathink`: its sync output is the one this
repository consumes, which makes it the cheapest end-to-end proof.

For each repository:

1. In the web UI as an admin or owner user, use the repository
   add/import flow. Public repos: submit the git URL
   `https://github.com/swcstudiospace/<name>.git`. Private repos: GitHub
   import with the GitHub App from section 5, or a ZIP archive through
   the archive import (nginx caps it at 256m; larger archives need the
   git routes).
2. Wait for generation to finish in the UI. Progress and model errors
   land in `$COMPOSE logs opendeepwiki`; a queue is normal, repeated
   muse timeouts are not (raise `MUSE_TIMEOUT_SECONDS` only with log
   evidence).
3. Confirm the TS-side contract before syncing:

   ```sh
   curl -fsS https://kb.swcstudio.space/api/v1/wiki/swcstudiospace/<name>/catalog | head -c 400
   ```

   A 404 here with a finished UI job usually means the org or repo name
   in the catalog path differs in case from the imported one; copy the
   exact org and name from the repository page URL in the UI.
4. Mirror it into a TS KB dir (from this checkout the same entry point
   is `bin/ultrathink-kb`):

   ```sh
   ultrathink-kb sync --base-url https://kb.swcstudio.space --repo swcstudiospace/<name>
   ```

   One KB dir mirrors one repository. To mirror several into one place,
   pass a distinct `--dir` per repository. Sync is atomic with
   last-known-good retention: a failed sync leaves the previous mirror
   untouched, so a rerun after a rate-limit 429 is safe.
5. Check disk after each repo (`df -h /`, section 11). Clones stay on
   the volume for incremental updates; five repos means five full
   working trees plus generated pages.

## 9. Backup and restore

State that matters: the `ultrathink-kb-data` volume, `/etc/ultrathink/kb-app.env`,
and the muse profile volume if adapter A is used. Compose and nginx
files are in git. This bundle ships no backup timer; run the backup
before every upgrade and on whatever schedule the owner sets.

Near-consistent volume backup (sqlite gets a clean close from the API
stop; the web tier can keep serving the error page meanwhile):

```sh
sudo install -m 0700 -d /var/backups/kb
$COMPOSE stop opendeepwiki
docker run --rm --user 0:0 -v ultrathink-kb-data:/data:ro -v /var/backups/kb:/backup --entrypoint tar ultrathink-kb/opendeepwiki:0.0.0-local -czf "/backup/kb-data-$(date +%F-%H%M).tgz" -C /data .
$COMPOSE start opendeepwiki
sha256sum /var/backups/kb/kb-data-*.tgz | tail -1
curl -fsS http://127.0.0.1:18081/health
```

The tarball holds password hashes, provider API keys and any GitHub App
private key saved in admin settings. Keep it mode 0600, encrypt any
off-host copy, and never commit it. Back up `kb-app.env` with the same
care through the host's existing secret backup path.

Restore:

```sh
$COMPOSE down
docker volume rm ultrathink-kb-data
docker volume create ultrathink-kb-data
docker run --rm --user 0:0 -v ultrathink-kb-data:/data -v /var/backups/kb:/backup:ro --entrypoint tar ultrathink-kb/opendeepwiki:0.0.0-local -xzf /backup/<chosen-backup>.tgz -C /data
docker run --rm --user 0:0 -v ultrathink-kb-data:/data --entrypoint sh ultrathink-kb/opendeepwiki:0.0.0-local -c 'chown -R 1654:1654 /data'
$COMPOSE up -d
curl -fsS https://kb.swcstudio.space/api/v1/wiki/swcstudiospace/ultrathink/catalog >/dev/null && echo catalog-ok
```

The tar and chown one-offs in this section use plain `docker run` with
`--user 0:0` for the same reason as the section 4 volume prep: they
must not run through the cap-dropped service, and the image default
user (1654) cannot write into the root-owned `/var/backups/kb` or a
fresh root-owned volume.

## 10. Upgrade and rollback

Upgrade (new vendored `kb/` or override change):

1. Take a volume backup (section 9). Database migrations run at API
   start and must be treated as one-way.
2. Record current image IDs.
3. Update the checkout, `$COMPOSE build`, `$COMPOSE up -d`, rerun
   section 7.

Rollback:

1. `$COMPOSE down`.
2. Retag the recorded previous image IDs back onto the
   `ultrathink-kb/*:0.0.0-local` names (`docker tag <id> <name>:0.0.0-local`).
3. Restore the pre-upgrade volume backup if the failed start ran
   migrations; when in doubt, restore it.
4. `$COMPOSE up -d`, rerun section 7.
5. nginx rollback is the two-liner in the vhost header.

## 11. Disk and resource watch

Weekly, and after each ingestion:

```sh
df -h /
docker system df
$COMPOSE exec opendeepwiki sh -c 'du -sh /data/* | sort -h'
$COMPOSE ps
```

Thresholds: act below 10G free (prune builder cache with
`docker builder prune`, which trades the next build's speed for space;
remove superseded local images by ID after a rollback window). Stop
ingesting below 5G free; a clone or a ZIP import that fills the disk
takes the sqlite file with it. Growth drivers, in order: repository
working trees under `/data/repositories` (kept for incremental updates),
generated branches and languages (held down by `WIKI_LANGUAGES=en`),
Docker build cache. Container logs are capped by the override (10m x 3
per service) and app error files keep 7 rotations on the volume.

A container that keeps exiting with code 137 is out of memory, not
crashing; check `$COMPOSE logs` for the pattern, then raise `mem_limit`
in the override through a reviewed change rather than editing the
running stack by hand.

## 12. Failure quick table

| Symptom | Likely cause | First check |
| --- | --- | --- |
| 502 or 503 from the site | container down or still starting | `$COMPOSE ps`, `$COMPOSE logs --tail 100` |
| `muse CLI was not found` in API logs | no adapter, or binary not on the container PATH | section 2; `MUSE_BIN` value in the merged config |
| muse `NotAuthenticated` | profile volume lost its login, or HOME points elsewhere | rerun the login one-off from adapter A |
| API exits on sqlite open | `/data/db` missing or wrong owner | rerun the volume prep command in section 4 |
| Chat answers arrive in one lump | a proxy in front buffers SSE | Cloudflare cache settings for `/api/v1/chat/stream`; nginx side is already unbuffered |
| 429 during `ultrathink-kb sync` | read rate zone reached on a very large catalog | rerun the sync; it is atomic. Sustained cases can sync on the host against `http://127.0.0.1:18081` with the same catalog path |
| 413 on archive import | archive over the 256m nginx cap | import by git URL or GitHub import instead |
| Generation queued for hours | one-at-a-time limit plus long muse calls | job order in the UI; `MUSE_TIMEOUT_SECONDS` against log durations |
| Certificate expiring | renewal webroot blocked or DNS moved | `sudo certbot renew --dry-run` |
| Public can read a wiki meant to be private | repository visibility set at import | flip visibility in the admin repository screens; the catalog API has no auth of its own, so visibility settings are the access control |

## 13. Audit and access notes

- Audit trail: `/var/log/nginx/kb.swcstudio.space.access.log` (auth,
  API and import requests with request ids), container logs
  (`$COMPOSE logs`), and app error files under `/data/logs` in the
  volume. Log review for auth events: search the access log for
  `POST /api/auth/`.
- Access model: wiki pages and the catalog API are public for public
  repositories; accounts control write actions (import, generation,
  admin). Registration is closed at nginx. Admin routes under
  `/api/admin/` require the Admin role inside the app.
- The loopback ports bypass every nginx control. Treat VPS shell
  accounts as KB administrators and keep them few.
- Issue tracking for this deploy: SPE-45662.

## 14. Incremental wiki regeneration enablement (Phase 192, KB-42-03)

Hitl-pending: the sequence below runs on the compose host (VPS shell =
KB admin per section 13). Code + deterministic tests ship on the branch;
live probe evidence closes SC1.

1. Backup first (section 9). The new tables
   (`WikiPageGenerationRecords`, `WikiRegenerationStates`) and the two
   nullable `IncrementalUpdateTasks` columns migrate at API start and are
   one-way.
2. Update the checkout, `$COMPOSE build`, `$COMPOSE up -d` (section 10).
   `DbInitializer` applies the additive blocks idempotently.
3. Optional tuning in `/etc/ultrathink/kb-app.env` (defaults ship on;
   template in `deploy/kb/kb.env.example`):
   `IncrementalUpdate__MaxPagesPerIncremental`,
   `IncrementalUpdate__DriftEscalationFailureThreshold`,
   `IncrementalUpdate__LedgerRetentionRuns`
   (any orphan addition runs the structural scout; there is no tolerated-count setting).
4. Rerun the section 7 checklist, then probe the new surface:
   `curl -X POST $KB/api/v1/repositories/<repoId>/branches/<branchId>/merge-ping`
   with `{"mergeSha":"<sha>","changedPaths":[{"path":"src/x.cs","status":"Modified"}]}`
   as the repository owner (or Admin) - anonymous callers get 401 by
   design; `GET $KB/api/v1/incremental-updates/<taskId>/impact` returns
   the per-page ledger.
5. Probe merge evidence (SC1): after a real merge to ultrathink main (or
   an operator merge-ping with the merge's changed paths), capture
   `GET …/impact`, the `$COMPOSE logs opendeepwiki` incremental lines,
   and the before/after catalog-hash diff
   (`curl …/api/v1/wiki/swcstudiospace/ultrathink/catalog | jq`) showing
   only affected pages changed; attach to the Phase 192 Linear row.
6. Rollback: the schema is additive - a rolled-back old image (section
   10) runs against the new database without error (extra columns/tables
   ignored). Full-regeneration remains the recovery for bad incremental
   pages: operator `POST /api/v1/repositories/regenerate` (or the admin
   / branch-full surfaces); the cleaner wipes pending incremental tasks.
7. Rollout order: ultrathink first, then the existing ingest set
   (section 8) via scheduled scan (≤60 min self-heal) until Phase 191
   ping forwarding lands - the forwarding hook is deferred because
   `src/kb/ping-consumer.ts` is not on main yet.
