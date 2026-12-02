import { chromium } from "playwright";

try {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  console.log("[browser] Chromium launch OK");
  await browser.close();
} catch (error) {
  console.error(`[browser] Chromium launch failed: ${error.message}`);
}
