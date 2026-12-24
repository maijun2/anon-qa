/**
 * PDF 出力ページ(/admin/s/:id/export)の E2E 検証:
 *   1. 50 件(1 ページ)を超える質問が古い順に全件出る
 *   2. 画像の読み込み完了後に保存ボタンが有効になる
 *   3. 外した質問・返信・画像・参考情報が印刷表示と目次に出ない
 *   4. 伏せた語句が本文・リンク先に残らず、HTML を含む投稿は文字として表示される
 *   5. 操作 UI が印刷されず、PDF を生成できる
 *   6. 未ログインではログイン画面へ移動する
 *
 * 前提: `npm run dev` を別ターミナルで起動しておくこと
 * 実行: npm run e2e:export (E2E_PDF_OUT=/path/out.pdf を付けると生成した PDF を残す)
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { chromium } from "playwright";

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:8787";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "local-admin-password";
const QUESTION_COUNT = 55;
// 検証用のダミー値(実在しない)
const DUMMY_SECRET = "Dummy-Pass-0001";
const DUMMY_NAME = "検証用氏名";

let failed = false;
function check(name: string, cond: boolean, extra = ""): void {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` (${extra})` : ""}`);
  if (!cond) failed = true;
}

async function main(): Promise<void> {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const api = `${BASE_URL}/api/admin/sessions`;

  const post = async <T>(url: string, options: Parameters<typeof context.request.post>[1]): Promise<T> => {
    const res = await context.request.post(url, options);
    if (!res.ok()) throw new Error(`POST ${url} failed: ${res.status()}`);
    return (await res.json()) as T;
  };

  // ---------- 準備 ----------
  await post(`${BASE_URL}/api/admin/login`, { data: { password: ADMIN_PASSWORD } });
  const { session } = await post<{ session: { id: string; code: string } }>(api, {
    data: { courseName: "E2E PDF 出力検証", heldOn: new Date().toISOString().slice(0, 10) },
  });
  const { entryToken } = await post<{ entryToken: string }>(`${BASE_URL}/api/enter`, {
    data: { code: session.code, turnstileToken: "e2e-token" },
  });

  const canvas = await context.newPage();
  await canvas.setContent('<body style="margin:0;background:#2563eb;color:#fff;font:60px sans-serif">添付画像の検証</body>');
  const png = await canvas.screenshot({ clip: { x: 0, y: 0, width: 900, height: 500 } });
  await canvas.close();
  const upload = async (): Promise<string> =>
    (
      await post<{ imageKey: string }>(`${api}/${session.id}/images`, {
        multipart: { file: { name: "e2e.png", mimeType: "image/png", buffer: png } },
      })
    ).imageKey;

  const bodies: Record<number, string> = {
    0: "<img src=x onerror=alert(1)> を含む質問",
    1: `${DUMMY_NAME}さんの資料 https://example.com/${DUMMY_NAME}?key=${DUMMY_SECRET} について`,
    2: "コードの質問です\n```bash\nkubectl get pods -A\nkubectl describe node\n```\nこの出力の見方は?",
  };
  const ids: string[] = [];
  for (let i = 0; i < QUESTION_COUNT; i++) {
    // rate limit(IP + 匿名トークンハッシュの複合キー)を避けるためトークンを分ける
    const { question } = await post<{ question: { id: string } }>(`${BASE_URL}/api/s/${session.code}/questions`, {
      headers: { "X-Entry-Token": entryToken, "X-Anon-Token": randomUUID() },
      data: { body: bodies[i] ?? `連番質問${i} 本文`, imageKey: i === 3 ? await upload() : undefined },
    });
    ids.push(question.id);
  }
  const answer = (i: number, data: { body: string; imageKey?: string }) =>
    post(`${api}/${session.id}/questions/${ids[i]}/answers`, { data });
  await answer(3, { body: "画像付きの回答", imageKey: await upload() });
  await answer(4, { body: "残す回答" });
  await answer(4, { body: "外す回答" });
  await answer(5, { body: Array.from({ length: 25 }, (_, n) => `長文の回答 ${n + 1} 行目 👍`).join("\n") });
  await post(`${api}/${session.id}/materials`, {
    data: { module: "01_環境", title: "演習環境", url: "URL ではない文字列", body: `ログイン先\nパスワード\n${DUMMY_SECRET}`, imageKey: await upload() },
  });
  await post(`${api}/${session.id}/materials`, {
    data: { module: "02_補足", title: "外す参考情報", url: "https://example.com/ref" },
  });

  // ---------- 表示 ----------
  const page = await context.newPage();
  let dialogs = 0;
  page.on("dialog", (d) => { dialogs++; void d.dismiss(); });
  await page.goto(`${BASE_URL}/admin/s/${session.id}`);
  await page.waitForFunction(() => document.getElementById("export-link")?.getAttribute("href"));
  check(
    "講師画面に PDF 出力の導線がある",
    (await page.getAttribute("#export-link", "href")) === `/admin/s/${session.id}/export`,
  );

  // 画像を止めた状態で開き、読み込み完了まで保存できないことを確認する
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/images/*", async (route) => { await gate; await route.continue(); });
  await page.goto(`${BASE_URL}/admin/s/${session.id}/export`);
  await page.waitForSelector(".export-question");
  check("画像の読み込み中は保存ボタンが無効", await page.isDisabled("#print-btn"));
  release();
  await page.waitForSelector("#print-btn:not([disabled])");
  const loaded = await page.locator("#export-doc img").evaluateAll(
    (els) => els.filter((e) => (e as HTMLImageElement).naturalWidth > 0).length,
  );
  check("画像が全て表示され保存ボタンが有効になる", loaded === 3, `${loaded} 枚`);

  const seq = await page.locator(".export-question .question").evaluateAll((els) =>
    els.map((e) => /連番質問(\d+)/.exec(e.textContent ?? "")?.[1]).filter(Boolean).map(Number),
  );
  check("50 件を超える質問が全件出る", (await page.locator(".export-question").count()) === QUESTION_COUNT);
  check("質問が古い順に並ぶ", seq.every((n, i) => i === 0 || seq[i - 1] < n));
  check(
    "HTML を含む投稿が文字として表示される",
    dialogs === 0 && (await page.textContent("#q1"))?.includes("<img src=x onerror=alert(1)>") === true,
  );
  check(
    "URL でない URL 欄はリンクにならない",
    (await page.locator("#m1 a").count()) === 0 && (await page.textContent("#m1"))?.includes("URL ではない文字列") === true,
  );

  // ---------- 伏せ字 ----------
  check("パスワードらしい値が候補に入る", (await page.inputValue("#mask-terms")).split("\n").includes(DUMMY_SECRET));
  await page.fill("#mask-terms", `${DUMMY_SECRET}\n${DUMMY_NAME}`);
  await page.waitForFunction((name) => !document.getElementById("export-doc")?.innerHTML.includes(name), DUMMY_NAME);
  const html = await page.locator("#export-doc").innerHTML();
  check(
    "伏せた語句が本文・目次・リンク先に残らない",
    !html.includes(DUMMY_SECRET) && !html.includes(DUMMY_NAME) && !html.includes(encodeURIComponent(DUMMY_NAME)),
  );

  // ---------- 除外 ----------
  const toggle = (selector: string) => page.locator(selector).first().click();
  await toggle(`[data-key="q:${ids[10]}"]`);
  await toggle(`[data-key="i:${ids[3]}"]`);
  await toggle('.export-answer:has-text("外す回答") .export-toggle');
  await toggle('.export-material:has-text("外す参考情報") .export-toggle');
  await toggle(`[data-key="q:${ids[11]}"]`);
  await toggle(`[data-key="q:${ids[11]}"]`);

  await page.emulateMedia({ media: "print" });
  const printed = await page.locator("body").innerText();
  check("外した質問が印刷に出ない", !printed.includes("連番質問10 "));
  check("戻した質問は印刷に出る", printed.includes("連番質問11 "));
  check("外した返信だけが印刷に出ない", !printed.includes("外す回答") && printed.includes("残す回答"));
  check("外した参考情報が印刷と目次に出ない", !printed.includes("外す参考情報"));
  check(
    "外した画像だけが印刷に出ない",
    (await page.locator(".export-question img:visible").count()) === 1 &&
      (await page.locator(".export-material img:visible").count()) === 1,
  );
  check("操作 UI が印刷に出ない", (await page.locator(".export-bar:visible, .export-toggle:visible").count()) === 0);
  check(
    "質問番号が振り直される",
    (await page.locator("nav li a[href^='#q']").count()) === QUESTION_COUNT - 1 &&
      (await page.locator(`#q${QUESTION_COUNT - 1}`).count()) === 1,
  );
  check("アクセスコードが PDF に含まれない", !printed.includes(session.code));

  const pdf = await page.pdf({ preferCSSPageSize: true });
  check("PDF を生成できる", pdf.subarray(0, 5).toString() === "%PDF-", `${Math.round(pdf.length / 1024)} KB`);
  if (process.env.E2E_PDF_OUT) writeFileSync(process.env.E2E_PDF_OUT, pdf);

  await page.emulateMedia({ media: "screen" });
  await toggle('.export-material figure .export-toggle');
  await page.emulateMedia({ media: "print" });
  check(
    "参考情報の画像だけを外せる",
    (await page.locator(".export-material img:visible").count()) === 0 && (await page.locator("#m1:visible").count()) === 1,
  );

  // ---------- 保存しない・未ログイン ----------
  await page.emulateMedia({ media: "screen" });
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  check("伏せる語句をブラウザに保存しない", !stored.includes(DUMMY_NAME) && !stored.includes(DUMMY_SECRET));

  const guest = await (await browser.newContext()).newPage();
  await guest.goto(`${BASE_URL}/admin/s/${session.id}/export`);
  await guest.waitForURL(`${BASE_URL}/admin`);
  check("未ログインではログイン画面へ移動する", true);

  await context.request.delete(`${api}/${session.id}`);
  await browser.close();
  console.log(failed ? "\n=== FAILED ===" : "\n=== ALL PASS ===");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
