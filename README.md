# Black Daisy Closet → Yoco sync

Copies products from the website into the Yoco store by itself, and keeps
the stock in Yoco the same as on the website. Nobody has to open Yoco.

## What it does

- Checks the website every 15 seconds (`POLL_SECONDS`).
- **New product on the website** → adds it in Yoco: name, price, description
  (Yoco allows 260 characters), barcode, photo, stock, and a Yoco category if
  one has the same name. If Yoco already has a product with the same name and
  price, it links to it instead of adding a second one.
- **Changed product** → updates name, price, description, photo and stock.
- **Sold on the website** → when an order is paid (Yoco confirms it, or you
  tap "Mark order paid"), the website takes the items off its stock; the bot
  then sets the same stock count in Yoco.
- **Deleted on the website** → left in Yoco unless `DELETE_IN_YOCO=true`.
- Products that were already on the website on the first run are only copied
  with `node sync.mjs --all`.
- Remembers everything in `data/state.json`, so nothing is added twice.
- Problems are retried 3 times; screenshots go to `data/errors/`, notes to `data/sync.log`.

## Login

The bot keeps its Yoco login in `data/yoco-session.json` and signs in again
by itself with `YOCO_EMAIL` / `YOCO_PASSWORD` from `.env` when Yoco logs it
out. If Yoco ever asks for a code by SMS / email, sign in once on a computer
with a screen (double-click `first-login.bat`, or `node first-login.mjs`) and
copy the new `data/yoco-session.json` to the server.

`.env` and `data/yoco-session.json` give access to your Yoco account — keep
them private (never email or upload them anywhere except your own server).

## Run on a computer (Windows)

1. Copy `.env.example` to `.env`, fill in `YOCO_EMAIL` and `YOCO_PASSWORD`.
2. Double-click `first-login.bat` once (sign in; it saves the login).
3. Double-click `start-yoco-sync.bat` and leave the window open.

## Where it can run

It needs a computer that is always on and can run Node.js with a (hidden)
browser. **Shared cPanel website hosting (like the current domains.co.za plan)
can't do that** — it only serves website files. Use a small Linux **VPS**
(domains.co.za and others sell these). On a server it always runs hidden:
no browser opens on anyone's phone or computer (`SHOW_BROWSER=false`).

## Run on a server (always on)

Any small Linux VPS with Docker (about 1 GB RAM is enough):

```bash
# copy the yoco-sync folder (with .env and data/yoco-session.json) to the server, then:
docker build -t yoco-sync .
docker run -d --name yoco-sync --restart unless-stopped --env-file .env -v "$PWD/data:/app/data" yoco-sync
docker logs -f yoco-sync      # watch what it does
```

## Useful commands

| Command | What it does |
|---|---|
| `node sync.mjs` | keep watching (normal mode) |
| `node sync.mjs --dry-run` | show what it would do, change nothing |
| `node sync.mjs --product "#A1B2C3"` | copy just one product (code or exact name) |
| `node sync.mjs --all` | also copy products that existed before the first run |
| `node first-login.mjs` | sign in with a window and save the login |
