// Contact form for the About page.
// Messages go through Web3Forms (https://web3forms.com), which forwards them to Patrick's inbox,
// so his address never appears in the page. The access key below is meant to be public: it can
// only send mail to the address it was created for.
const WEB3FORMS_KEY = "fa4ca80d-9110-4a14-9fa1-e406de0fe385";

// Fallback while no key is set: the address is assembled only after a click, so it is not in the
// HTML for scrapers to read.
const parts = ["bW", "Vu", "ZH", "Vz", "NT", "lA", "Z2", "1h", "aW", "wu", "Y2", "9t"];

document.getElementById("year").textContent = new Date().getFullYear();

const form = document.getElementById("contact-form");
const status = document.getElementById("form-status");
const reveal = document.getElementById("reveal-email");
const intro = document.querySelector("#contact .muted");

if (WEB3FORMS_KEY) {
  form.hidden = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (form.botcheck.checked) return;
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    status.className = "form-status";
    status.textContent = "Sending…";
    try {
      const response = await fetch("https://api.web3forms.com/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          access_key: WEB3FORMS_KEY,
          subject: "New message from patmendus.com",
          from_name: "patmendus.com",
          name: form.name.value,
          email: form.email.value,
          message: form.message.value,
        }),
      });
      const result = await response.json();
      if (!result.success) throw new Error(result.message || "Send failed");
      form.reset();
      status.className = "form-status ok";
      status.textContent = "Thanks, your message is on its way. I'll reply by email.";
    } catch {
      status.className = "form-status err";
      status.textContent = "That didn't send. Please try again, or reach me on LinkedIn.";
    } finally {
      button.disabled = false;
    }
  });
} else {
  intro.textContent = "The best way to reach me is LinkedIn, or by email.";
  reveal.hidden = false;
  reveal.addEventListener("click", () => {
    const address = atob(parts.join(""));
    const link = document.createElement("a");
    link.className = "btn btn-primary";
    link.href = "mailto:" + address;
    link.textContent = address;
    reveal.replaceWith(link);
  }, { once: true });
}
