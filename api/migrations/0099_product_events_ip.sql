ALTER TABLE product_events ADD COLUMN IF NOT EXISTS ip TEXT;
CREATE INDEX IF NOT EXISTS idx_product_events_ip_at ON product_events (ip, at DESC) WHERE ip IS NOT NULL;
