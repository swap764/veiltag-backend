-- Veil Tag backend schema (also auto-created by server.js on startup)
CREATE TABLE IF NOT EXISTS builds (
  id SERIAL PRIMARY KEY,
  version_code INTEGER NOT NULL,
  version_name TEXT NOT NULL,
  keystore_sha256 TEXT NOT NULL,
  apk_sha256 TEXT,
  download_url TEXT,
  min_version_code INTEGER NOT NULL DEFAULT 1,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bans (
  id SERIAL PRIMARY KEY,
  player_id TEXT,
  username TEXT,
  device_id TEXT,
  keystore_sha256 TEXT,
  reason TEXT NOT NULL,
  permanent BOOLEAN NOT NULL DEFAULT TRUE,
  banned_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS mods (
  id SERIAL PRIMARY KEY,
  player_id TEXT NOT NULL UNIQUE,
  note TEXT,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS announcements (
  id SERIAL PRIMARY KEY,
  message TEXT NOT NULL,
  target_server TEXT NOT NULL DEFAULT '*',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
