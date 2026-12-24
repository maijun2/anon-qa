import { SELF, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { cleanupExpiredSessions } from "../src/cron";
import { ADMIN_RATE_LIMIT_KEY, checkRateLimit } from "../src/realtime";
import {
  ADMIN_PASSWORD,
  BASE,
  adminLogin,
  createSession,
  enter,
  mockTurnstile,
  participantHeaders,
  postQuestion,
  postReply,
} from "./helpers";

beforeAll(() => {
  mockTurnstile();
});

describe("入室 (enter)", () => {
  it("存在しないコードは 404", async () => {
    const res = await SELF.fetch(`${BASE}/api/enter`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "XXXXXX", turnstileToken: "ok" }),
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBeTruthy();
  });

  it("Turnstile 検証に失敗すると 400", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const res = await SELF.fetch(`${BASE}/api/enter`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: session.code, turnstileToken: "bad-token" }),
    });
    expect(res.status).toBe(400);
  });

  it("正しいコード + Turnstile で entryToken を得られる(小文字コードも許容)", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const res = await SELF.fetch(`${BASE}/api/enter`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: session.code.toLowerCase(), turnstileToken: "ok" }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { entryToken: string; session: { code: string } };
    expect(data.entryToken).toBeTruthy();
    expect(data.session.code).toBe(session.code);
  });

  it("入室トークンなしでは参加者 API を呼べない", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const res = await SELF.fetch(`${BASE}/api/s/${session.code}/questions`);
    expect(res.status).toBe(401);
  });
});

