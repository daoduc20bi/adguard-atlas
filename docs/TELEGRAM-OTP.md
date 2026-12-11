# Telegram OTP deployment

Live mode requires Telegram OTP. There is no username/password login.

## 1. Create the bot and secrets

Create a bot with Telegram's BotFather. Users must open the bot and press **Start** once before Telegram permits the bot to message them.

On the Docker host, create secret files (do not commit this directory):

```sh
mkdir -p secrets
umask 077
openssl rand -hex 32 > secrets/auth_pepper
openssl rand -hex 32 > secrets/telegram_webhook_secret
# Paste the BotFather token into this file without surrounding quotes.
read -rsp 'Telegram bot token: ' BOT_TOKEN; printf '%s' "$BOT_TOKEN" > secrets/telegram_bot_token; unset BOT_TOKEN
```

Add your numeric Telegram user ID to `ADMIN_TELEGRAM_IDS` in `docker-compose.yml`. Do not use your @username. Bootstrap admin identities are inserted when the service starts.

The secret files must be readable by the container's non-root user. For a rootful Docker host, set ownership and restrictive permissions after creating them:

```sh
chown 10001:10001 secrets/*
chmod 0400 secrets/*
```

The Docker Compose file secrets are mounted read-only.

## 2. Configure both AdGuard Home instances

Set `ADGUARD_1_URL`, `ADGUARD_1_USER` and `ADGUARD_1_PASSWORD_FILE` for the first instance. For the second, add:

```yaml
ADGUARD_2_URL: "https://your-second-agh.example"
ADGUARD_2_USER: "atlas"
ADGUARD_2_PASSWORD_FILE: /run/secrets/adguard_2_password
ADGUARD_2_NAME: "secondary"
```

Also add `adguard_2_password` to the service's `secrets:` list and define its file under the top-level `secrets:` section. The instance name is part of every client ACL mapping and must remain stable.

Set `HOME_LAT` and `HOME_LON` to the map's origin. Compose binds Atlas to `127.0.0.1:8080`; keep it behind HTTPS Nginx. Set `TRUST_PROXY_HEADERS=true` only when Nginx is the sole path to Atlas and overwrites (does not append) `X-Real-IP` and `X-Forwarded-Proto`. This controls both client-IP rate limiting and the Secure cookie flag. Never enable it if clients can connect directly to Atlas.

## 3. Register the Telegram webhook

Deploy behind HTTPS first, then register the webhook using the exact secret stored in `secrets/telegram_webhook_secret`. For example, run this from a shell where `BOT_TOKEN` and `WEBHOOK_SECRET` are loaded from your secret manager:

```sh
curl -fsS "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=https://atlas.example.com/telegram/webhook" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}"
```

The endpoint validates Telegram's `X-Telegram-Bot-Api-Secret-Token` header. Never publish the bot token or webhook secret.

## 4. Start and sign in

```sh
docker compose build adguard-atlas
docker compose up -d adguard-atlas
```

An enabled user sends `/otp` to the bot, enters the eight-digit code on the Atlas sign-in screen, and receives a 15-minute session. Codes are single-use and expire after 15 minutes. Sessions are not silently renewed.

## 5. Admin API

All endpoints below require an active admin OTP session (HttpOnly cookie):

- `GET /api/admin/users`
- `POST /api/admin/users` — JSON: `{"telegramId":"123456789","role":"user"}`
- `POST /api/admin/users/disable` — JSON: `{"telegramId":"123456789"}`
- `GET /api/admin/acl`
- `POST /api/admin/acl` — JSON: `{"viewerId":"11111","subjectId":"22222","allowed":true}`
- `GET /api/admin/clients`
- `POST /api/admin/clients` — JSON: `{"subjectId":"22222","instance":"primary","clientId":"pdns","allowed":true}`
- `GET /api/admin/audit`
- `GET /api/admin/live-feed`
- `POST /api/admin/live-feed` — JSON: `{"enabled":false}`

The ACL grant means the viewer Telegram ID may see the target Telegram ID's mapped clients. Client mappings are scoped by AdGuard Home instance name and accept the client's configured name/ID or source address.

## Privacy behavior

- No AdGuard Home Query Log polling occurs at startup or for unauthenticated visitors.
- Polling starts only while at least one authenticated SSE viewer is connected.
- Each SSE connection is filtered on the server. Admin sees all clients from both configured instances; a regular user sees the four public Client IDs (`pdns`, `pdns-non`, `pdns-yt`, `pdns-child`) plus mapped clients of Telegram identities granted to them.
- Public visitors see only the four-ID allowlist (`pdns`, `pdns-non`, `pdns-yt`, `pdns-child`) and aggregate counts mapped from AGH `/control/stats` plus `/control/clients`. The server returns only those four IDs and counts; domain aggregates and other client IDs are not exposed. This is not Query Log polling.
- The Admin Console provides basic user, ACL, client mapping, audit and global Live Feed controls.
- When the final authenticated stream closes or expires, polling stops and the in-memory event window is cleared.
- SQLite stores Telegram identities, ACL, OTP/session hashes and audit metadata only. DNS domains and query events are not written to SQLite or application logs.

AdGuard Home may still retain its own Query Log according to each instance's configuration. Stopping Atlas polling does not disable logging inside AdGuard Home.

## Current implementation status

This remains a work-in-progress branch. The public view uses aggregate-only client counts (not query events), and the Admin Console is a basic first implementation. Typecheck, lint, tests, build and end-to-end security review have not yet been verified successfully. Do not deploy to a public endpoint until the draft pull request's checks pass.
