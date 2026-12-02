import { chromium } from "playwright";

try {
  const browser = await chromium.launch({
    headless: true,
    channel: "chromium",
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--enable-unsafe-swiftshader",
      "--use-gl=angle",
      "--use-angle=swiftshader",
    ],
  });
  console.log("[browser] Chromium launch OK");
  await browser.close();
} catch (error) {
  console.error(`[browser] Chromium launch failed: ${error.message}`);
}
