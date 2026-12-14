CREATE TABLE gizlets (
  repo TEXT PRIMARY KEY,
  owner TEXT NOT NULL,           -- display casing from GitHub
  name_repo TEXT NOT NULL,       -- display casing from GitHub
  repository_id INTEGER,         -- from the OIDC token, survives renames
  app_id TEXT NOT NULL,
  name TEXT NOT NULL,
  names TEXT NOT NULL DEFAULT '{}',
  description TEXT,
  descriptions TEXT NOT NULL DEFAULT '{}',
  category TEXT NOT NULL DEFAULT 'app',
  tags TEXT NOT NULL DEFAULT '[]',
  color TEXT,
  icon TEXT,                     -- asset names in latest_tag
  cover TEXT,
  screenshots TEXT NOT NULL DEFAULT '[]',
  about TEXT NOT NULL DEFAULT '{}',
  controls TEXT NOT NULL DEFAULT '[]',
  latest_tag TEXT,               -- newest release that passed its checks
  version TEXT,
  targets TEXT NOT NULL DEFAULT '[]',
  tiers TEXT NOT NULL DEFAULT '[]',
  downloads INTEGER NOT NULL DEFAULT 0,
  -- unlisted: installable by link only; listed: also in search and featured lists;
  -- blocked: not served at all.
  visibility TEXT NOT NULL DEFAULT 'unlisted',
  visibility_reason TEXT,
  -- 1 when an admin set the visibility; the checks then leave it alone.
  visibility_locked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL
, private INTEGER NOT NULL DEFAULT 0, marks TEXT NOT NULL DEFAULT '[]', rating_count INTEGER NOT NULL DEFAULT 0, rating_sum INTEGER NOT NULL DEFAULT 0, score INTEGER NOT NULL DEFAULT 0, license TEXT, links TEXT NOT NULL DEFAULT '{}', pattern TEXT, kind TEXT NOT NULL DEFAULT 'app', like_count INTEGER NOT NULL DEFAULT 0, comment_count INTEGER NOT NULL DEFAULT 0, publish INTEGER NOT NULL DEFAULT 1, web_play INTEGER NOT NULL DEFAULT 0, fame_base INTEGER NOT NULL DEFAULT 0, flame INTEGER NOT NULL DEFAULT 0, background TEXT NOT NULL DEFAULT '[]', platform TEXT, takedown_kind TEXT, takedown_reference TEXT, takedown_claimant TEXT, takedown_at INTEGER, stable_tag TEXT, previous_stable_tag TEXT);
CREATE INDEX gizlets_listed ON gizlets (visibility, updated_at DESC);
CREATE INDEX gizlets_category ON gizlets (visibility, category, updated_at DESC);
CREATE INDEX gizlets_owner ON gizlets (owner COLLATE NOCASE);
CREATE TABLE collections (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  titles TEXT NOT NULL DEFAULT '{}',
  layout TEXT NOT NULL DEFAULT 'row', -- hero | row | grid
  position INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE collection_items (
  collection_id TEXT NOT NULL REFERENCES collections (id) ON DELETE CASCADE,
  repo TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (collection_id, repo)
);
CREATE TABLE misses (
  repo TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL
);
CREATE INDEX gizlets_score ON gizlets (visibility, score DESC, updated_at DESC);
CREATE TABLE infected (
  sha256 TEXT PRIMARY KEY,
  repo TEXT NOT NULL,            -- where it was first reported
  tag TEXT NOT NULL,
  error TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE marks (
  repo TEXT NOT NULL,
  mark TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo, mark)
);
CREATE TABLE ratings (
  repo TEXT NOT NULL,
  user_id TEXT NOT NULL,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repo, user_id)
);
CREATE INDEX ratings_user ON ratings (user_id, updated_at DESC);
CREATE TABLE releases (
  repo TEXT NOT NULL,
  tag TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL,          -- pending | mirroring | checking | ready | failed
  revision INTEGER NOT NULL DEFAULT 1, -- bumped on each re-index; mirror jobs carry it
  error TEXT,
  warnings TEXT NOT NULL DEFAULT '[]', -- check findings that keep the gizlet unlisted
  spec_json TEXT NOT NULL,       -- the release's gizlet.toml, parsed (src/schema.ts)
  mirrored INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  scan TEXT,                     -- NULL (not scanned) | clean | infected; a re-index clears it (0002)
  scan_report TEXT, repository_id INTEGER, source TEXT NOT NULL DEFAULT 'github', promoted_at INTEGER, promoted_by TEXT, stable_checked_revision INTEGER,              -- JSON: engine, report_url, note, scanned_at
  PRIMARY KEY (repo, tag)
);
CREATE INDEX releases_recent ON releases (repo, published_at DESC);
CREATE INDEX releases_status ON releases (status, updated_at);
CREATE TABLE packages (
  repo TEXT NOT NULL,
  tag TEXT NOT NULL,
  file TEXT NOT NULL,            -- <id>-<version>-<target>-<tier>.gzl
  target TEXT NOT NULL,
  tier TEXT NOT NULL,
  entry TEXT NOT NULL,
  size INTEGER,                  -- known once mirrored
  sha256 TEXT,                   -- known once mirrored
  object TEXT,                   -- R2 key of the mirrored bytes sha256 describes; one per mirror attempt
  revision INTEGER NOT NULL,     -- the release revision this row belongs to
  PRIMARY KEY (repo, tag, file)
);
CREATE TABLE wants (
  handheld TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (handheld, user_id)
);
CREATE INDEX wants_user ON wants (user_id, created_at DESC);
CREATE INDEX gizlets_kind ON gizlets (visibility, kind, updated_at DESC);
CREATE TABLE links (
  id TEXT PRIMARY KEY,
  gizlet TEXT NOT NULL,
  repo TEXT NOT NULL,
  repository_id INTEGER,
  user_id TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX links_current ON links (gizlet) WHERE expires_at IS NULL;
CREATE INDEX links_gizlet ON links (gizlet, expires_at);
CREATE TABLE IF NOT EXISTS "handheld_ports" (
  handheld TEXT PRIMARY KEY NOT NULL,
  progress TEXT NOT NULL CHECK (progress IN ('developing', 'voting', 'unpicked')),
  estimated_release_date TEXT CHECK (progress = 'developing' OR estimated_release_date IS NULL)
);
CREATE TABLE status_probes (
  bucket INTEGER NOT NULL,
  host TEXT NOT NULL,
  country TEXT NOT NULL,
  probe INTEGER NOT NULL,
  city TEXT NOT NULL,
  asn INTEGER NOT NULL,
  http_status INTEGER,
  latency_ms INTEGER,
  PRIMARY KEY (bucket, host, country, probe)
) WITHOUT ROWID;
CREATE INDEX gizlets_likes ON gizlets (visibility, like_count DESC, updated_at DESC);
CREATE TABLE likes (
  repo TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo, user_id)
);
CREATE INDEX likes_user ON likes (user_id, created_at DESC);
CREATE TABLE comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  parent_id INTEGER,
  user_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_image TEXT,
  author_github TEXT,
  -- 1 when the author develops the gizlet (its owner, or an admin or maintainer of its repository).
  developer INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX comments_repo ON comments (repo, parent_id, created_at DESC);
