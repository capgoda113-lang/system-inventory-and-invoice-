# CCROW Inventory

A small web app for tracking shop stock: ingredients, dairies, powders, packaging and anything else.
Staff record stock coming in and going out from their phone or computer, and the app flags what is
out of stock, running low or close to expiry.

- **Stock list** grouped by category, with search and filters (out of stock, low stock, expiring).
- **Dashboard tiles** with counts of items that need attention. Tap a tile to filter.
- **Stock in / used / wasted** with an optional note. Every change is written to a **history log**
  with who made it and when.
- **Add, edit and delete items** (name, category, unit, quantity, low-stock level, expiry date).
- **Backup**: export all items to a JSON file and import it again (matching items are updated).
- **Logins** with two roles. *Staff* can record stock in/out. *Admins* can also edit items,
  import backups and manage users.
- Works on phones, and follows the device's light/dark setting.

Built with Node.js, Express and PostgreSQL. It runs against [Supabase](https://supabase.com)
or any other Postgres database.

## Requirements

- Node.js 18 or newer
- A PostgreSQL database (a free Supabase project works)

## Setup

```bash
npm install
cp .env.example .env        # then edit .env
npm run db:setup            # creates the tables and the admin account
npm run db:seed             # optional: loads the starting stock list (50 items)
npm start
```

Open <http://localhost:3000> and sign in with the `ADMIN_USERNAME` / `ADMIN_PASSWORD` from `.env`.
Change the password from the **Password** button after your first login, and add staff accounts
on the **Users** tab.

### `.env` settings

| Setting | What it is |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. In Supabase: **Project Settings → Database → Connection string → URI** (use the pooler URI if your network has no IPv6). |
| `JWT_SECRET` | Long random string used to sign logins. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | The admin account that `npm run db:setup` creates or resets. |
| `PORT` | Web server port (default `3000`). |
| `EXPIRY_WARNING_DAYS` | How many days ahead to flag expiring items (default `14`). |
| `DATABASE_SSL` | Optional. `true`/`false` to force SSL; it is turned on automatically for Supabase. |

Forgot the admin password? Set a new `ADMIN_PASSWORD` in `.env` and run `npm run db:setup` again.
It never deletes data.

## Commands

| Command | Does |
| --- | --- |
| `npm start` | Runs the app. |
| `npm run dev` | Runs the app and restarts it when files change. |
| `npm run db:setup` | Creates or upgrades the tables and creates/resets the admin account. Safe to re-run. |
| `npm run db:seed` | Adds the starting stock list from `database/seed-items.sql`. Skips items that already exist. |
| `npm run import -- backup.json` | Imports a JSON backup from the command line (same as **Import** in the app). |
| `npm test` | Runs the API tests. Needs a **throwaway** database: `TEST_DATABASE_URL=postgresql://… npm test` (the tests wipe its tables). |

## Backup file format

```json
{ "items": [ { "cat": "Dairies", "name": "Cream Cheese", "unit": "pcs", "qty": 8, "min": 5, "exp": "2027-01-31" } ] }
```

`exp` is optional (`YYYY-MM-DD`). Items are matched by category + name, ignoring upper/lower case.

## Project layout

```
server.js               Express app and REST API
db.js                   Postgres connection pool
public/                 The web app (index.html, app.js, styles.css)
database/schema.sql     Tables: users, items, stock_movements
database/seed-items.sql Starting stock list
scripts/                setup-db, seed-items, import-backup
test/api.test.js        API tests
```

## API

All endpoints except `/api/health` and `/api/auth/login` need an `Authorization: Bearer <token>` header.

| Method & path | Who | Purpose |
| --- | --- | --- |
| `GET /api/health` | anyone | Server and database status |
| `POST /api/auth/login` | anyone | `{username, password}` → `{token, user}` |
| `GET /api/auth/me` | user | Current user |
| `POST /api/auth/password` | user | `{currentPassword, newPassword}` |
| `GET /api/items` | user | All items |
| `GET /api/summary` | user | Counts for the dashboard |
| `POST /api/items/:id/adjust` | user | `{change, reason, note}`; `change` is + for stock in, − for out |
| `GET /api/movements?limit=&item_id=` | user | Stock history |
| `GET /api/export` | user | JSON backup |
| `POST /api/items`, `PUT /api/items/:id`, `DELETE /api/items/:id` | admin | Manage items |
| `POST /api/import` | admin | Import a backup |
| `GET/POST /api/users`, `DELETE /api/users/:id` | admin | Manage users |

## Deploying

Any Node host works (Render, Railway, Fly.io, a VPS). Set the same environment variables as in
`.env`, run `npm run db:setup` once, and use `npm start` as the start command.
