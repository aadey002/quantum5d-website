/* quantum5d.ai GA4 events: ask_question_click, invite_to_speak_click, share_click,
   newsletter_signup. Loaded on every public page. Loads GA4 (G-VVH09H9BLM) only if
   the page does not already have it. Sends nothing personal (no email, no name).
   Off quantum5d.ai (local testing) it logs to the console instead of sending. */
(function () {
  var GA_ID = "G-VVH09H9BLM";
  var live = window.location.hostname === "quantum5d.ai";

  if (live && typeof window.gtag !== "function") {
    var s = document.createElement("script");
    s.async = true;
    s.src = "https://www.googletagmanager.com/gtag/js?id=" + GA_ID;
    document.head.appendChild(s);
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag("js", new Date());
    window.gtag("config", GA_ID);
  }

  window.q5dEvent = function (name, params) {
    var p = params || {};
    p.page_path = window.location.pathname;
    if (!live) { console.log("[GA4 dev]", name, p); return; }
    if (typeof window.gtag === "function") window.gtag("event", name, p);
  };

  // Button and link clicks, matched by their visible words.
  document.addEventListener("click", function (e) {
    var el = e.target && e.target.closest ? e.target.closest("a,button") : null;
    if (!el) return;
    var text = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (text.indexOf("ask a question") === 0 || text.indexOf("ask me a question") === 0) {
      window.q5dEvent("ask_question_click", { link_text: el.textContent.trim().slice(0, 60) });
    } else if (text.indexOf("invite me to speak") === 0) {
      window.q5dEvent("invite_to_speak_click");
    } else if (text.indexOf("send this to a colleague") === 0) {
      window.q5dEvent("share_click", { method: "email" });
    }
  }, true);
})();
