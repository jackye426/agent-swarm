import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const { start, steps, witness, afterReload } = JSON.parse(
  readFileSync(0, "utf8"),
);
const app = spawn(start[0], start.slice(1), {
  cwd: "/app",
  stdio: ["ignore", "ignore", "pipe"],
  env: { PATH: process.env.PATH, PORT: "4319", LANG: "C.UTF-8" },
});
let appError = "";
app.stderr.on("data", (part) => {
  appError = (appError + part).slice(-1000);
});
app.on("error", (e) => {
  appError = e.message;
});

async function reloadPage(page) {
  await page.waitForLoadState("load");
  const previous = await page.evaluate(() => {
    const start = performance.timeOrigin;
    // Let this evaluation return before its document is replaced.
    setTimeout(() => location.reload(), 0);
    return start;
  });
  await page.waitForFunction(
    (start) =>
      performance.timeOrigin !== start &&
      performance.getEntriesByType("navigation")[0]?.type === "reload" &&
      document.readyState === "complete",
    previous,
  );
}

let browser;
try {
  const url = "http://127.0.0.1:4319/";
  let ready = false;
  for (let i = 0; i < 70; i++) {
    if (app.exitCode !== null) break;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(350) });
      await res.body?.cancel();
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  if (!ready) throw new Error("App did not become ready. " + appError);
  browser = await chromium.launch({
    executablePath: process.env.QA_CHROMIUM,
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-crash-reporter",
      "--disable-breakpad",
    ],
  });
  const page = await browser.newPage({
    viewport: { width: 900, height: 650 },
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(3500);
  await page.goto(url);
  const actions = [];
  let error = null;
  try {
    for (const step of steps) {
      if (step.action === "fill")
        await page.getByLabel(step.target, { exact: true }).fill(step.value);
      else if (step.action === "click")
        await page
          .getByRole("button", { name: step.target, exact: true })
          .click();
      else await reloadPage(page);
      actions.push(step.action + " " + step.target);
    }
    if (afterReload) {
      await reloadPage(page);
      actions.push("reload to verify persistence");
    }
  } catch (e) {
    error = e.message.split("\n").slice(0, 3).join(" ");
  }
  let visible = false;
  if (witness) {
    const expected = page.getByText(witness, { exact: true }).first();
    try {
      await expected.waitFor({ state: "visible", timeout: 2500 });
      visible = true;
    } catch (e) {
      if (e.name !== "TimeoutError") throw e;
    }
  }
  const pageText = (await page.locator("body").innerText()).slice(0, 4000);
  const controls = (await page.getByRole("main").count())
    ? await page.getByRole("main").ariaSnapshot()
    : await page.locator("body").ariaSnapshot();
  const screenshot = (await page.screenshot()).toString("base64");
  process.stdout.write(
    JSON.stringify({
      visible,
      page: pageText + "\n" + controls,
      actions,
      error,
      screenshot,
    }),
  );
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  app.kill("SIGKILL");
}
