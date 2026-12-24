import { errorJson, json } from "./http";
import type { Env, SessionRow } from "./types";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// ラスタ画像のみ許可。SVG(image/svg+xml)はスクリプトを内包でき、同一オリジンで
// 配信すると格納型 XSS になるため除外する。
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function r2Key(sessionId: string, imageId: string): string {
  return `${sessionId}/${imageId}`;
}

export async function uploadImage(request: Request, env: Env, session: SessionRow): Promise<Response> {
  let file: unknown;
  try {
    file = (await request.formData()).get("file");
  } catch {
    return errorJson("multipart/form-data で file を送信してください", 400);
  }
  if (!(file instanceof File)) return errorJson("multipart/form-data で file を送信してください", 400);
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    return errorJson("画像は PNG / JPEG / GIF / WebP 形式のみアップロードできます", 400);
  }
  if (file.size > MAX_IMAGE_BYTES) return errorJson("画像は 1 枚 5MB 以下にしてください", 413);

  const imageId = crypto.randomUUID();
  await env.IMAGES.put(r2Key(session.id, imageId), await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type },
  });
  return json({ imageKey: imageId });
}

export async function getImage(env: Env, session: SessionRow, imageId: string): Promise<Response> {
  const obj = await env.IMAGES.get(r2Key(session.id, imageId));
  if (!obj) return errorJson("画像が見つかりません", 404);
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream",
      "Cache-Control": "private, max-age=3600",
      // 多層防御: MIME スニフィング抑止 + 万一の埋め込みスクリプトを無効化
      // (アップロード時に SVG を弾いた上での二重の保険)
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}

/** 指定セッションの画像として R2 に存在するか(他セッションのキーや誤ったキーの登録を防ぐ) */
export async function imageExists(env: Env, sessionId: string, imageId: string): Promise<boolean> {
  return (await env.IMAGES.head(r2Key(sessionId, imageId))) !== null;
}

export async function deleteImage(env: Env, sessionId: string, imageId: string | null): Promise<void> {
  if (imageId) await env.IMAGES.delete(r2Key(sessionId, imageId));
}

/**
 * 質問に紐づく全画像(質問本体 + 返信の添付)を R2 から削除する。
 * answers は質問削除時に FK CASCADE で消えるため、必ず質問行の削除より前に呼ぶこと。
 */
export async function deleteQuestionImages(
  env: Env,
  sessionId: string,
  questionId: string,
  questionImageKey: string | null,
): Promise<void> {
  await deleteImage(env, sessionId, questionImageKey);
  const answers = await env.DB.prepare(
    "SELECT image_key FROM answers WHERE question_id = ? AND image_key IS NOT NULL",
  )
    .bind(questionId)
    .all<{ image_key: string }>();
  for (const a of answers.results) {
    await deleteImage(env, sessionId, a.image_key);
  }
}

export async function deleteSessionImages(env: Env, sessionId: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await env.IMAGES.list({ prefix: `${sessionId}/`, cursor });
    if (listed.objects.length > 0) {
      await env.IMAGES.delete(listed.objects.map((o) => o.key));
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}
