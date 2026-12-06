CREATE TABLE harbor.account_reset_credit_bindings(
  account_id TEXT PRIMARY KEY REFERENCES harbor.accounts(id),
  identity_epoch BIGINT NOT NULL,
  subject_ref TEXT NOT NULL CHECK(subject_ref ~ '^[a-f0-9]{64}$'),
  observed BIGINT NOT NULL,
  available_count INTEGER CHECK(available_count>=0)
);
CREATE INDEX account_reset_credit_bindings_subject ON harbor.account_reset_credit_bindings(subject_ref);
CREATE TABLE harbor.account_reset_credit_operations(
  id UUID PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES harbor.accounts(id),
  department_id TEXT NOT NULL REFERENCES harbor.departments(id),
  identity_epoch BIGINT NOT NULL,
  subject_ref TEXT NOT NULL CHECK(subject_ref ~ '^[a-f0-9]{64}$'),
  status TEXT NOT NULL CHECK(status IN ('pending','reset','alreadyRedeemed','nothingToReset','noCredit')),
  refresh TEXT CHECK(refresh IN ('read','failed','not_required','stale_identity')),
  created BIGINT NOT NULL,
  updated BIGINT NOT NULL,
  CHECK((status='pending')=(refresh IS NULL))
);
CREATE UNIQUE INDEX account_reset_credits_subject_pending ON harbor.account_reset_credit_operations(subject_ref)
  WHERE status='pending';
CREATE INDEX account_reset_credits_account_pending ON harbor.account_reset_credit_operations(account_id,created DESC)
  WHERE status='pending';
