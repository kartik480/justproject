-- Stops one transaction reference being recorded on two withdrawals.
-- Records without a reference (NULL) are not affected.
ALTER TABLE private_withdrawals.withdrawals
  ADD UNIQUE INDEX uq_withdrawals_payment_reference (payment_reference);