describe("質問", () => {
  it("投稿 → 一覧に isMine 付きで反映される", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx, "D1 の read replica はいつ使うべき?");

    const list = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions`, { headers: participantHeaders(ctx) })
    ).json()) as { questions: Array<{ id: string; body: string; isMine: boolean }> };
    const mine = list.questions.find((q) => q.id === question.id);
    expect(mine?.body).toBe("D1 の read replica はいつ使うべき?");
    expect(mine?.isMine).toBe(true);

    // 別の参加者からは isMine = false
    const other = await enter(session.code);
    const otherList = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions`, { headers: participantHeaders(other) })
    ).json()) as { questions: Array<{ id: string; isMine: boolean }> };
    expect(otherList.questions.find((q) => q.id === question.id)?.isMine).toBe(false);
  });

  it("本人のみ編集・削除できる", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const owner = await enter(session.code);
    const other = await enter(session.code);
    const question = await postQuestion(owner);

    const editByOther = await SELF.fetch(`${BASE}/api/s/${session.code}/questions/${question.id}`, {
      method: "PATCH",
      headers: participantHeaders(other),
      body: JSON.stringify({ body: "改ざん" }),
    });
    expect(editByOther.status).toBe(403);

    const editByOwner = await SELF.fetch(`${BASE}/api/s/${session.code}/questions/${question.id}`, {
      method: "PATCH",
      headers: participantHeaders(owner),
      body: JSON.stringify({ body: "編集後の質問" }),
    });
    expect(editByOwner.status).toBe(200);

    const deleteByOther = await SELF.fetch(`${BASE}/api/s/${session.code}/questions/${question.id}`, {
      method: "DELETE",
      headers: participantHeaders(other),
    });
    expect(deleteByOther.status).toBe(403);

    const deleteByOwner = await SELF.fetch(`${BASE}/api/s/${session.code}/questions/${question.id}`, {
      method: "DELETE",
      headers: participantHeaders(owner),
    });
    expect(deleteByOwner.status).toBe(200);
  });

  it("連投は rate limit で 429 になる", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie, "ratelimit 用");
    const ctx = await enter(session.code);
    for (let i = 0; i < 5; i++) {
      await postQuestion(ctx, `質問 ${i}`);
    }
    const res = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions`, {
      method: "POST",
      headers: participantHeaders(ctx),
      body: JSON.stringify({ body: "6 件目" }),
    });
    expect(res.status).toBe(429);
  });

  it(
    "同一 IP(教室 NAT)配下の 40 クライアントが通常ペースで操作しても 429 にならない",
    { timeout: 120_000 },
    async () => {
      const cookie = await adminLogin();
      const session = await createSession(cookie, "NAT 教室想定");
      const base = await enter(session.code);
      // 教室の WiFi/NAT を想定し、全クライアントが同一 IP を共有する。
      // 入室トークンはセッション共通のため使い回し、匿名トークンのみ端末ごとに変える
      const NAT_IP = "203.0.113.40";
      const clients = Array.from({ length: 40 }, () => ({
        code: base.code,
        entryToken: base.entryToken,
        anonToken: crypto.randomUUID(),
      }));
      const headersOf = (c: (typeof clients)[number]) => ({
        ...participantHeaders(c),
        "CF-Connecting-IP": NAT_IP,
      });

      // 各自が通常ペースの上限(質問 5/60s・投票 10/60s)まで操作する
      const statuses = (
        await Promise.all(
          clients.map(async (c, i) => {
            const results: number[] = [];
            let questionId = "";
            for (let n = 0; n < 5; n++) {
              const res = await SELF.fetch(`${BASE}/api/s/${c.code}/questions`, {
                method: "POST",
                headers: headersOf(c),
                body: JSON.stringify({ body: `NAT テスト ${i}-${n}` }),
              });
              results.push(res.status);
              if (res.status === 201) {
                questionId = ((await res.json()) as { question: { id: string } }).question.id;
              }
            }
            for (let n = 0; n < 10; n++) {
              const res = await SELF.fetch(`${BASE}/api/s/${c.code}/questions/${questionId}/vote`, {
                method: n % 2 === 0 ? "PUT" : "DELETE",
                headers: headersOf(c),
              });
              results.push(res.status);
            }
            return results;
          }),
        )
      ).flat();

      expect(statuses).toHaveLength(40 * 15);
      expect(statuses).not.toContain(429);
    },
  );

  it("匿名トークンなしのリクエストは IP 単独キーで現行値の 10 倍まで許容される", async () => {
    const mkReq = (token?: string) =>
      new Request("https://example.com/", {
        headers: { "CF-Connecting-IP": "203.0.113.99", ...(token ? { "X-Anon-Token": token } : {}) },
      });
    // image バケット(limit 10)。トークンなしは 10 倍の 100 回まで許容され、101 回目で拒否
    for (let i = 0; i < 100; i++) {
      expect(await checkRateLimit(env, "LOOSE-TEST", mkReq(), "image"), `${i + 1} 回目`).toBe(true);
    }
    expect(await checkRateLimit(env, "LOOSE-TEST", mkReq(), "image")).toBe(false);

    // トークンありは複合キーが独立しており、IP 単独キーの消費と無関係に通常 limit で効く
    const token = crypto.randomUUID();
    for (let i = 0; i < 10; i++) {
      expect(await checkRateLimit(env, "LOOSE-TEST", mkReq(token), "image"), `${i + 1} 回目`).toBe(true);
    }
    expect(await checkRateLimit(env, "LOOSE-TEST", mkReq(token), "image")).toBe(false);
  });
});

describe("いいね投票", () => {
  it("同一トークンの重複投票は 1 票のまま、取り消しも可能", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx);
    const url = `${BASE}/api/s/${ctx.code}/questions/${question.id}/vote`;

    const first = (await (await SELF.fetch(url, { method: "PUT", headers: participantHeaders(ctx) })).json()) as {
      votes: number;
    };
    expect(first.votes).toBe(1);

    const second = (await (await SELF.fetch(url, { method: "PUT", headers: participantHeaders(ctx) })).json()) as {
      votes: number;
    };
    expect(second.votes).toBe(1);

    const removed = (await (
      await SELF.fetch(url, { method: "DELETE", headers: participantHeaders(ctx) })
    ).json()) as { votes: number };
    expect(removed.votes).toBe(0);
  });
});

describe("画像アップロード", () => {
  function upload(ctx: Awaited<ReturnType<typeof enter>>, file: File): Promise<Response> {
    const form = new FormData();
    form.append("file", file);
    return SELF.fetch(`${BASE}/api/s/${ctx.code}/images`, {
      method: "POST",
      headers: { "X-Entry-Token": ctx.entryToken, "X-Anon-Token": ctx.anonToken },
      body: form,
    });
  }

  it("image/* 以外は 400", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const res = await upload(ctx, new File(["hello"], "a.txt", { type: "text/plain" }));
    expect(res.status).toBe(400);
  });

  it("SVG(image/svg+xml)は XSS 対策で 400", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const res = await upload(ctx, new File([svg], "x.svg", { type: "image/svg+xml" }));
    expect(res.status).toBe(400);
  });

  it("取得した画像に nosniff とサンドボックス CSP が付く", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const up = await upload(ctx, new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
    const { imageKey } = (await up.json()) as { imageKey: string };
    const got = await SELF.fetch(`${BASE}/api/s/${ctx.code}/images/${imageKey}`);
    expect(got.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(got.headers.get("Content-Security-Policy")).toContain("sandbox");
  });

  it("5MB 超は 413", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    const res = await upload(ctx, new File([big], "big.png", { type: "image/png" }));
    expect(res.status).toBe(413);
  });

  it("正常な画像は保存され、Content-Type 付きで取得できる", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const res = await upload(ctx, new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
    expect(res.status).toBe(200);
    const { imageKey } = (await res.json()) as { imageKey: string };

    const got = await SELF.fetch(`${BASE}/api/s/${ctx.code}/images/${imageKey}`);
    expect(got.status).toBe(200);
    expect(got.headers.get("Content-Type")).toBe("image/png");
  });
});

describe("admin 認証", () => {
  it("未認証では admin API は全て 401", async () => {
    for (const [path, method] of [
      ["/api/admin/sessions", "GET"],
      ["/api/admin/sessions", "POST"],
      ["/api/admin/templates", "GET"],
      ["/api/admin/me", "GET"],
    ] as const) {
      const res = await SELF.fetch(`${BASE}${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it("パスワード誤りは 401、正しければ Cookie が発行される", async () => {
    const bad = await SELF.fetch(`${BASE}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong" }),
    });
    expect(bad.status).toBe(401);

    const cookie = await adminLogin();
    expect(cookie).toContain("admin_session=");
    const me = await SELF.fetch(`${BASE}/api/admin/me`, { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
  });

  it("パスワード誤りを連続すると 429 になり、制限超過中は正しいパスワードでも比較されず 429 のまま", async () => {
    // このバケットは IP 単位(login:${IP})で、テストの SELF.fetch は CF-Connecting-IP
    // ヘッダを明示しない限り全テスト共通の ambient IP を使う。ここでは専用のダミー IP
    // (TEST-NET-3, RFC 5737)を使い、他の adminLogin() ヘルパー呼び出しが使う ambient IP の
    // バケットを汚染しない(汚染すると、このテスト以降の ~15 箇所の adminLogin() が
    // 軒並み 429 になってしまう)。
    const headers = { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" };
    const wrongLogin = () =>
      SELF.fetch(`${BASE}/api/admin/login`, {
        method: "POST",
        headers,
        body: JSON.stringify({ password: "still-wrong" }),
      });

    let saw429 = false;
    for (let i = 0; i < 7; i++) {
      if ((await wrongLogin()).status === 429) saw429 = true;
    }
    expect(saw429).toBe(true);

    // 制限超過中は正しいパスワードでも比較自体が行われず 429(比較を先に行う旧実装では
    // ここが素通りしてしまっていた)
    const res = await SELF.fetch(`${BASE}/api/admin/login`, {
      method: "POST",
      headers,
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    expect(res.status).toBe(429);
  });

  it("rate limit の window 経過後はカウンタがリセットされ、再びログインできる", async () => {
    // admin login の本番コードが使うのと同じ DO・同じ /ratelimit エンドポイントを、
    // 実時間 60 秒を待たずに検証するため短い windowMs で直接叩く。
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(ADMIN_RATE_LIMIT_KEY));
    // windowMs は 50ms だと flaky だった: record 直後の check までに CI の cold start 等で
    // 50ms 以上かかると hit が期限切れ扱いになり allowed: false の assertion が偶発的に落ちる。
    // 500ms あれば record→check 間の遅延を実質的に吸収できる。
    const call = (mode: "check" | "record") =>
      stub
        .fetch("https://session-do/ratelimit", {
          method: "POST",
          body: JSON.stringify({ key: "login:window-test", limit: 1, windowMs: 500, mode }),
        })
        .then((r) => r.json() as Promise<{ allowed: boolean }>);

    expect((await call("check")).allowed).toBe(true);
    await call("record");
    expect((await call("check")).allowed).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await call("check")).allowed).toBe(true);
  });

  // 31 回の逐次 fetch が既定 5s を超えることがあるため明示 timeout(flaky 対策、意図は不変)
  it("攻撃 IP からの失敗連打中でも、別 IP の正規パスワードログインは成功する", { timeout: 20_000 }, async () => {
    // 単一 IP の連打は IP 別サブバケット(5 失敗/60s)で先に止まり、
    // グローバル枠(全 IP 合算 20 失敗/60s)を消費しない構造の検証
    const attackerHeaders = { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.66" };
    for (let i = 0; i < 30; i++) {
      const res = await SELF.fetch(`${BASE}/api/admin/login`, {
        method: "POST",
        headers: attackerHeaders,
        body: JSON.stringify({ password: "attacker-wrong" }),
      });
      expect([401, 429]).toContain(res.status);
    }

    const legit = await SELF.fetch(`${BASE}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.20" },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    expect(legit.status).toBe(200);
    expect(legit.headers.get("Set-Cookie")).toContain("admin_session=");
  });

  it("グローバル超過時は完全遮断ではなく指数バックオフで再試行可能になる", { timeout: 15_000 }, async () => {
    // 本番値(30s→60s→…上限 10 分)では実時間を待てないため、本番コードと同じ
    // DO エンドポイントを短い backoff 値で直接叩いて挙動を検証する
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(ADMIN_RATE_LIMIT_KEY));
    const call = (mode: "check" | "record") =>
      stub
        .fetch("https://session-do/ratelimit", {
          method: "POST",
          body: JSON.stringify({
            key: "login:backoff-test",
            limit: 2,
            windowMs: 60_000,
            mode,
            backoff: { initialMs: 500, maxMs: 5_000 },
          }),
        })
        .then((r) => r.json() as Promise<{ allowed: boolean }>);
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    // limit(2)まで失敗を記録 → 超過検知でバックオフ開始(500ms)
    await call("record");
    await call("record");
    expect((await call("check")).allowed).toBe(false);
    // バックオフ明けは窓がクリアされ、再試行できる(完全遮断ではない)
    await sleep(700);
    expect((await call("check")).allowed).toBe(true);

    // 明けて間もなく再超過するとエスカレート(500ms → 1000ms)
    await call("record");
    await call("record");
    expect((await call("check")).allowed).toBe(false);
    await sleep(700); // 初回と同じ 500ms では明けない(= エスカレートしている)
    expect((await call("check")).allowed).toBe(false);
    await sleep(700); // 1000ms 経過後は再試行可能
    expect((await call("check")).allowed).toBe(true);
  });
});

