# Black Daisy Closet → Yoco sync, for an always-on server (any VPS with Docker).
# Playwright's image already contains Chromium and everything it needs.
FROM mcr.microsoft.com/playwright:v1.51.1-noble

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY sync.mjs yoco-portal.mjs yoco-products.mjs first-login.mjs ./

# data/ holds the saved Yoco login (yoco-session.json), what was already
# copied (state.json), the log and error screenshots — keep it on a volume.
VOLUME ["/app/data"]
ENV SHOW_BROWSER=false
CMD ["node", "sync.mjs"]
