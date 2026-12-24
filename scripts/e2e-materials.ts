/**
 * 参考情報の画像添付の E2E 検証:
 *   1. ファイル選択 / 貼り付けで添付でき、入力中の文字が消えない
 *   2. 参加者画面に再読み込みなしで表示され、クリックで拡大する
 *   3. 差し替え・外す・キャンセル・許可外形式の拒否が正しく動く
 *
 * 前提: `npm run dev` を別ターミナルで起動しておくこと
 * 実行: npm run e2e:materials (E2E_SHOT_DIR=/path を付けると画面を保存する)
 */
import { randomUUID } from "node:crypto";
import { chromium, type Page } from "playwright";

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:8787";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "local-admin-password";
const SHOT_DIR = process.env.E2E_SHOT_DIR;

let failed = false;
function check(name: string, cond: boolean, extra = ""): void {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` (${extra})` : ""}`);
  if (!cond) failed = true;
}

async function main(): Promise<void> {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const api = `${BASE_URL}/api/admin/sessions`;

  const login = await context.request.post(`${BASE_URL}/api/admin/login`, { data: { password: ADMIN_PASSWORD } });
  if (!login.ok()) throw new Error(`admin login failed: ${login.status()}`);
  const { session } = (await (
    await context.request.post(api, {
      data: { courseName: "E2E 参考情報の画像", heldOn: new Date().toISOString().slice(0, 10) },
    })
  ).json()) as { session: { id: string; code: string } };
  const { entryToken } = (await (
    await context.request.post(`${BASE_URL}/api/enter`, { data: { code: session.code, turnstileToken: "e2e-token" } })
  ).json()) as { entryToken: string };

  const canvas = await context.newPage();
  const image = async (label: string, color: string): Promise<Buffer> => {
    await canvas.setContent(`<body style="margin:0;background:${color};color:#fff;font:60px sans-serif">${label}</body>`);
    return canvas.screenshot({ clip: { x: 0, y: 0, width: 800, height: 450 } });
  };
  const first = await image("構成図 1", "#2563eb");
  const second = await image("構成図 2", "#15803d");
  await canvas.close();
  const asFile = (buffer: Buffer, name = "a.png", mimeType = "image/png") => ({ name, mimeType, buffer });

  // ---------- 参加者画面を先に開いておく(即時反映の確認用) ----------
  const guest = await (await browser.newContext({ viewport: { width: 375, height: 700 } })).newPage();
  await guest.goto(BASE_URL);
  await guest.evaluate(
    ({ code, entryToken, anonToken }) => {
      localStorage.setItem("anonqa:anon", anonToken);
      localStorage.setItem(`anonqa:entry:${code}`, entryToken);
    },
    { code: session.code, entryToken, anonToken: randomUUID() },
  );
  const socket = guest.waitForEvent("websocket");
  await guest.goto(`${BASE_URL}/s/${session.code}`);
  await socket;
  await guest.click('.tab[data-tab="materials"]');
  await guest.waitForFunction(() => document.getElementById("conn-status")?.hidden !== false);
  const guestImage = guest.locator("#material-list img");

  // ---------- 1. 追加 ----------
  const page = await context.newPage();
  const dialogs: string[] = [];
  page.on("dialog", (d) => { dialogs.push(d.message()); void d.accept(); });
  await page.goto(`${BASE_URL}/admin/s/${session.id}`);
  await page.click('.tab[data-tab="materials"]');
  const form = page.locator("#material-form");
  await page.fill("#material-title", "システム構成図");
  await page.fill("#material-body", "入力中のメモ");

  await form.locator(".material-image-input").setInputFiles(asFile(Buffer.from("<svg/>"), "x.svg", "image/svg+xml"));
  check("許可外の形式は添付できない", dialogs.length === 1 && (await form.locator(".image-preview").count()) === 0);

  await form.locator(".material-image-input").setInputFiles(asFile(first));
  await form.locator(".image-preview img").waitFor();
  check(
    "画像を選んでも入力中の文字が消えない",
    (await page.inputValue("#material-title")) === "システム構成図" && (await page.inputValue("#material-body")) === "入力中のメモ",
  );
  await form.locator('[data-image-action="cancel"]').click();
  check("添付を取り消せる", (await form.locator(".image-preview").count()) === 0);

  await form.locator(".material-image-input").setInputFiles(asFile(first));
  await form.locator('[type="submit"]').click();
  const card = page.locator("#material-list .card").first();
  await card.locator("img.question-image").waitFor();
  check("講師の一覧に画像が表示される", true);
  check("追加後にフォームの添付が空になる", (await form.locator(".image-preview").count()) === 0);

  // ---------- 2. 参加者への即時反映と拡大 ----------
  await guestImage.waitFor({ timeout: 5000 });
  await guest.waitForFunction(() => (document.querySelector("#material-list img") as HTMLImageElement).naturalWidth > 0);
  check("参加者画面に再読み込みなしで画像が出る", true);
  check("スマホ幅で横にはみ出さない", await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  if (SHOT_DIR) await guest.screenshot({ path: `${SHOT_DIR}/materials-guest.png` });
  await guestImage.click();
  await guest.waitForSelector(".lightbox.open");
  check("クリックで拡大表示される", true);
  await guest.keyboard.press("Escape");

  // ---------- 3. 編集 ----------
  const srcOf = (p: Page) => p.locator("#material-list img").first().getAttribute("src");
  const before = await srcOf(page);
  const edit = async (): Promise<void> => {
    await card.locator('[data-action="edit-material"]').click();
    await card.locator(".image-preview").waitFor();
  };
  const save = async (): Promise<void> => {
    await card.locator('[data-action="save-material"]').click();
    await card.locator('[data-action="edit-material"]').waitFor();
  };

  await edit();
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/materials-edit.png` });
  await card.locator('[data-image-action="remove"]').click();
  await card.locator('[data-action="cancel-material"]').click();
  check("外してもキャンセルすれば画像は残る", (await srcOf(page)) === before);

  await edit();
  await card.locator('[data-field="title"]').fill("題名だけ変更");
  await save();
  check("文字だけの編集で画像が残る", (await srcOf(page)) === before);

  await edit();
  await card.locator('[data-field="title"]').fill("貼り付けで差し替え");
  await card.locator('[data-field="body"]').evaluate((el, base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "paste.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, second.toString("base64"));
  await card.locator('[data-image-action="cancel"]').waitFor();
  check(
    "編集中に貼り付けても入力中の文字が消えない",
    (await card.locator('[data-field="title"]').inputValue()) === "貼り付けで差し替え",
  );
  await save();
  const after = await srcOf(page);
  check("貼り付けた画像に差し替わる", after !== null && after !== before);
  check("差し替え前の画像は消える", (await context.request.get(`${BASE_URL}${before}`)).status() === 404);
  await guest.waitForFunction((src) => document.querySelector("#material-list img")?.getAttribute("src") === src, after);
  check("差し替えが参加者画面にも反映される", true);

  await edit();
  await card.locator('[data-image-action="remove"]').click();
  await save();
  await guestImage.waitFor({ state: "detached" });
  check("外すと両方の画面から画像が消える", (await page.locator("#material-list img").count()) === 0);

  await context.request.delete(`${api}/${session.id}`);
  await browser.close();
  console.log(failed ? "\n=== FAILED ===" : "\n=== ALL PASS ===");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
