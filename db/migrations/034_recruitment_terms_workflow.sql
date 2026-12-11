-- G2 recruitment delta: authorized posters, versioned offer terms, work completion, manual payment acknowledgment, two-way reviews.
-- Money stays manual: the payment row records a report and a separate recipient confirmation, never a settlement flag.

-- Poster is either a machine owner (provider) or a cooperative with hiring authority. The posting account stays in provider_id.
ALTER TABLE dispatch.jobs
  ADD COLUMN poster_role TEXT NOT NULL DEFAULT 'provider' CHECK (poster_role IN ('provider', 'coop')),
  ADD COLUMN task_summary TEXT CHECK (task_summary IS NULL OR (btrim(task_summary) <> '' AND char_length(task_summary) <= 1000)),
  ADD COLUMN pay_due_at TIMESTAMPTZ,
  ADD COLUMN lodging_responsibility TEXT CHECK (lodging_responsibility IS NULL OR (btrim(lodging_responsibility) <> '' AND char_length(lodging_responsibility) <= 200)),
  ADD COLUMN travel_responsibility TEXT CHECK (travel_responsibility IS NULL OR (btrim(travel_responsibility) <> '' AND char_length(travel_responsibility) <= 200));

-- Job terms freeze at creation so an offer snapshot cannot disagree with the job row it came from.
CREATE OR REPLACE FUNCTION dispatch.guard_job_workforce_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.wage_type, NEW.wage_amount_vnd, NEW.machine_type, NEW.required_skills,
         NEW.poster_role, NEW.task_summary, NEW.pay_due_at,
         NEW.lodging_responsibility, NEW.travel_responsibility)
     IS DISTINCT FROM
     ROW(OLD.wage_type, OLD.wage_amount_vnd, OLD.machine_type, OLD.required_skills,
         OLD.poster_role, OLD.task_summary, OLD.pay_due_at,
         OLD.lodging_responsibility, OLD.travel_responsibility) THEN
    RAISE EXCEPTION 'recruitment details immutable after creation' USING ERRCODE='restrict_violation';
  END IF;
  RETURN NEW;
END; $$;

-- Withdrawal and close reasons are history, not status.
ALTER TABLE dispatch.recruitment_events ADD COLUMN reason TEXT
  CHECK (reason IS NULL OR (btrim(reason) <> '' AND char_length(reason) <= 500));

ALTER TABLE dispatch.offers
  ADD COLUMN terms_version INTEGER NOT NULL DEFAULT 0 CHECK (terms_version >= 0),
  ADD COLUMN terms_effective_version INTEGER CHECK (terms_effective_version IS NULL OR terms_effective_version >= 1),
  ADD CONSTRAINT offers_terms_effective_le_current CHECK (terms_effective_version IS NULL OR terms_effective_version <= terms_version);

-- Terms versions are snapshots. A later version governs nothing until both parties consent to that exact version.
CREATE TABLE dispatch.offer_term_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id UUID NOT NULL REFERENCES dispatch.offers (id),
  version INTEGER NOT NULL CHECK (version >= 1),
  terms JSONB NOT NULL CHECK (jsonb_typeof(terms) = 'object'),
  proposed_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT offer_term_versions_key UNIQUE (offer_id, version)
);

CREATE TABLE dispatch.offer_term_consents (
  offer_id UUID NOT NULL,
  version INTEGER NOT NULL,
  party TEXT NOT NULL CHECK (party IN ('provider', 'operator')),
  actor_id UUID NOT NULL,
  consented_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (offer_id, version, party),
  CONSTRAINT offer_term_consents_version_fk FOREIGN KEY (offer_id, version)
    REFERENCES dispatch.offer_term_versions (offer_id, version)
);

CREATE TRIGGER offer_term_versions_append_only BEFORE UPDATE OR DELETE ON dispatch.offer_term_versions
  FOR EACH ROW EXECUTE FUNCTION dispatch.forbid_append_only();
CREATE TRIGGER offer_term_consents_append_only BEFORE UPDATE OR DELETE ON dispatch.offer_term_consents
  FOR EACH ROW EXECUTE FUNCTION dispatch.forbid_append_only();

