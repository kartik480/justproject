# Private Withdrawal Panel

An owner-only withdrawal ledger with sequential IDs, a private dashboard, QR display, status workflow and audit log.

## Requirements
- Node.js 18+
- MySQL 8+

## 1. Create the database
Run `database/schema.sql` in MySQL.

Create a dedicated database user and grant access only to this database, for example:

```sql
CREATE USER 'withdrawal_app'@'127.0.0.1' IDENTIFIED BY 'use-a-strong-unique-password';
GRANT SELECT, INSERT, UPDATE, DELETE ON private_withdrawals.* TO 'withdrawal_app'@'127.0.0.1';
FLUSH PRIVILEGES;
```

Adjust `DB_HOST` / MySQL user host if your MySQL setup uses `localhost`.

If your database was created before the unique payment reference was added, also run `database/migrations/001_unique_payment_reference.sql` once, as a MySQL admin user. It fails without changing anything if two withdrawals already share a reference.

## 2. Configure environment
Copy `.env.example` to `.env` and set:
- a random `SESSION_SECRET` of at least 32 characters
- database credentials
- a unique owner username
- a strong owner password of at least 12 characters

Do not commit or share `.env`.

## 3. Install and run
```bash
npm install
npm start
```
Open `http://127.0.0.1:3000`.

The first startup creates the owner account using `OWNER_USERNAME` and `OWNER_PASSWORD`. If the owner already exists, changing those values in `.env` does not reset the password.

## Tests
`npm test` creates a temporary database, runs the app against it and deletes it afterwards. It never uses `private_withdrawals`. It connects as `root` with no password (the XAMPP default); set `TEST_DB_USER` and `TEST_DB_PASSWORD` to change that.

## Features
- Owner-only login; no public registration
- Login rate limiting and HTTP-only session cookie
- Automatic `WD-000001` style display reference from the database auto-increment ID
- Add withdrawal tracking records
- Approve or reject; only approved records can be marked paid
- Each transaction reference can be used only once
- Requires a transaction reference before marking a record paid
- Dashboard, search, filters, recent records and audit log
- Uploaded QR image displayed from `private/withdrawal-qr.webp`

## Important behavior
This is a tracking and administration panel. It does **not** initiate UPI transfers or verify bank settlement automatically. Scan the QR in your UPI app, independently verify the payee name and UPI ID shown by the payment app, and only mark a record as paid after confirming the transaction in your bank/UPI history.

The QR image is stored outside the public web folder and is served only through an authenticated route.

## Production deployment checklist
- Put the app behind HTTPS and a reverse proxy.
- Set `NODE_ENV=production`.
- Bind it only to a private interface or VPN; do not expose it publicly without a deliberate access plan.
- Use firewall rules and database network restrictions.
- Back up MySQL securely.
- Use a process manager and rotate logs.
- For a multi-process deployment, replace the in-memory session store with a shared persistent session store.
- Add CSRF protection before enabling cookie-authenticated cross-site access.
