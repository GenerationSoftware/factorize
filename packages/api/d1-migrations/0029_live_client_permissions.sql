-- Owner-approved additions are applied to the active connection at request time,
-- independently of the original OAuth token scopes.
ALTER TABLE oauth_installations ADD COLUMN live_scopes TEXT NOT NULL DEFAULT '[]';
