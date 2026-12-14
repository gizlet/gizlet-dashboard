CREATE TABLE audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  actor_user_id TEXT,
  actor_email TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('session', 'api_key', 'admin_token')),
  actor_roles TEXT NOT NULL DEFAULT '[]',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  reason TEXT,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX audit_logs_time ON audit_logs (created_at DESC, id DESC);
CREATE INDEX audit_logs_target ON audit_logs (target_type, target_id, created_at DESC);
CREATE INDEX audit_logs_actor ON audit_logs (actor_user_id, created_at DESC);

CREATE TABLE operator_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK (target_type IN ('gizlet', 'user', 'takedown')),
  target_id TEXT NOT NULL,
  author_user_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX operator_notes_target ON operator_notes (target_type, target_id, created_at DESC);
