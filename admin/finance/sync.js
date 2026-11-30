// Starts the "Finance sync" GitHub Actions workflow with the owner's saved GitHub token and waits for it to finish.
// The token (private/github, saved by the admin page) needs Actions: Read and write on this repository.

import * as owner from "../owner.js";

const REPO = "mendus59/mendus59.github.io";
const WORKFLOW = "finance-sync.yml";

export async function readJsonDoc(id) {
  const d = await owner.readDoc("private", id);
  if (!d?.json) return null;
  try {
    return JSON.parse(d.json);
  } catch {
    return null;
  }
}

export async function githubToken() {
  return (await owner.readDoc("private", "github"))?.token || null;
}

export async function startWorkflow(task) {
  const token = await githubToken();
  if (!token) throw new Error("No GitHub token saved yet. Connect GitHub on the admin page's All projects tab first.");
  const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs: { task } }),
  });
  if (res.status === 403 || res.status === 404)
    throw new Error("Your GitHub token can't start workflows. Edit it on GitHub and add Actions: Read and write for this repository.");
  if (!res.ok) throw new Error(`GitHub said ${res.status}.`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Starts the task and resolves with the finished status doc (or rejects after ~4 minutes).
export async function runAndWait(task, onProgress = () => {}) {
  const started = Date.now();
  await startWorkflow(task);
  onProgress("Waiting for GitHub to start the sync…");
  for (let i = 0; i < 80; i++) {
    await sleep(3000);
    const st = await readJsonDoc("fin_status");
    const begun = st && new Date(st.startedAt).getTime() > started - 30000;
    if (begun && st.state !== "running") return st;
    if (begun) onProgress("Syncing your banks…");
  }
  throw new Error("The sync is taking longer than usual. Check the Finance sync run under the repo's Actions tab.");
}
