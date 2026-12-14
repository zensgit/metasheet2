-- Receipts are private to Qian's authorized stock-row read. Existing executions stay unregistered.
ALTER TABLE integration_stock_prep_refresh_execution
  ADD COLUMN IF NOT EXISTS bom_review_receipts JSONB;
CREATE INDEX IF NOT EXISTS idx_stock_prep_bom_review_latest
  ON integration_stock_prep_refresh_execution (tenant_id, sheet_id, project_no, fencing_epoch DESC);
