// Loaded in a hidden frame by the admin (https://admin.patmendus.com) when the owner signs in or out, to turn the
// public pages' "Admin" header link on or off (see assets/nav.js). Only messages from the admin's origin count.
window.addEventListener("message", (event) => {
  if (event.origin !== "https://admin.patmendus.com") return;
  try {
    if (event.data === "owner-link:on") localStorage.setItem("owner.adminLink", "1");
    else if (event.data === "owner-link:off") localStorage.removeItem("owner.adminLink");
    else return;
    event.source?.postMessage("owner-link:done", event.origin);
  } catch {}
});
