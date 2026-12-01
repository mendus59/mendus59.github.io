// "Link a bank": asks the finance sync workflow for a Plaid Link token, opens Plaid Link, then hands the result back to
// the workflow, which keeps the bank's access token where no browser can read it and runs the first sync.
// Also the OAuth return page: banks that sign in on their own site send you back here with ?oauth_state_id=….

import * as owner from "../owner.js";
import { startWorkflow, runAndWait } from "./sync.js";

const $ = (id) => document.getElementById(id);
const say = (t) => ($("msg").textContent = t);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const params = new URLSearchParams(location.search);
const isReturn = params.has("oauth_state_id");
// ?mode=update&item=…: sign in to a linked bank again (Plaid update mode); nothing new is linked.
const updateItem = params.get("mode") === "update" ? params.get("item") : null;

async function linkDoc() {
  return (await owner.readDoc("private", "plaid_link")) || {};
}

async function waitForToken() {
  for (let i = 0; i < 80; i++) {
    await sleep(3000);
    const d = await linkDoc();
    if (d.state === "ready" && d.linkToken) return d.linkToken;
    if (d.state === "error") throw new Error(`Plaid didn't make a link: ${d.error || "see the Actions tab"}.`);
  }
  throw new Error("GitHub is taking longer than usual. Check the Finance sync run under the repo's Actions tab.");
}

function openPlaid(token) {
  if (!window.Plaid) throw new Error("Plaid's window couldn't load. Check that nothing is blocking cdn.plaid.com.");
  const handler = window.Plaid.create({
    token,
    ...(isReturn ? { receivedRedirectUri: location.href } : {}),
    onSuccess: async (publicToken, meta) => {
      try {
        const reconnect = !!updateItem || (await linkDoc()).mode === "update";
        say(`${reconnect ? "Reconnected. Syncing" : "Saving"} ${meta.institution?.name || "the bank"}…`);
        if (!reconnect) await owner.writeDoc("private", "plaid_link", { publicToken, institution: meta.institution?.name || "Bank", state: "pending" });
        else await owner.writeDoc("private", "plaid_link", { state: "linked", mode: "update" });
        const st = await runAndWait(reconnect ? "sync" : "exchange", (t) => say(reconnect ? t : t.replace("Syncing your banks", "Linking and syncing")));
        if (reconnect) {
          say(st.state === "error" ? `Sync failed: ${st.message || "see the Actions tab"}.` : `${meta.institution?.name || "Bank"} is reconnected and synced.`);
          return;
        }
        say(
          st.state === "error"
            ? `Linking failed: ${st.message || "see the Actions tab"}.`
            : `${meta.institution?.name || "Bank"} is linked and synced. Set whose each account is in Settings → Accounts.`,
        );
        $("start").textContent = "Link another bank";
        $("start").hidden = false;
      } catch (err) {
        say(err.message || String(err));
        $("start").hidden = false;
      }
    },
    onExit: (err) => {
      say(err ? `Plaid closed: ${err.display_message || err.error_code}.` : "Closed without linking.");
      $("start").hidden = false;
    },
  });
  handler.open();
}

async function start() {
  $("start").hidden = true;
  try {
    say("Asking GitHub to prepare a link…");
    // Brokerages and crypto exchanges such as Coinbase have no bank transactions; ask Plaid for investments only.
    const mode = updateItem ? "update" : params.get("mode") === "investments" ? "investments" : "bank";
    await owner.writeDoc("private", "plaid_link", { state: "requested", mode, ...(updateItem ? { itemId: updateItem } : {}) });
    await startWorkflow("link");
    openPlaid(await waitForToken());
    say("Plaid is open. Pick your bank and sign in.");
  } catch (err) {
    say(err.message || String(err));
    $("start").hidden = false;
  }
}

async function onUser(user) {
  $("signin").hidden = !!user;
  if (!user) return say("Sign in with your Google account first.");
  try {
    const d = await linkDoc();
    if (isReturn && d.linkToken) {
      say("Finishing with your bank…");
      openPlaid(d.linkToken);
      return;
    }
  } catch (err) {
    return say(err?.code === "permission-denied" ? "This Google account can't link banks." : err.message || String(err));
  }
  if (updateItem) {
    $("start").textContent = "Sign in to the bank again";
    document.querySelector("h1").textContent = "Reconnect a bank";
  }
  $("start").hidden = false;
  say("");
}

$("signin").onclick = () => owner.signInWithGoogle().catch((e) => say(e.message));
$("start").onclick = start;
if (!owner.configured) say("Firebase isn't set up yet.");
else owner.initOwner(onUser).catch((e) => say(`Google sign-in couldn't load: ${e.message}`));
