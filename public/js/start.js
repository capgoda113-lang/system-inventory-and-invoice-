"use strict";
// Start-up: show the business name on the login screen, then resume a saved login.

(async function init() {
  fetch("/api/public-info")
    .then((r) => r.json())
    .then((d) => $$(".company-name").forEach((el) => (el.textContent = d.company_name)))
    .catch(() => {});
  if (!state.token) return logout();
  try {
    const { user } = await api("/auth/me");
    enterApp(user);
  } catch {
    logout();
  }
})();
