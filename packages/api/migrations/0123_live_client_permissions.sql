ALTER TABLE app.oauth_installations ADD COLUMN live_scopes text[] NOT NULL DEFAULT '{}';
