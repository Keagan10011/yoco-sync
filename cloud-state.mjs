// Keeps the bot's memory (state.json — which website products are already in
// Yoco) in a PRIVATE Hugging Face dataset, because a free Space forgets its
// files when it restarts. Only used when HF_TOKEN and STATE_REPO are set
// (as Space Secrets). Never stores the Yoco password or login session.

const token = () => process.env.HF_TOKEN?.trim() ?? "";
const repo = () => process.env.STATE_REPO?.trim() ?? ""; // e.g. "your-name/yoco-sync-state"

export const cloudStateEnabled = () => Boolean(token() && repo());

const auth = () => ({ Authorization: `Bearer ${token()}` });

/** Creates the private dataset if it doesn't exist yet. */
async function ensureRepo() {
  const [owner, name] = repo().split("/");
  const response = await fetch("https://huggingface.co/api/repos/create", {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify({ type: "dataset", name, organization: owner, private: true }),
  });
  // 409 = already exists (fine). Retry without "organization" for personal accounts.
  if (!response.ok && response.status !== 409) {
    const retry = await fetch("https://huggingface.co/api/repos/create", {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify({ type: "dataset", name, private: true }),
    });
    if (!retry.ok && retry.status !== 409) throw new Error(`Could not create ${repo()} (${retry.status})`);
  }
}

/** Downloads state.json, or returns null if there is none yet. */
export async function loadCloudState() {
  await ensureRepo();
  const response = await fetch(`https://huggingface.co/datasets/${repo()}/resolve/main/state.json`, { headers: auth() });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Could not read the saved sync memory (${response.status})`);
  return response.json();
}

/** Uploads state.json as a commit to the private dataset. */
export async function saveCloudState(state) {
  const content = Buffer.from(JSON.stringify(state, null, 2)).toString("base64");
  const body = [
    JSON.stringify({ key: "header", value: { summary: "Update Yoco sync memory" } }),
    JSON.stringify({ key: "file", value: { path: "state.json", content, encoding: "base64" } }),
  ].join("\n");
  const response = await fetch(`https://huggingface.co/api/datasets/${repo()}/commit/main`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/x-ndjson" },
    body,
  });
  if (!response.ok) throw new Error(`Could not save the sync memory (${response.status})`);
}