CREATE INDEX comments_user ON comments (user_id, created_at DESC);
CREATE TABLE developers (
  login TEXT PRIMARY KEY COLLATE NOCASE,
  github_id INTEGER,
  kind TEXT,
  name TEXT,
  bio TEXT,
  blog TEXT,
  location TEXT,
  followers INTEGER,
  links TEXT NOT NULL DEFAULT '[]',
  avatar TEXT,
  checked_at INTEGER NOT NULL
);
CREATE TABLE blog_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  published_slug TEXT UNIQUE,
  published_title TEXT,
  published_summary TEXT,
  published_body TEXT,
  -- First published, kept through withdrawing so a post published again keeps its date.
  published_at INTEGER,
  -- The latest publish.
  revised_at INTEGER,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  published_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
, source_locale TEXT NOT NULL DEFAULT 'en', category TEXT NOT NULL DEFAULT 'uncategorized', tags TEXT NOT NULL DEFAULT '[]', translation_key TEXT NOT NULL DEFAULT '', published_source_locale TEXT, published_category TEXT, published_tags TEXT, published_translation_key TEXT, format TEXT NOT NULL DEFAULT 'markdown' CHECK (format IN ('markdown', 'html')), published_format TEXT NOT NULL DEFAULT 'markdown' CHECK (published_format IN ('markdown', 'html')));
CREATE INDEX blog_posts_published ON blog_posts (published_at DESC) WHERE published_slug IS NOT NULL;
CREATE TABLE blog_translations (
  post_id INTEGER NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
  translation_key TEXT NOT NULL,
  locale TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (post_id, translation_key, locale)
);
CREATE TRIGGER blog_drop_old_translations AFTER UPDATE OF translation_key, published_translation_key ON blog_posts
BEGIN
  DELETE FROM blog_translations WHERE post_id = NEW.id
    AND translation_key IS NOT NEW.translation_key AND translation_key IS NOT NEW.published_translation_key;
