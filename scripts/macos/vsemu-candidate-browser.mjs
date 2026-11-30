import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "/smoke/node_modules/playwright-core/index.mjs";

const root = "/artifact";
const mode = process.argv[2];
if (process.argv.length > 3 || ![undefined, "--snapshot", "--catalog", "--snapshot-catalog", "--served-catalog"].includes(mode))
  throw Error("Unknown Vsemu browser mode");
const snapshotOnly = mode === "--snapshot" || mode === "--snapshot-catalog";
const served = mode === "--served-catalog";
const catalog = mode === "--catalog" || mode === "--snapshot-catalog" || served;
const marker = process.env.JAM_VSEMU_REVIEW_MARKER;
if (snapshotOnly && !/^[a-f0-9]{64}$/.test(marker ?? "")) throw Error("Missing private candidate browser marker");
const manifest = JSON.parse(await readFile("/gate/manifest.json", "utf8"));
const files = new Map(manifest.files.map(file => ["/" + file.path, file]));
const reviewPath="/__jam_review?candidate="+manifest.revision+"&artifact="+manifest.digest;
const server = createServer(async (request, response) => {
  try {
    if (snapshotOnly && request.method==="GET" && request.url===reviewPath) {
      response.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});
      response.end('<!doctype html><output id="proof">'+marker+'</output><iframe id="candidate" title="Exact candidate" src="/" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>');
      return;
    }
    const path = new URL(request.url, "http://localhost").pathname;
    const item = files.get(path === "/" ? "/index.html" : path);
    if (!item || !["GET", "HEAD"].includes(request.method)) {
      response.writeHead(404).end();
      return;
    }
    if (served) {
      await new Promise((done, reject) => {
        const upstream = httpRequest({socketPath:"/run/jam-dev.sock",method:request.method,path}, result => {
          response.writeHead(result.statusCode, {
            "Content-Type":result.headers["content-type"] ?? item.contentType,
            "Cache-Control":result.headers["cache-control"] ?? "no-store",
            "X-Content-Type-Options":"nosniff",
          });
          result.on("error",reject);
          result.pipe(response);
          result.on("end",done);
        });
        upstream.setTimeout(6500,()=>upstream.destroy(Error("Vsemu Dev relay timed out")));
        upstream.on("error",reject).end();
      });
      return;
    }
    const bytes = await readFile(resolve(root, item.path));
    if (bytes.length !== item.bytes || createHash("sha256").update(bytes).digest("hex") !== item.sha256)
      throw Error("Candidate browser received changed artifact bytes");
    response.writeHead(200, {
      "Content-Type": item.contentType,
      "Cache-Control": item.cacheControl,
      "Content-Length": bytes.length,
      "X-Content-Type-Options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : bytes);
  } catch {
    if (response.headersSent) response.destroy();
    else response.writeHead(500).end();
  }
});

const catalogTitles = [
  "Забота о себе", "Помощь по дому", "Общение с близкими", "Общие дела", "Семейные ресурсы",
];

async function verifyCatalog(view) {
  await view.locator("#direction-tab-society").click();
  const summary = view.locator("#direction-content summary").filter({hasText:"Дом и семья"});
  await summary.click();
  const rows = summary.locator("..").locator(":scope > .topic-rows > .topic-row");
  assert.deepEqual(await rows.locator("strong").allTextContents(), catalogTitles);
  const progress = () => view.locator("main").evaluate(() => JSON.stringify(Object.entries(localStorage).sort()));
  const before = await progress();
  for (const [i, title] of catalogTitles.entries()) {
    const row = rows.nth(i);
    assert.equal(await row.evaluate(element => element.tagName), "BUTTON");
    assert.ok((await row.locator("small").textContent())?.trim());
    const image = row.locator("img");
    await image.evaluate(element => element.decode());
    assert.ok(await image.evaluate(element => element.naturalWidth > 0 && new URL(element.src).origin === location.origin));
    await row.click();
    await view.getByRole("status").filter({hasText:"Содержание «"+title+"» ещё готовится."}).waitFor();
    assert.equal(await view.locator("iframe.lesson-frame").count(), 0);
    assert.equal(await progress(), before);
  }
}

const catalogReceipt = () => ({
  version:1, revision:manifest.revision, tree:manifest.tree, artifact:manifest.digest,
  check:"home-family-draft-navigation",
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(snapshotOnly || served ? 4183 : 0, "127.0.0.1", resolve);
});
let browser;
try {
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({headless: true, executablePath: "/ms-playwright/chromium-1194/chrome-linux/chrome", chromiumSandbox: false, args: ["--disable-dev-shm-usage"]});
  const context = await browser.newContext(served ? {serviceWorkers:"block"} : {});
  if (served)
    await context.route("**/*", route => new URL(route.request().url()).origin===origin
      ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  const failedRequests = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  if (served) {
    page.on("requestfailed", request => failedRequests.push(new URL(request.url()).pathname));
    page.on("response", response => {
      if (!response.ok()) failedRequests.push(new URL(response.url()).pathname);
    });
  }
  if (snapshotOnly) {
    const response=await page.goto(origin+reviewPath,{waitUntil:"domcontentloaded"});
    assert.equal(response?.status(),200);
    const candidate=page.frameLocator("#candidate");
    await candidate.locator("main").waitFor();
    if (catalog) await verifyCatalog(candidate);
    const view=(await candidate.locator("body").ariaSnapshot()).slice(0,12000);
    const observed=await page.locator("#proof").textContent();
    assert.equal(observed,marker);
    assert.ok(view.trim());
    assert.deepEqual(pageErrors,[]);
    console.log(JSON.stringify({revision:manifest.revision,artifact:manifest.digest,view,marker:observed,
      ...(catalog ? {catalog:catalogReceipt()} : {})}));
  } else {
    await page.goto(origin + "/", {waitUntil: "domcontentloaded"});
    if (catalog) {
      await verifyCatalog(page);
      await page.goto(origin + "/", {waitUntil: "domcontentloaded"});
    }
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
    assert.deepEqual(failedRequests, []);
    console.log(JSON.stringify({revision: manifest.revision, artifact: manifest.digest,
      checks: ["lesson-frame","wrong-answer","correct-answer","stage-one","reload-persistence"],
      ...(catalog ? {catalog:catalogReceipt()} : {})}));
  }
  await context.close();
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
