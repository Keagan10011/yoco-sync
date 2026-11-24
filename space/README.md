---
title: Black Daisy Closet Yoco Sync
emoji: 🌼
colorFrom: gray
colorTo: yellow
sdk: docker
app_port: 7860
pinned: false
---

Copies new and changed products from the Black Daisy Closet website into the
Yoco store, and keeps the stock in step. Runs hidden; the page only shows a
small status (no secrets).

**Secrets (Space → Settings → Variables and secrets):**

| Name | What |
|---|---|
| `YOCO_EMAIL` | Yoco login email |
| `YOCO_PASSWORD` | Yoco password |
| `SUPABASE_URL` | website database address (public) |
| `SUPABASE_ANON_KEY` | website public key (public) |
| `HF_TOKEN` | Hugging Face token with write access (for the private memory) |
| `STATE_REPO` | e.g. `your-username/yoco-sync-state` (private dataset, created automatically) |
