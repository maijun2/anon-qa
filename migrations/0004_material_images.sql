-- 参考情報に画像を 1 枚添付できるようにする。既存行は NULL(画像なし)扱い。
ALTER TABLE materials ADD COLUMN image_key TEXT;
