import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "/smoke/node_modules/playwright-core/index.mjs";

const root = "/artifact";
const snapshotOnly = process.argv[2] === "--snapshot";
const marker = process.env.JAM_VSEMU_REVIEW_MARKER;
if (snapshotOnly && !/^[a-f0-9]{64}$/.test(marker ?? "")) throw Error("Missing private candidate browser marker");
const manifest = JSON.parse(await readFile("/gate/manifest.json", "utf8"));
const files = new Map(manifest.files.map(file => ["/" + file.path, file]));
const reviewPath="/__jam_review?candidate="+manifest.revision+"&artifact="+manifest.digest;
const server = createServer(async (request, response) => {
  try {
    if (snapshotOnly && request.method==="GET" && request.url===reviewPath) {
      response.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});
      response.end('<!doctype html><output id="proof">'+marker+'</output><iframe id="candidate" title="Exact candidate" src="/"></iframe>');
      return;
    }
    const path = new URL(request.url, "http://localhost").pathname;
    const item = files.get(path === "/" ? "/index.html" : path);
    if (!item || !["GET", "HEAD"].includes(request.method)) {
      response.writeHead(404).end();
      return;
    }
    const bytes = await readFile(resolve(root, item.path));
    response.writeHead(200, {
      "Content-Type": item.contentType,
      "Cache-Control": item.cacheControl,
      "Content-Length": bytes.length,
      "X-Content-Type-Options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : bytes);
  } catch {
    response.writeHead(500).end();
  }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(snapshotOnly ? 4183 : 0, "127.0.0.1", resolve);
});
let browser;
try {
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({headless: true, executablePath: "/ms-playwright/chromium-1194/chrome-linux/chrome", chromiumSandbox: false, args: ["--disable-dev-shm-usage"]});
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  if (snapshotOnly) {
    const response=await page.goto(origin+reviewPath,{waitUntil:"domcontentloaded"});
    assert.equal(response?.status(),200);
    const candidate=page.frameLocator("#candidate");
    await candidate.locator("main").waitFor();
    const view=(await candidate.locator("body").ariaSnapshot()).slice(0,12000);
    const observed=await page.locator("#proof").textContent();
    assert.equal(observed,marker);
    assert.ok(view.trim());
    assert.deepEqual(pageErrors,[]);
    console.log(JSON.stringify({revision:manifest.revision,artifact:manifest.digest,view,marker:observed}));
  } else {
    await page.goto(origin + "/", {waitUntil: "domcontentloaded"});
    await page.locator(".daily-card").getByRole("button", {name: "Начать", exact: true}).click();
    const lesson = page.frameLocator("iframe.lesson-frame");
    await lesson.getByRole("heading", {name: "Первый проект: оживи своего героя"}).waitFor();
    const iframe = await page.locator("iframe.lesson-frame").getAttribute("src");
    assert.equal(new URL(iframe, origin).origin, origin);
    await lesson.getByRole("button", {name: "Я собрал проект и проверил касание"}).click();
    await lesson.getByRole("button", {name: "Пройти мини-проверку"}).click();
    await lesson.getByRole("button", {name: "Сразу при открытии сцены"}).click();
    await lesson.getByText("Проверь ещё раз:", {exact: false}).waitFor();
    await lesson.getByRole("button", {name: "После касания", exact: true}).click();
    await lesson.getByText("Результат сохранён.", {exact: false}).waitFor();
    await page.getByRole("button", {name: "Назад к персонажу", exact: false}).click();
    await page.getByText("Ступень 1", {exact: true}).waitFor();
    await page.reload({waitUntil: "domcontentloaded"});
    await page.getByText("Ступень 1", {exact: true}).waitFor();
    await page.getByText("Уже освоено", {exact: false}).waitFor();
    await page.locator(".daily-card").getByRole("button", {name: "Повторить", exact: false}).waitFor();
    assert.deepEqual(pageErrors, []);
    console.log(JSON.stringify({revision: manifest.revision, artifact: manifest.digest,
      checks: ["lesson-frame","wrong-answer","correct-answer","stage-one","reload-persistence"]}));
  }
  await context.close();
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
