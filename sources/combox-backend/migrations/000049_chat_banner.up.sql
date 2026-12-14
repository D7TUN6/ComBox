-- Group banner restored from boxchat legacy (room.banner_url).
--
-- Legacy boxchat rooms carry banner_url (VARCHAR(300), e.g.
-- '/uploads/room_avatars/<uuid>_<orig>'); 5 rooms in the canon DB have one.
-- The ETL (cmd/boxchat-migrate) re-uploads those files to MinIO under
-- 'boxchat-legacy/...' and stores 's3key:<key>' (or keeps an http(s) URL
-- as-is) in this column. The chat API resolves 's3key:' to a presigned GET
-- on read, same as avatar_data_url. Display-only: the client renders it as a
-- wide cover in the group info panel (kind='group' only).
ALTER TABLE chats
    ADD COLUMN IF NOT EXISTS banner_url TEXT;
