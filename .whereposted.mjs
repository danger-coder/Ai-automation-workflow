import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const ctx = browser.contexts()[0];
const page = await ctx.newPage();
page.on("dialog", d => d.dismiss().catch(() => {}));
const scan = async (label, url) => {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
  await new Promise(r => setTimeout(r, 9000));
  const r = await page.evaluate(() => {
    const scope = document.querySelector("[role=main]") || document;
    const ids = [];
    for (const a of scope.querySelectorAll("a[href]")) {
      const m = /\/reel\/(\d{6,})/.exec(a.href);
      if (m && !ids.includes(m[1])) ids.push(m[1]);
    }
    return { url: location.href, ids: ids.slice(0, 6),
             head: (scope.innerText || "").replace(/\s+/g, " ").slice(0, 160) };
  });
  console.log(`\n== ${label} ==\n   at: ${r.url.slice(0, 90)}\n   reels: ${r.ids.join(", ") || "none found"}\n   ${r.head}`);
};
try {
  await scan("PERSONAL profile reels", "https://www.facebook.com/me/reels_tab");
  await scan("PAGE reels", "https://www.facebook.com/profile.php?id=61558729240408&sk=reels_tab");
} finally {
  await page.close().catch(() => {});
  await browser.close().catch(() => {});
}
