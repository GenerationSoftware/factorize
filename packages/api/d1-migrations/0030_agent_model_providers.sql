ALTER TABLE agent_connections ADD COLUMN provider TEXT NOT NULL DEFAULT 'openai'
  CHECK (provider IN ('openai', 'cloudflare_ai_gateway'));
ALTER TABLE agent_connections ADD COLUMN gateway_account_id TEXT;
ALTER TABLE agent_connections ADD COLUMN gateway_id TEXT;