END;
CREATE INDEX blog_posts_category ON blog_posts (published_category, published_at DESC) WHERE published_slug IS NOT NULL;
CREATE TABLE deleted_gizlets (
  repo TEXT PRIMARY KEY,
  purged_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX deleted_gizlets_purged ON deleted_gizlets (purged_at);
CREATE TRIGGER remove_gizlet AFTER INSERT ON deleted_gizlets BEGIN
  DELETE FROM links WHERE gizlet = 'repo:' || NEW.repo OR
    (repository_id = (SELECT repository_id FROM gizlets WHERE repo = NEW.repo)
     AND NOT EXISTS (SELECT 1 FROM gizlets WHERE repo != NEW.repo AND repository_id = links.repository_id));
  DELETE FROM collection_items WHERE repo = NEW.repo;
  DELETE FROM packages WHERE repo = NEW.repo;
  DELETE FROM releases WHERE repo = NEW.repo;
  DELETE FROM marks WHERE repo = NEW.repo;
  DELETE FROM ratings WHERE repo = NEW.repo;
  DELETE FROM likes WHERE repo = NEW.repo;
  DELETE FROM comments WHERE repo = NEW.repo;
  DELETE FROM misses WHERE repo = NEW.repo;
  DELETE FROM gizlets WHERE repo = NEW.repo;
END;
CREATE TRIGGER prevent_gizlet_reindex BEFORE INSERT ON gizlets
WHEN EXISTS (SELECT 1 FROM deleted_gizlets WHERE repo = NEW.repo) BEGIN
  SELECT RAISE(ABORT, 'deleted gizlet');
END;
CREATE TRIGGER prevent_deleted_like BEFORE INSERT ON likes
WHEN EXISTS (SELECT 1 FROM deleted_gizlets WHERE repo = NEW.repo) BEGIN
  SELECT RAISE(ABORT, 'gizlet_deleted');
END;
CREATE TRIGGER prevent_deleted_comment BEFORE INSERT ON comments
WHEN EXISTS (SELECT 1 FROM deleted_gizlets WHERE repo = NEW.repo) BEGIN
  SELECT RAISE(ABORT, 'gizlet_deleted');
END;
CREATE TRIGGER prevent_deleted_rating BEFORE INSERT ON ratings
WHEN EXISTS (SELECT 1 FROM deleted_gizlets WHERE repo = NEW.repo) BEGIN
  SELECT RAISE(ABORT, 'gizlet_deleted');
END;
CREATE TRIGGER prevent_deleted_mark BEFORE INSERT ON marks
WHEN EXISTS (SELECT 1 FROM deleted_gizlets WHERE repo = NEW.repo) BEGIN
  SELECT RAISE(ABORT, 'gizlet_deleted');
END;
CREATE TRIGGER prevent_deleted_miss BEFORE INSERT ON misses
WHEN EXISTS (SELECT 1 FROM deleted_gizlets WHERE repo = NEW.repo) BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TABLE seasons (
  number INTEGER PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ends_at INTEGER,
  tiers TEXT NOT NULL,
  -- Season 0 only: when the likes, comments, ratings, listings and awesome marks from before
  -- seasons were scored into it.
  backfilled_at INTEGER,
  -- When its totals went into fame_season_users and fame_season_gizlets.
  settled_at INTEGER,
  -- When its score records were deleted, 30 days after it was settled (listings and awesome marks stay).
  purged_at INTEGER
);
CREATE TABLE fame_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  user_id TEXT,
  device_id TEXT,
  repo TEXT NOT NULL,
  -- download, like, unlike, comment, uncomment, rate, rerate, list, unlist, awesome or unawesome.
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  -- 1 when the user develops the gizlet, 0 when not; null while nobody is known (a device's download).
  author INTEGER,
  outcome TEXT NOT NULL,
  user_name TEXT,
  user_image TEXT,
  user_github TEXT,
  user_handle TEXT
);
CREATE INDEX fame_events_repo ON fame_events (repo, created_at DESC);
CREATE INDEX fame_events_user ON fame_events (user_id, created_at DESC);
CREATE INDEX fame_events_device ON fame_events (device_id, created_at DESC);
CREATE INDEX fame_events_time ON fame_events (created_at);
CREATE TABLE fame_verdicts (
  event_id INTEGER PRIMARY KEY,
  user_id TEXT,
  author INTEGER,
  outcome TEXT NOT NULL,
  judged_at INTEGER NOT NULL
);
CREATE TABLE fame_records (
  key TEXT PRIMARY KEY,
  season INTEGER NOT NULL,
  kind TEXT NOT NULL,
  repo TEXT NOT NULL,
  owner TEXT NOT NULL,
  user_id TEXT,
  user_points INTEGER NOT NULL,
  gizlet_points INTEGER NOT NULL,
  event_id INTEGER,
  day TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX fame_records_user ON fame_records (season, user_id, kind);
CREATE INDEX fame_records_owner ON fame_records (season, owner, kind);
CREATE INDEX fame_records_repo ON fame_records (repo, season);
CREATE INDEX fame_records_event ON fame_records (event_id);
CREATE TABLE fame_devices (
  device_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  linked_at INTEGER NOT NULL
);
CREATE INDEX fame_devices_user ON fame_devices (user_id);
CREATE TABLE fame_authors (
  repo TEXT NOT NULL,
  user_id TEXT NOT NULL,
  developer INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (repo, user_id)
);
CREATE TABLE fame_season_users (
  season INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  github_login TEXT,
  fame INTEGER NOT NULL,
  own INTEGER NOT NULL,
  crafted INTEGER NOT NULL,
  tier INTEGER NOT NULL,
  daily TEXT NOT NULL,
  collected INTEGER NOT NULL,
  crafted_downloads INTEGER NOT NULL,
  crafted_likes INTEGER NOT NULL,
  PRIMARY KEY (season, user_id)
);
CREATE INDEX fame_season_users_user ON fame_season_users (user_id, season);
CREATE TABLE fame_season_gizlets (
  season INTEGER NOT NULL,
  repo TEXT NOT NULL,
  owner TEXT NOT NULL,
  fame INTEGER NOT NULL,
  downloads INTEGER NOT NULL,
  likes INTEGER NOT NULL,
  comments INTEGER NOT NULL,
  ratings INTEGER NOT NULL,
  daily TEXT NOT NULL,
  PRIMARY KEY (season, repo)
);
CREATE INDEX fame_season_gizlets_owner ON fame_season_gizlets (owner, season);
CREATE TABLE fame_cards (
  user_id TEXT NOT NULL,
  season INTEGER NOT NULL,
  side TEXT NOT NULL,
  frame TEXT NOT NULL,
  version TEXT,
  object TEXT,
  rendered_at INTEGER,
  rendering_at INTEGER,
  PRIMARY KEY (user_id, season, side, frame)
);
CREATE TABLE fame_avatars (
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,
  object TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, source)
);
CREATE TABLE fame_pending (
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  after_id INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, target, user_id)
);
CREATE TABLE input_mappings (
  user_id TEXT PRIMARY KEY,
  mapping TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE blog_featured (
  post_id INTEGER PRIMARY KEY REFERENCES blog_posts(id) ON DELETE CASCADE,
  position INTEGER NOT NULL
);
CREATE TABLE hosted_gizlets (
  repo TEXT PRIMARY KEY,                      -- gizlet.io/<owner>/<slug>
  owner_user_id TEXT NOT NULL,                -- the account (Postgres "user".id)
  owner TEXT NOT NULL,                        -- the owner's handle when it was created, as typed
  slug TEXT NOT NULL,
  app_id TEXT NOT NULL,                       -- gizlet.toml's id; fixed
  name TEXT NOT NULL,                         -- shown until the first release
  repository_id INTEGER NOT NULL UNIQUE,      -- 10^12 and up, so never a GitHub repository's
  version TEXT NOT NULL,                      -- the next stable version, X.Y.Z
  next_build INTEGER NOT NULL DEFAULT 1,
  promoting_tag TEXT,                         -- set while a stable release of this tag is being reserved/checked
  promoting_at INTEGER,
  github_repository_id INTEGER UNIQUE,        -- a bound GitHub repository
  github_repo TEXT,                           -- owner/name as GitHub last named it
  github_private INTEGER,
  github_default_branch TEXT,                 -- whose pushes may upload builds
  github_branch_checked_at INTEGER,
  github_bound_by TEXT,
  github_bound_at INTEGER,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER                          -- deleted: the key and repository id stay taken
);
CREATE INDEX hosted_gizlets_owner ON hosted_gizlets (owner_user_id, created_at);
CREATE INDEX hosted_gizlets_app ON hosted_gizlets (app_id);
CREATE TABLE hosted_builds (
  repo TEXT NOT NULL,
  build INTEGER NOT NULL,
  version TEXT NOT NULL,                      -- the next version when it was opened: its tag is v<version>-dev.<build>
  status TEXT NOT NULL,                       -- uploading | submitted | expired
  toml TEXT NOT NULL,
  source TEXT NOT NULL,                       -- web | macos | windows | script | api-key | github-actions
  commit_sha TEXT,                            -- GitHub Actions builds
  created_by TEXT,                            -- account id, or the GitHub repository for Actions
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  submitted_at INTEGER, tag TEXT, upload_token_hash TEXT,
  PRIMARY KEY (repo, build)
);
CREATE INDEX hosted_builds_created ON hosted_builds (repo, created_at);
CREATE TABLE hosted_build_files (
  repo TEXT NOT NULL,
  build INTEGER NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  target TEXT,
  tier TEXT,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (repo, build, kind, path)
);
CREATE INDEX hosted_build_files_sha ON hosted_build_files (repo, sha256);
CREATE TABLE hosted_blobs (
  repo TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  parts INTEGER NOT NULL,
  object TEXT NOT NULL,                       -- R2 key
  upload_id TEXT,                             -- R2 multipart upload, while parts arrive
  complete INTEGER NOT NULL DEFAULT 0,
  verified INTEGER NOT NULL DEFAULT 0,        -- its sha256 was checked against the bytes
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo, sha256)
);
CREATE TABLE hosted_blob_parts (
  repo TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  part INTEGER NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (repo, sha256, part)
);
CREATE TABLE hosted_tags (
  repo TEXT NOT NULL,
  tag TEXT NOT NULL,
  build INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo, tag)
);
CREATE TABLE package_lineage (
  repo TEXT NOT NULL,
  tag TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  PRIMARY KEY (repo, tag, source_sha256)
);
CREATE INDEX package_lineage_sha ON package_lineage (source_sha256);
CREATE TABLE repo_upload_state (
  repo TEXT PRIMARY KEY,
  next_build INTEGER NOT NULL DEFAULT 1,
  promoting_tag TEXT,
  promoting_at INTEGER
);
CREATE INDEX gizlets_platform ON gizlets (platform, visibility, updated_at DESC);
CREATE TABLE takedowns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'dmca',
  visibility TEXT NOT NULL,
  claimant TEXT,
  reference TEXT,
  reason TEXT,
  actor TEXT,
  created_at INTEGER NOT NULL,
  reversed_at INTEGER,
  reversed_reason TEXT
);
CREATE INDEX takedowns_repo ON takedowns (repo, created_at DESC);
CREATE INDEX takedowns_owner ON takedowns (owner_key, kind, reversed_at, created_at DESC);
CREATE TABLE infringer_strikes (
  owner_key TEXT PRIMARY KEY,
  strike_count INTEGER NOT NULL DEFAULT 0,
  last_takedown_at INTEGER NOT NULL,
  blocked_at INTEGER
);
CREATE TRIGGER remove_gizlet_management AFTER INSERT ON deleted_gizlets BEGIN
  DELETE FROM links WHERE repository_id = (SELECT repository_id FROM hosted_gizlets WHERE repo = NEW.repo)
    AND NOT EXISTS (SELECT 1 FROM gizlets WHERE repo != NEW.repo AND repository_id = links.repository_id);
  DELETE FROM package_lineage WHERE repo = NEW.repo;
  DELETE FROM repo_upload_state WHERE repo = NEW.repo;
  DELETE FROM hosted_blob_parts WHERE repo = NEW.repo;
  DELETE FROM hosted_blobs WHERE repo = NEW.repo;
  DELETE FROM hosted_build_files WHERE repo = NEW.repo;
  DELETE FROM hosted_builds WHERE repo = NEW.repo;
  DELETE FROM hosted_tags WHERE repo = NEW.repo;
END;
CREATE INDEX gizlets_fame ON gizlets (visibility, flame DESC, updated_at DESC, repo ASC);

INSERT OR IGNORE INTO seasons (number, started_at, tiers) VALUES (0, CAST(strftime('%s', 'now') AS INTEGER) * 1000, '[0,100,300,800,2000,5000,10000]');
