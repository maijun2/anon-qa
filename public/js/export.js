// PDF 出力: 質疑応答と参考情報を配布用に整形し、ブラウザの印刷機能で PDF にする。
// 除外の選択と伏せる語句は機微な内容を含みうるため、サーバにもブラウザにも保存しない。
(() => {
  const sessionId = decodeURIComponent(location.pathname.split("/")[3] || "");
  const $ = (id) => document.getElementById(id);
  const esc = AnonQA.escapeHtml;
  const MASK = "■■■";

  const state = {
    session: null,
    questions: [],
    materials: [],
    // 除外した項目のキー(q:質問 / a:返信 / i:画像 / m:参考情報 + ID)
    excluded: new Set(),
    terms: [],
  };

  // 再描画のたびに読み直さないよう、img 要素は使い回す
  const images = new Map();

  init();

  async function init() {
    try {
      const data = await AdminQA.api(`/sessions/${encodeURIComponent(sessionId)}`);
      state.session = data.session;
      state.materials = data.materials;
      state.questions = await loadAllQuestions();
    } catch (e) {
      // 途中までの内容を PDF にしないよう、1 件でも取得に失敗したら描画しない
      $("export-status").textContent = `読み込みに失敗しました: ${e.message}`;
      return;
    }
    $("mask-terms").value = detectSecrets().join("\n");
    readTerms();
    render();
  }

  /** 古い順のカーソルで全件取得する(一括取得と違い件数の上限がない) */
  async function loadAllQuestions() {
    const all = [];
    let cursor = null;
    do {
      const params = new URLSearchParams({ sort: "old" });
      if (cursor) params.set("cursor", cursor);
      const page = await AdminQA.api(`/sessions/${encodeURIComponent(sessionId)}/questions?${params}`);
      all.push(...page.questions);
      cursor = page.nextCursor;
    } while (cursor);
    return all;
  }

  // ---------- 伏せ字 ----------

  /** 「パスワード」の直後にある値を候補として拾う。誤検出は講師が欄から消せる */
  function detectSecrets() {
    const texts = [
      ...state.questions.flatMap((q) => [q.body, ...q.answers.map((a) => a.body)]),
      ...state.materials.flatMap((m) => [m.title, m.body]),
    ];
    const found = new Set();
    for (const text of texts) {
      for (const m of (text || "").matchAll(/(?:パスワード|password)([^\S\n]*(?:[::=]|は|\n)?\s*)["'`「]?([!-;=?-~]{4,})/gi)) {
        const value = m[2].replace(/["'`]+$/, "");
        // 区切りのない英単語("password manager" 等)と URL は値とみなさない
        const looksLikeValue = /[::=は\n]/.test(m[1]) || /\d/.test(value);
        if (value.length >= 4 && looksLikeValue && !/^https?:/.test(value)) found.add(value);
      }
    }
    return [...found];
  }

  function readTerms() {
    const lines = $("mask-terms").value.split("\n").map((t) => t.trim()).filter(Boolean);
    // 長い語句から置換する(短い語句が先に当たると長い語句の残りが見えてしまう)
    state.terms = [...new Set(lines)].sort((a, b) => b.length - a.length);
  }

  /** 必ずエスケープ・リンク化より前の文字列に適用する(href に元の値を残さないため) */
  function mask(text) {
    return state.terms.reduce((s, term) => s.replaceAll(term, MASK), text || "");
  }

  // ---------- 描画 ----------

  const isOut = (key) => state.excluded.has(key);

  function toggle(key, label) {
    const out = isOut(key);
    return `<button type="button" class="export-toggle" data-key="${esc(key)}" aria-label="${esc(label)}を${out ? "戻す" : "外す"}">${out ? "除外中・戻す" : "外す"}</button>`;
  }

  const outClass = (out) => (out ? " excluded" : "");

  function bodyHtml(raw) {
    return mask(raw)
      .split(/```[^\n`]*\n?([\s\S]*?)```/)
      .map((part, i) => {
        const text = part.trim();
        if (!text) return "";
        return i % 2 ? `<pre>${esc(text)}</pre>` : `<p>${AnonQA.linkify(text)}</p>`;
      })
      .join("");
  }

  function imageHtml(ownerId, imageKey, label) {
    if (!imageKey) return "";
    const key = `i:${ownerId}`;
    return `<figure class="${outClass(isOut(key))}">${toggle(key, `${label}の画像`)}<span data-image="${esc(imageKey)}"></span></figure>`;
  }

  function imageElement(imageKey) {
    let img = images.get(imageKey);
    if (!img) {
      img = document.createElement("img");
      img.alt = "添付画像";
      img.addEventListener("load", updateStatus);
      img.addEventListener("error", updateStatus);
      img.src = `/api/s/${encodeURIComponent(state.session.code)}/images/${encodeURIComponent(imageKey)}`;
      images.set(imageKey, img);
    }
    return img;
  }

  function dayLabel(ms) {
    return new Date(ms).toLocaleDateString("ja-JP", {
      timeZone: "Asia/Tokyo", month: "long", day: "numeric", weekday: "short",
    });
  }

  function questionTitle(q) {
    const text = mask(q.body).replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim();
    return text || (q.imageKey ? "(画像のみの質問)" : "(コードのみの質問)");
  }

  function answerHtml(a, no) {
    const key = `a:${a.id}`;
    const instructor = a.authorRole === "instructor";
    const label = `${no} の${instructor ? "講師" : "参加者"}の返信`;
    return `<div class="export-answer${instructor ? "" : " participant"}${outClass(isOut(key))}">
      <header><b>${instructor ? "講師" : "参加者"}</b><time>${AnonQA.formatJst(a.createdAt)}</time>${toggle(key, label)}</header>
      ${bodyHtml(a.body)}${imageHtml(a.id, a.imageKey, label)}</div>`;
  }

  function questionHtml(q, no) {
    const key = `q:${q.id}`;
    const label = no || "除外した質問";
    // 質問と、PDF に出る最初の返信までを 1 かたまりにして改ページで離れないようにする
    const firstShown = q.answers.findIndex((a) => !isOut(`a:${a.id}`));
    const answers = q.answers.map((a) => answerHtml(a, label));
    const unanswered = !q.isAnswered && !q.answers.some((a) => a.authorRole === "instructor");
    return `<article id="${no ? no.toLowerCase() : ""}" class="export-question${outClass(isOut(key))}">
      <div class="keep"><div class="question">
        <header><b>${no || "除外"}</b><time>${AnonQA.formatJst(q.createdAt)}</time>${unanswered ? '<span class="tag">未回答</span>' : ""}${toggle(key, label)}</header>
        ${bodyHtml(q.body)}${imageHtml(q.id, q.imageKey, label)}</div>
      ${answers.slice(0, firstShown + 1).join("")}</div>
      ${answers.slice(firstShown + 1).join("")}</article>`;
  }

  function materialHtml(m, no) {
    const key = `m:${m.id}`;
    const url = mask(m.url);
    // URL 欄に URL 以外が入っていることがあるため、http(s) のときだけリンクになる linkify を通す
    const showUrl = url && !(m.body || "").includes(m.url);
    return `<div id="${no ? `m${no}` : ""}" class="export-material${outClass(isOut(key))}">
      <header><h4>${esc(mask(m.title))}</h4>${toggle(key, "参考情報")}</header>
      ${showUrl ? `<p>${AnonQA.linkify(url)}</p>` : ""}${bodyHtml(m.body)}${imageHtml(m.id, m.imageKey, "参考情報")}</div>`;
  }

  function groupBy(list, keyOf) {
    const groups = new Map();
    for (const item of list) {
      const key = keyOf(item);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return [...groups];
  }

  const moduleLabel = (name) => mask(name).replace(/^\d+_/, "") || "その他";

  function render() {
    const s = state.session;
    const shownQ = state.questions.filter((q) => !isOut(`q:${q.id}`));
    const shownM = state.materials.filter((m) => !isOut(`m:${m.id}`));
    const qNo = new Map(shownQ.map((q, i) => [q.id, `Q${i + 1}`]));
    const mNo = new Map(shownM.map((m, i) => [m.id, i + 1]));
    const course = mask(s.courseName);
    // 印刷時の既定ファイル名になる
    document.title = `質疑応答・参考情報まとめ_${course}`;

    const toc = [
      ...groupBy(shownQ, (q) => dayLabel(q.createdAt)).map(([day, list]) =>
        `<h3>${day}</h3><ol>${list.map((q) =>
          `<li><a href="#${qNo.get(q.id).toLowerCase()}"><b>${qNo.get(q.id)}</b><span>${esc(questionTitle(q))}</span></a></li>`).join("")}</ol>`),
      shownM.length
        ? `<h3>参考情報</h3><ol>${shownM.map((m) =>
          `<li><a href="#m${mNo.get(m.id)}"><b>・</b><span>${esc(mask(m.title))}</span></a></li>`).join("")}</ol>`
        : "",
    ].join("");

    const days = groupBy(state.questions, (q) => dayLabel(q.createdAt)).map(([day, list]) =>
      `<section class="${outClass(list.every((q) => !qNo.has(q.id)))}"><h2>${day}</h2>${list.map((q) => questionHtml(q, qNo.get(q.id))).join("")}</section>`).join("");

    const modules = groupBy(state.materials, (m) => m.module || "").map(([name, list]) =>
      `<section class="${outClass(list.every((m) => !mNo.has(m.id)))}"><h3>${esc(moduleLabel(name))}</h3>${list.map((m) => materialHtml(m, mNo.get(m.id))).join("")}</section>`).join("");

    const scrollY = window.scrollY;
    $("export-doc").innerHTML = `
      <h1>質疑応答・参考情報まとめ</h1>
      <p class="export-meta">${esc(course)}(${esc(s.heldOn)}) / 質問 ${shownQ.length} 件・参考情報 ${shownM.length} 件 / 時刻は日本時間<br>回答は研修実施時点の内容です。</p>
      <nav aria-label="目次"><h2>目次</h2>${toc}</nav>
      ${days}
      ${state.materials.length ? `<section class="export-materials${outClass(!shownM.length)}"><h2>参考情報</h2>${modules}</section>` : ""}`;
    for (const slot of $("export-doc").querySelectorAll("[data-image]")) {
      slot.replaceWith(imageElement(slot.dataset.image));
    }
    window.scrollTo(0, scrollY);
    updateStatus();
  }

  /** PDF に出る画像がすべて読み終わるまで保存させない(欠けた PDF を配らないため) */
  function updateStatus() {
    const shown = [...$("export-doc").querySelectorAll("img")].filter((img) => !img.closest(".excluded"));
    const loading = shown.filter((img) => !img.complete).length;
    const broken = shown.filter((img) => img.complete && !img.naturalWidth).length;
    $("print-btn").disabled = loading > 0;
    $("export-status").classList.toggle("export-error", broken > 0);
    $("export-status").textContent = loading
      ? `画像を読み込み中…(残り ${loading} 枚)`
      : broken
        ? `読み込めない画像が ${broken} 枚あります。ページを再読み込みするか、該当の画像を外してください`
        : `準備ができました(画像 ${shown.length} 枚・除外 ${state.excluded.size} 件)`;
  }

  // ---------- 操作 ----------

  $("export-doc").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".export-toggle");
    if (!btn) return;
    const key = btn.dataset.key;
    if (!state.excluded.delete(key)) state.excluded.add(key);
    render();
    // 再描画でボタンが作り直されるため、キーボード操作の位置を戻す
    $("export-doc").querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  });

  let maskTimer = null;
  function applyTerms() {
    clearTimeout(maskTimer);
    maskTimer = null;
    readTerms();
    render();
  }

  $("mask-terms").addEventListener("input", () => {
    if (!state.session) return;
    clearTimeout(maskTimer);
    maskTimer = setTimeout(applyTerms, 250);
  });

  // 入力直後の印刷(ボタン・Ctrl+P とも)で伏せ漏れしないよう、未反映の語句を先に適用する
  window.addEventListener("beforeprint", () => {
    if (maskTimer) applyTerms();
  });

  $("print-btn").addEventListener("click", () => window.print());
})();
