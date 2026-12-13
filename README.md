# NairaPay Agent – backend

Node.js 22.13 or newer. **No packages to install**: it uses only what ships with Node, including SQLite.

## Run locally
Unzip both archives into the same folder, so `nairapay-backend/` and `nairapay-frontend/` sit side by side.

    cd nairapay-backend
    npm start          # http://localhost:4000 serves the app and the API
    npm test

Without `.env` it runs in development mode: a built-in key, no email (links are printed to the log).

## Deploy on a Linux server (VPS)
1. Install Node 22+ and Caddy. Point your domain at the server.
2. Put both folders in `/opt/nairapay/`. Create the `nairapay` user, plus `data/` and `backups/` inside the backend, owned by it.
3. `cp .env.example .env`, fill it in, `chmod 600 .env` (owner: nairapay).
4. Copy `deploy/nairapay.service` to `/etc/systemd/system/`, then `systemctl enable --now nairapay`.
5. Use `deploy/Caddyfile` for HTTPS.
6. Register in the app, then: `sudo -u nairapay node scripts/user.js make-admin you@example.com`
7. Daily backup (crontab of the nairapay user), then copy the files **off the server**:

        0 2 * * * cd /opt/nairapay/nairapay-backend && /usr/bin/node scripts/backup.js

Docker alternative: `docker compose up -d --build` from this folder.
The host needs a persistent disk and an always-running process. Serverless hosting will not work for the backend.

## Restore
Stop the service, copy a backup over `data/nairapay.db`, delete `nairapay.db-wal` and `nairapay.db-shm`, start it.

## Admin commands
    node scripts/user.js make-admin|disable-2fa email
    node scripts/user.js reset-password email "new long password"

## How a payment is verified
1. The invoice locks the rate, amount, token contract, address and starting block (the database refuses later changes).
2. The server reads `Transfer` logs for the approved contract and your addresses.
3. It re-reads each transaction receipt: success, contract, recipient, amount.
4. It waits for your confirmation count, then updates the invoice.
5. Matching: a one-time pool address, or on a shared address an exact unique amount. Anything else is left for you to assign.

Only a transfer that passes these checks changes an invoice. Webhooks, the assistant and screenshots cannot.

## API
All under `/api`. Session cookie. Non-GET requests need the header `X-Requested-With: nairapay`.

| Area | Endpoints |
|---|---|
| Auth | POST auth/register, login, logout, verify-email, forgot-password, reset-password, password, mfa/setup, mfa/enable, mfa/disable; GET auth/sessions; POST auth/sessions/revoke-others |
| Account | GET me; PUT business, business/addresses, business/preferences, automations/rules |
| Invoices | GET, POST invoices; GET, PATCH invoices/:id; POST invoices/:id/cancel, send; GET invoices/export, dashboard, rates/quote; POST payment-requests |
| Payments | GET transactions, transactions/:id; POST transactions/:id/assign, scan, verification/check; GET verification, verification/:id |
| Other | GET, POST customers; GET customers/:id; GET, DELETE assistant; POST assistant/message; GET notifications, automations, integrations, analytics/overview, health |
| Admin | GET admin/overview, users, tokens, audit; POST admin/users/:id/suspend, tokens, tokens/:id/toggle |

Inbound webhook `POST /api/webhooks/blockchain`: headers `X-Timestamp` (unix seconds) and `X-Signature`
(HMAC-SHA256 of `timestamp.body` with `BLOCKCHAIN_WEBHOOK_SECRET`). It only triggers a chain re-read.
Outbound webhooks are signed the same way in `X-NairaPay-Signature` with the secret shown in Settings.

## Known limits – read before taking real money
- One server process and one SQLite file. Do not run two copies. Move to PostgreSQL before you need to scale out.
- Address ownership is not proven by a wallet signature; an address is simply locked to the first business that registers it.
- Partial payments to a shared address are matched by hand.
- Exchange rate comes from one provider (or your manual rate).
- One user per business; no team roles.
- No independent security audit has been done.
- Testnets only unless `ENABLE_MAINNET=true`. Get Nigerian legal and compliance advice before enabling it.