describe("SessionDO rate limit バケットの GC", () => {
  // GC の発火条件(size > 5000)を満たすため 5001 件の DO fetch を発行しており、
  // 実行環境によってはデフォルトのテストタイムアウト(5000ms)に収まらないことがあるため延長する
  it(
    "閾値超過で GC が走っても、有効期限内のカウンタはリセットされない",
    { timeout: 30_000 },
    async () => {
      const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName("gc-test-session"));
      const record = (key: string) =>
        stub.fetch("https://session-do/ratelimit", {
          method: "POST",
          body: JSON.stringify({ key, limit: 1, windowMs: 60_000, mode: "record" }),
        });
      const check = (key: string) =>
        stub
          .fetch("https://session-do/ratelimit", {
            method: "POST",
            body: JSON.stringify({ key, limit: 1, windowMs: 60_000, mode: "check" }),
          })
          .then((r) => r.json() as Promise<{ allowed: boolean }>);

      // 直前に失敗を重ねた login カウンタを想定
      await record("login:keep-me");

      // 大量の別キーを追加して GC の発火条件(size > 5000)を満たす。
      // 5001 件を一度に Promise.all すると実行環境によって重くなるため、チャンクに分けて投げる
      const dummyKeys = Array.from({ length: 5001 }, (_, i) => `dummy:${i}`);
      const chunkSize = 500;
      for (let i = 0; i < dummyKeys.length; i += chunkSize) {
        await Promise.all(dummyKeys.slice(i, i + chunkSize).map(record));
      }

      // 旧実装(buckets.clear())なら keep-me も消えて allowed: true に戻ってしまう
      expect((await check("login:keep-me")).allowed).toBe(false);
    },
  );
});

