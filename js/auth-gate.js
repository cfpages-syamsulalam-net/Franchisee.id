// Signed-in menu for pages a signed-out visitor only reads (home and articles).
// The sign-in scripts ask /auth-config on every load, which counts against the free plan's
// daily Functions allowance, so they are loaded only when someone is signed in.
(function (document) {
  // Clerk sets __client_uat (also with a suffix) to 0 when signed out, a timestamp when signed in.
  if (!/(?:^|;\s*)__client_uat(?:_[A-Za-z0-9_-]+)?=[1-9]/.test(document.cookie)) return;

  ["/css/auth-clerk.css", "/css/shared-tooltip.css"].forEach(function (href) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    document.head.appendChild(link);
  });
  [
    "/js/auth-clerk-debug.js",
    "/js/auth-clerk-ui.js",
    "/js/fetch-json.js",
    "/js/auth-clerk-core.js",
    "/js/auth-clerk.js",
    "/js/auth-navbar.js",
    "/js/shared-tooltip.js",
  ].forEach(function (src) {
    const script = document.createElement("script");
    script.src = src;
    script.async = false;
    document.head.appendChild(script);
  });
})(document);
