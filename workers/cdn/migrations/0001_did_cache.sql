-- DID → PDS cache and bookkeeping for the cron prune. IF NOT EXISTS so this
-- can be applied to a database that already has the tables.
CREATE TABLE IF NOT EXISTS did_cache (
  did TEXT PRIMARY KEY,
  pds_url TEXT NOT NULL,
  cached_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS did_cache_cached_at ON did_cache (cached_at);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