describe("講師回答・回答済み管理", () => {
  it("回答すると質問が回答済みになり、参加者にも見える", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx);

    const res = await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/questions/${question.id}/answers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ body: "公式ドキュメントの通りです" }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as { question: { isAnswered: boolean; answers: Array<{ body: string }> } };
    expect(data.question.isAnswered).toBe(true);
    expect(data.question.answers[0].body).toBe("公式ドキュメントの通りです");

    const list = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions`, { headers: participantHeaders(ctx) })
    ).json()) as { questions: Array<{ id: string; isAnswered: boolean; answers: unknown[] }> };
    const q = list.questions.find((x) => x.id === question.id);
    expect(q?.isAnswered).toBe(true);
    expect(q?.answers.length).toBe(1);
  });
});

describe("回答スレッド(参加者返信)", () => {
  interface ThreadAnswer {
    id: string;
    body: string;
    authorRole: string;
    isMine: boolean;
  }

  async function getQuestion(ctx: Awaited<ReturnType<typeof enter>>, questionId: string) {
    const list = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions`, { headers: participantHeaders(ctx) })
    ).json()) as { questions: Array<{ id: string; isAnswered: boolean; answers: ThreadAnswer[] }> };
    return list.questions.find((x) => x.id === questionId);
  }

  it("参加者が返信でき、isAnswered は変わらない。isMine は本人のみ true", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const other = await enter(session.code);
    const question = await postQuestion(ctx);

    const { answerId } = await postReply(other, question.id, "便乗質問です");

    const mine = await getQuestion(other, question.id);
    expect(mine?.isAnswered).toBe(false);
    expect(mine?.answers.length).toBe(1);
    expect(mine?.answers[0]).toMatchObject({ id: answerId, authorRole: "participant", isMine: true });

    // 質問者から見ると他人の返信(isMine=false)
    const theirs = await getQuestion(ctx, question.id);
    expect(theirs?.answers[0].isMine).toBe(false);
  });

  it("講師回答は authorRole=instructor で届き、参加者は編集・削除できない", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx);

    await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/questions/${question.id}/answers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ body: "講師回答" }),
    });
    const q = await getQuestion(ctx, question.id);
    expect(q?.answers[0].authorRole).toBe("instructor");
    expect(q?.answers[0].isMine).toBe(false);

    const patched = await SELF.fetch(
      `${BASE}/api/s/${ctx.code}/questions/${question.id}/answers/${q?.answers[0].id}`,
      { method: "PATCH", headers: participantHeaders(ctx), body: JSON.stringify({ body: "改ざん" }) },
    );
    expect(patched.status).toBe(403);
  });

  it("本人は返信を編集・削除でき、他人は 403", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const other = await enter(session.code);
    const question = await postQuestion(ctx);
    const { answerId } = await postReply(ctx, question.id);

    const byOther = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions/${question.id}/answers/${answerId}`, {
      method: "DELETE",
      headers: participantHeaders(other),
    });
    expect(byOther.status).toBe(403);

    const patched = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions/${question.id}/answers/${answerId}`, {
      method: "PATCH",
      headers: participantHeaders(ctx),
      body: JSON.stringify({ body: "編集後の返信" }),
    });
    expect(patched.status).toBe(200);
    expect((await getQuestion(ctx, question.id))?.answers[0].body).toBe("編集後の返信");

    const deleted = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions/${question.id}/answers/${answerId}`, {
      method: "DELETE",
      headers: participantHeaders(ctx),
    });
    expect(deleted.status).toBe(200);
    expect((await getQuestion(ctx, question.id))?.answers.length).toBe(0);
  });

  it("参加者は画像付き(本文空も可)で返信でき、画像は削除時に R2 からも消える", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx);

    // 返信用の画像をアップロード
    const form = new FormData();
    form.append("file", new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
    const { imageKey } = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/images`, {
        method: "POST",
        headers: { "X-Entry-Token": ctx.entryToken, "X-Anon-Token": ctx.anonToken },
        body: form,
      })
    ).json()) as { imageKey: string };

    // 本文なし・画像のみの返信が 201
    const res = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions/${question.id}/answers`, {
      method: "POST",
      headers: participantHeaders(ctx),
      body: JSON.stringify({ imageKey }),
    });
    expect(res.status).toBe(201);
    const { answerId, question: q } = (await res.json()) as {
      answerId: string;
      question: { answers: Array<{ id: string; imageKey: string | null }> };
    };
    expect(q.answers[0].imageKey).toBe(imageKey);
    expect(await env.IMAGES.get(`${session.id}/${imageKey}`)).not.toBeNull();

    // 返信削除で R2 の画像も消える
    const del = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions/${question.id}/answers/${answerId}`, {
      method: "DELETE",
      headers: participantHeaders(ctx),
    });
    expect(del.status).toBe(200);
    expect(await env.IMAGES.get(`${session.id}/${imageKey}`)).toBeNull();
  });

  it("講師も admin 画像アップロード経由で画像付き回答ができる", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx);

    const form = new FormData();
    form.append("file", new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
    const up = await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/images`, {
      method: "POST",
      headers: { Cookie: cookie },
      body: form,
    });
    expect(up.status).toBe(200);
    const { imageKey } = (await up.json()) as { imageKey: string };

    const res = await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/questions/${question.id}/answers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ imageKey }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as { question: { answers: Array<{ imageKey: string | null; authorRole: string }> } };
    expect(data.question.answers[0]).toMatchObject({ imageKey, authorRole: "instructor" });
  });

  it("admin は参加者返信をモデレーション削除できる", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx);
    const { answerId } = await postReply(ctx, question.id, "不適切な返信");

    const res = await SELF.fetch(
      `${BASE}/api/admin/sessions/${session.id}/questions/${question.id}/answers/${answerId}`,
      { method: "DELETE", headers: { Cookie: cookie } },
    );
    expect(res.status).toBe(200);
    expect((await getQuestion(ctx, question.id))?.answers.length).toBe(0);
  });

  it("終了セッションへの返信は 403、2000 文字超は 400", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx);

    const tooLong = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions/${question.id}/answers`, {
      method: "POST",
      headers: participantHeaders(ctx),
      body: JSON.stringify({ body: "あ".repeat(2001) }),
    });
    expect(tooLong.status).toBe(400);

    await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/end`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    const ended = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions/${question.id}/answers`, {
      method: "POST",
      headers: participantHeaders(ctx),
      body: JSON.stringify({ body: "終了後の返信" }),
    });
    expect(ended.status).toBe(403);
  });

  it("返信の rate limit(5 件/分)を超えると 429", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx);

    for (let i = 0; i < 5; i++) {
      await postReply(ctx, question.id, `返信 ${i + 1}`);
    }
    const res = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions/${question.id}/answers`, {
      method: "POST",
      headers: participantHeaders(ctx),
      body: JSON.stringify({ body: "6 件目" }),
    });
    expect(res.status).toBe(429);
  });
});

describe("アンケート", () => {
  async function createSurvey(cookie: string, sessionId: string, isMulti = false): Promise<string> {
    const res = await SELF.fetch(`${BASE}/api/admin/sessions/${sessionId}/surveys`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ title: "理解度は?", isMulti, options: ["ばっちり", "だいたい", "難しい"] }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { survey: { id: string } }).survey.id;
  }

  it("draft は参加者に見えず、配信後に見える", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const surveyId = await createSurvey(cookie, session.id);

    const before = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/surveys`, { headers: participantHeaders(ctx) })
    ).json()) as { surveys: unknown[] };
    expect(before.surveys.length).toBe(0);

    const publish = await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/surveys/${surveyId}/publish`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(publish.status).toBe(200);

    const after = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/surveys`, { headers: participantHeaders(ctx) })
    ).json()) as { surveys: Array<{ id: string; status: string }> };
    expect(after.surveys.find((s) => s.id === surveyId)?.status).toBe("published");
  });

  it("draft は編集でき、配信後は 400", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const surveyId = await createSurvey(cookie, session.id);
    const patch = (body: unknown) =>
      SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/surveys/${surveyId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify(body),
      });

    const edited = await patch({ title: "Module 2 の理解度は?", isMulti: true, options: ["A", "B", "C", "D"] });
    expect(edited.status).toBe(200);
    const { survey } = (await edited.json()) as {
      survey: { title: string; isMulti: boolean; options: Array<{ label: string }> };
    };
    expect(survey.title).toBe("Module 2 の理解度は?");
    expect(survey.isMulti).toBe(true);
    expect(survey.options.map((o) => o.label)).toEqual(["A", "B", "C", "D"]);

    // 選択肢 1 つは不正
    expect((await patch({ title: "x", options: ["only"] })).status).toBe(400);

    await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/surveys/${surveyId}/publish`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect((await patch({ title: "配信後", options: ["A", "B"] })).status).toBe(400);
  });

  it("単一選択は複数送信で 400、再回答で票が置き換わる", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const surveyId = await createSurvey(cookie, session.id);
    await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/surveys/${surveyId}/publish`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    const surveys = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/surveys`, { headers: participantHeaders(ctx) })
    ).json()) as { surveys: Array<{ id: string; options: Array<{ id: string }> }> };
    const options = surveys.surveys.find((s) => s.id === surveyId)!.options;

    const multi = await SELF.fetch(`${BASE}/api/s/${ctx.code}/surveys/${surveyId}/responses`, {
      method: "POST",
      headers: participantHeaders(ctx),
      body: JSON.stringify({ optionIds: [options[0].id, options[1].id] }),
    });
    expect(multi.status).toBe(400);

    const first = await SELF.fetch(`${BASE}/api/s/${ctx.code}/surveys/${surveyId}/responses`, {
      method: "POST",
      headers: participantHeaders(ctx),
      body: JSON.stringify({ optionIds: [options[0].id] }),
    });
    expect(first.status).toBe(200);

    const second = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/surveys/${surveyId}/responses`, {
        method: "POST",
        headers: participantHeaders(ctx),
        body: JSON.stringify({ optionIds: [options[1].id] }),
      })
    ).json()) as { survey: { options: Array<{ id: string; count: number }>; totalRespondents: number } };
    expect(second.survey.options.find((o) => o.id === options[0].id)?.count).toBe(0);
    expect(second.survey.options.find((o) => o.id === options[1].id)?.count).toBe(1);
    expect(second.survey.totalRespondents).toBe(1);
  });

  it("複数選択許可なら複数送信できる", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const surveyId = await createSurvey(cookie, session.id, true);
    await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/surveys/${surveyId}/publish`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    const surveys = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/surveys`, { headers: participantHeaders(ctx) })
    ).json()) as { surveys: Array<{ id: string; options: Array<{ id: string }> }> };
    const options = surveys.surveys.find((s) => s.id === surveyId)!.options;

    const res = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/surveys/${surveyId}/responses`, {
        method: "POST",
        headers: participantHeaders(ctx),
        body: JSON.stringify({ optionIds: [options[0].id, options[2].id] }),
      })
    ).json()) as { survey: { totalRespondents: number } };
    expect(res.survey.totalRespondents).toBe(1);
  });
});

describe("参考情報の画像添付", () => {
  interface Material {
    id: string;
    title: string;
    imageKey: string | null;
  }

  async function setup() {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const base = `${BASE}/api/admin/sessions/${session.id}`;
    const upload = async (): Promise<string> => {
      const form = new FormData();
      form.append("file", new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
      const res = await SELF.fetch(`${base}/images`, { method: "POST", headers: { Cookie: cookie }, body: form });
      return ((await res.json()) as { imageKey: string }).imageKey;
    };
    const send = (method: string, path: string, data?: object) =>
      SELF.fetch(`${base}/materials${path}`, {
        method,
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: data && JSON.stringify(data),
      });
    const create = async (data: object): Promise<Material> =>
      ((await (await send("POST", "", data)).json()) as { material: Material }).material;
    const current = async (): Promise<Material[]> =>
      ((await (await send("GET", "")).json()) as { materials: Material[] }).materials;
    const stored = async (key: string) => (await env.IMAGES.head(`${session.id}/${key}`)) !== null;
    return { cookie, session, upload, send, create, current, stored };
  }

  it("画像付きで登録でき、参加者にも imageKey が届く。画像なしは null", async () => {
    const { session, upload, create } = await setup();
    const imageKey = await upload();
    expect((await create({ title: "構成図", imageKey })).imageKey).toBe(imageKey);
    expect((await create({ title: "画像なし" })).imageKey).toBeNull();

    const res = await SELF.fetch(`${BASE}/api/s/${session.code}/materials`, {
      headers: participantHeaders(await enter(session.code)),
    });
    const { materials } = (await res.json()) as { materials: Material[] };
    expect(materials.map((m) => m.imageKey)).toEqual([imageKey, null]);
  });

  it("更新は 省略 = 維持 / 文字列 = 差し替え / null = 外す で、不要になった画像は R2 から消える", async () => {
    const { upload, send, create, current, stored } = await setup();
    const first = await upload();
    const second = await upload();
    const { id } = await create({ title: "手順", imageKey: first });

    expect((await send("PATCH", `/${id}`, { title: "手順(改)" })).status).toBe(200);
    expect(await current()).toMatchObject([{ title: "手順(改)", imageKey: first }]);
    expect(await stored(first)).toBe(true);

    expect((await send("PATCH", `/${id}`, { title: "手順", imageKey: second })).status).toBe(200);
    expect((await current())[0].imageKey).toBe(second);
    expect(await stored(first)).toBe(false);
    expect(await stored(second)).toBe(true);

    // 同じ画像を送り直しても消さない
    expect((await send("PATCH", `/${id}`, { title: "手順", imageKey: second })).status).toBe(200);
    expect(await stored(second)).toBe(true);

    expect((await send("PATCH", `/${id}`, { title: "手順", imageKey: null })).status).toBe(200);
    expect((await current())[0].imageKey).toBeNull();
    expect(await stored(second)).toBe(false);
  });

  it("参考情報を削除すると画像も R2 から消える", async () => {
    const { upload, send, create, current, stored } = await setup();
    const imageKey = await upload();
    const { id } = await create({ title: "削除対象", imageKey });
    expect((await send("DELETE", `/${id}`)).status).toBe(200);
    expect(await current()).toEqual([]);
    expect(await stored(imageKey)).toBe(false);
  });

  it("存在しない画像・他セッションの画像は 400 で、既存の内容を変えない", async () => {
    const { upload, send, create, current, stored } = await setup();
    const other = await setup();
    const imageKey = await upload();
    const { id } = await create({ title: "既存", imageKey });
    for (const bad of [crypto.randomUUID(), await other.upload(), "", 1]) {
      expect((await send("POST", "", { title: "不正", imageKey: bad })).status).toBe(400);
      expect((await send("PATCH", `/${id}`, { title: "不正", imageKey: bad })).status).toBe(400);
    }
    expect(await current()).toMatchObject([{ title: "既存", imageKey }]);
    expect(await stored(imageKey)).toBe(true);
  });
});

describe("テンプレート", () => {
  it("テンプレートからセッションへ参考情報・アンケート(draft)がコピーされる", async () => {
    const cookie = await adminLogin();
    const created = await SELF.fetch(`${BASE}/api/admin/templates`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        name: "AWS 研修セット",
        materials: [{ module: "Module 1", title: "IAM ドキュメント", url: "https://docs.aws.amazon.com/iam/" }],
        surveys: [{ title: "難易度は?", isMulti: false, options: ["簡単", "ちょうどよい", "難しい"] }],
      }),
    });
    expect(created.status).toBe(201);
    const template = ((await created.json()) as { template: { id: string } }).template;

    const session = await createSession(cookie, "テンプレ利用研修", template.id);
    const detail = (await (
      await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}`, { headers: { Cookie: cookie } })
    ).json()) as {
      materials: Array<{ title: string }>;
      surveys: Array<{ title: string; status: string }>;
    };
    expect(detail.materials.length).toBe(1);
    expect(detail.materials[0].title).toBe("IAM ドキュメント");
    expect(detail.surveys.length).toBe(1);
    expect(detail.surveys[0].status).toBe("draft");
  });
});

