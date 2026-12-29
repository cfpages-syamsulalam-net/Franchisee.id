ALTER TABLE franchise_assets ADD COLUMN order_id TEXT;

CREATE INDEX idx_franchise_assets_order_id ON franchise_assets(order_id);
