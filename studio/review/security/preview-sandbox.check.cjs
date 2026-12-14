// Verification (passes): the studio preview frame (sandbox="allow-same-origin", no allow-scripts,
// under the app CSP) does not run the SEC-01 payload, inline handlers or javascript: links, and a
// meta refresh cannot take it off-origin. Prints "hit = 0".
//   cd studio && node review/security/preview-sandbox.check.cjs
const { chromium } = require("playwright");
(async () => {
  const b = await chromium.launch(); const p = await b.newPage();
  await p.route("http://studio.test/**", (r) => r.fulfill({ status: 200, contentType: "text/html", headers: { "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self'" }, body: "<!doctype html><body></body>" }));
  await p.goto("http://studio.test/");
  await p.evaluate(() => { window.top.__hit = 0; const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-same-origin"); f.srcdoc = `<p>Hello " onerror=parent.__hit=1 x=" <img src="/nope.png" alt="Hello " onerror=parent.__hit=1 x=" "></p><img src=x onerror="parent.__hit=2"><a href="javascript:parent.__hit=3" id=a>x</a><meta http-equiv=refresh content="0;url=https://evil.example/">`; document.body.append(f); });
  await p.waitForTimeout(1500);
  await p.frames()[1]?.click("#a").catch(() => {});
  await p.waitForTimeout(500);
  console.log("hit =", await p.evaluate(() => window.__hit), "frame url:", p.frames()[1]?.url());
  await b.close();
})();