describe("セッション終了・削除", () => {
  it("終了後は投稿・投票できないが閲覧はできる", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const question = await postQuestion(ctx);

    const end = await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}/end`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(end.status).toBe(200);

    const post = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions`, {
      method: "POST",
      headers: participantHeaders(ctx),
      body: JSON.stringify({ body: "終了後の質問" }),
    });
    expect(post.status).toBe(403);

    const vote = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions/${question.id}/vote`, {
      method: "PUT",
      headers: participantHeaders(ctx),
    });
    expect(vote.status).toBe(403);

    const list = await SELF.fetch(`${BASE}/api/s/${ctx.code}/questions`, { headers: participantHeaders(ctx) });
    expect(list.status).toBe(200);
  });

  it("削除するとセッションと画像が消える", async () => {
    const cookie = await adminLogin();
    const session = await createSession(cookie);
    const ctx = await enter(session.code);
    const form = new FormData();
    form.append("file", new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }));
    const uploaded = (await (
      await SELF.fetch(`${BASE}/api/s/${ctx.code}/images`, {
        method: "POST",
        headers: { "X-Entry-Token": ctx.entryToken, "X-Anon-Token": ctx.anonToken },
        body: form,
      })
    ).json()) as { imageKey: string };

    const del = await SELF.fetch(`${BASE}/api/admin/sessions/${session.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(del.status).toBe(200);

    const meta = await SELF.fetch(`${BASE}/api/s/${ctx.code}`, { headers: participantHeaders(ctx) });
    expect(meta.status).toBe(404);

    const obj = await env.IMAGES.get(`${session.id}/${uploaded.imageKey}`);
    expect(obj).toBeNull();
  });
});

describe("Cron: 期限切れセッションの自動削除", () => {
  it("作成から 30 日を超えたセッションが D1 + R2 ごと削除される", async () => {
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    await env.DB.prepare(
      "INSERT INTO sessions (id, code, course_name, held_on, status, created_at) VALUES ('old-s', 'OLDOLD', '旧研修', '2026-06-01', 'active', ?)",
    ).bind(old).run();
    await env.DB.prepare(
      "INSERT INTO questions (id, session_id, body, token_hash, is_answered, created_at, updated_at) VALUES ('old-q', 'old-s', 'b', 'h', 0, ?, ?)",
    ).bind(old, old).run();
    await env.IMAGES.put("old-s/img1", new Uint8Array([1]));

    await cleanupExpiredSessions(env);

    const s = await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = 'old-s'").first<{ n: number }>();
    const q = await env.DB.prepare("SELECT COUNT(*) AS n FROM questions WHERE id = 'old-q'").first<{ n: number }>();
    expect(s?.n).toBe(0);
    expect(q?.n).toBe(0);
    expect(await env.IMAGES.get("old-s/img1")).toBeNull();
  });
});
