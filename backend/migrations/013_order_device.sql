-- The device that authorised a held transfer.
--
-- Spec: B-7.5, B-8.7. Found by driving the API: a transfer large enough to be
-- held is accepted with the PIN verified and *dispatched half an hour later by
-- a worker*, with no user present. Without the device recorded here, the
-- new-device spending cap could not be applied to that debit at all -- so a
-- brand-new device was refused a GBP 20,000-equivalent purchase outright but
-- could move the cooling-off threshold amount by waiting thirty minutes.
--
-- Nullable because an order accepted before this column existed has no device,
-- and because a future server-initiated transfer legitimately has none.
ALTER TABLE transfer_orders
  ADD COLUMN device_id uuid REFERENCES devices(id) ON DELETE SET NULL;

COMMENT ON COLUMN transfer_orders.device_id IS
  'Device whose session accepted the transfer; carried to the dispatch debit so the new-device cap (B-7.5) survives the cooling-off.';
