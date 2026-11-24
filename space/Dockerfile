# Black Daisy Closet → Yoco sync, as a Hugging Face Docker Space.
# Playwright's image already contains Chromium and everything it needs.
FROM mcr.microsoft.com/playwright:v1.51.1-noble

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY sync.mjs yoco-portal.mjs yoco-products.mjs cloud-state.mjs seed-state.json ./

# Hugging Face runs the container as user 1000.
RUN mkdir -p /app/data/errors && chown -R 1000:1000 /app
USER 1000

# Status page (keeps the Space awake). The Yoco login and the HF token come
# from the Space's Secrets — never from files in this repository.
ENV PORT=7860 SHOW_BROWSER=false POLL_SECONDS=15
EXPOSE 7860
CMD ["node", "sync.mjs"]