-- Work milestones: both sides confirm start, either side records completion. Completion is not payment.
CREATE TABLE dispatch.offer_work (
  offer_id UUID PRIMARY KEY REFERENCES dispatch.offers (id),
  provider_started_at TIMESTAMPTZ,
  operator_started_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  completed_by UUID,
  completion_note TEXT CHECK (completion_note IS NULL OR (btrim(completion_note) <> '' AND char_length(completion_note) <= 500)),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT offer_work_start_order CHECK (started_at IS NULL OR (provider_started_at IS NOT NULL AND operator_started_at IS NOT NULL)),
  CONSTRAINT offer_work_complete_marker CHECK ((completed_at IS NULL) = (completed_by IS NULL)),
  CONSTRAINT offer_work_complete_after_start CHECK (completed_at IS NULL OR started_at IS NOT NULL)
);

-- Payer reports the manual transfer; the payee confirms receipt. No escrow, no automatic reconciliation.
CREATE TABLE dispatch.offer_payments (
  offer_id UUID PRIMARY KEY REFERENCES dispatch.offers (id),
  amount_vnd BIGINT NOT NULL CHECK (amount_vnd > 0),
  reported_by UUID NOT NULL,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_by UUID,
  confirmed_at TIMESTAMPTZ,
  CONSTRAINT offer_payment_confirm_marker CHECK ((confirmed_at IS NULL) = (confirmed_by IS NULL))
);

CREATE FUNCTION dispatch.guard_offer_work_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.offer_id IS DISTINCT FROM OLD.offer_id THEN
    RAISE EXCEPTION 'offer_work offer is immutable' USING ERRCODE='restrict_violation';
  END IF;
  IF OLD.provider_started_at IS NOT NULL AND NEW.provider_started_at IS DISTINCT FROM OLD.provider_started_at THEN
    RAISE EXCEPTION 'provider start is immutable' USING ERRCODE='restrict_violation';
  END IF;
  IF OLD.operator_started_at IS NOT NULL AND NEW.operator_started_at IS DISTINCT FROM OLD.operator_started_at THEN
    RAISE EXCEPTION 'operator start is immutable' USING ERRCODE='restrict_violation';
  END IF;
  IF OLD.completed_at IS NOT NULL AND NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
    RAISE EXCEPTION 'completion is immutable' USING ERRCODE='restrict_violation';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER offer_work_update_guard BEFORE UPDATE ON dispatch.offer_work
  FOR EACH ROW EXECUTE FUNCTION dispatch.guard_offer_work_update();
CREATE TRIGGER offer_work_no_delete BEFORE DELETE ON dispatch.offer_work
  FOR EACH ROW EXECUTE FUNCTION dispatch.forbid_append_only();

CREATE FUNCTION dispatch.guard_offer_payment_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.offer_id, NEW.amount_vnd, NEW.reported_by, NEW.reported_at)
     IS DISTINCT FROM ROW(OLD.offer_id, OLD.amount_vnd, OLD.reported_by, OLD.reported_at) THEN
    RAISE EXCEPTION 'offer payment report is immutable' USING ERRCODE='restrict_violation';
  END IF;
  IF OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at THEN
    RAISE EXCEPTION 'offer payment confirmation is immutable' USING ERRCODE='restrict_violation';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER offer_payments_update_guard BEFORE UPDATE ON dispatch.offer_payments
  FOR EACH ROW EXECUTE FUNCTION dispatch.guard_offer_payment_update();
CREATE TRIGGER offer_payments_no_delete BEFORE DELETE ON dispatch.offer_payments
  FOR EACH ROW EXECUTE FUNCTION dispatch.forbid_append_only();

-- One review per party per accepted engagement with a confirmed payment. No automatic penalty follows from a rating.
CREATE TABLE dispatch.recruitment_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id UUID NOT NULL REFERENCES dispatch.offers (id),
  author_id UUID NOT NULL,
  subject_id UUID NOT NULL,
  author_party TEXT NOT NULL CHECK (author_party IN ('provider', 'operator')),
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT CHECK (comment IS NULL OR (btrim(comment) <> '' AND char_length(comment) <= 1000)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recruitment_reviews_one_per_party UNIQUE (offer_id, author_party),
  CONSTRAINT recruitment_reviews_parties_differ CHECK (author_id <> subject_id)
);
CREATE TRIGGER recruitment_reviews_append_only BEFORE UPDATE OR DELETE ON dispatch.recruitment_reviews
  FOR EACH ROW EXECUTE FUNCTION dispatch.forbid_append_only();
