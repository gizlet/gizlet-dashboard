CREATE TABLE status_probes (
  bucket INTEGER NOT NULL,
  host TEXT NOT NULL,
  country TEXT NOT NULL,
  probe INTEGER NOT NULL,
  region TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL,
  asn INTEGER NOT NULL,
  http_status INTEGER,
  latency_ms INTEGER,
  PRIMARY KEY (bucket, host, country, probe)
) WITHOUT ROWID;
