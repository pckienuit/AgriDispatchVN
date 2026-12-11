-- G2 audit delta: publish completeness fields and mutual work completion.
-- 034 is frozen; this migration only adds columns/triggers and never rewrites existing rows.

-- SRS 1169-1170: experience requirement and hours per shift for day-rate work.
ALTER TABLE dispatch.jobs
  ADD COLUMN experience_requirement TEXT CHECK (experience_requirement IS NULL OR (btrim(experience_requirement) <> '' AND char_length(experience_requirement) <= 200)),
  ADD COLUMN shift_hours SMALLINT CHECK (shift_hours IS NULL OR (shift_hours BETWEEN 1 AND 24));

-- New publish fields are immutable with the rest of the job terms.
CREATE OR REPLACE FUNCTION dispatch.guard_job_workforce_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.wage_type, NEW.wage_amount_vnd, NEW.machine_type, NEW.required_skills,
         NEW.poster_role, NEW.task_summary, NEW.pay_due_at,
         NEW.lodging_responsibility, NEW.travel_responsibility,
         NEW.experience_requirement, NEW.shift_hours)
     IS DISTINCT FROM
     ROW(OLD.wage_type, OLD.wage_amount_vnd, OLD.machine_type, OLD.required_skills,
         OLD.poster_role, OLD.task_summary, OLD.pay_due_at,
         OLD.lodging_responsibility, OLD.travel_responsibility,
         OLD.experience_requirement, OLD.shift_hours) THEN
    RAISE EXCEPTION 'recruitment details immutable after creation' USING ERRCODE='restrict_violation';
  END IF;
  RETURN NEW;
END; $$;

-- SRS 1179: both sides confirm volume/time completion. completed_at stays the joint marker.
ALTER TABLE dispatch.offer_work
  ADD COLUMN provider_completed_at TIMESTAMPTZ,
  ADD COLUMN operator_completed_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION dispatch.guard_offer_work_update() RETURNS trigger LANGUAGE plpgsql AS $$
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
  IF OLD.started_at IS NOT NULL AND NEW.started_at IS DISTINCT FROM OLD.started_at THEN
    RAISE EXCEPTION 'joint start is immutable' USING ERRCODE='restrict_violation';
  END IF;
  IF OLD.provider_completed_at IS NOT NULL AND NEW.provider_completed_at IS DISTINCT FROM OLD.provider_completed_at THEN
    RAISE EXCEPTION 'provider completion is immutable' USING ERRCODE='restrict_violation';
  END IF;
  IF OLD.operator_completed_at IS NOT NULL AND NEW.operator_completed_at IS DISTINCT FROM OLD.operator_completed_at THEN
    RAISE EXCEPTION 'operator completion is immutable' USING ERRCODE='restrict_violation';
  END IF;
  IF OLD.completed_at IS NOT NULL AND NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
    RAISE EXCEPTION 'completion is immutable' USING ERRCODE='restrict_violation';
  END IF;
  IF OLD.completion_note IS NOT NULL AND NEW.completion_note IS DISTINCT FROM OLD.completion_note THEN
    RAISE EXCEPTION 'completion note is immutable' USING ERRCODE='restrict_violation';
  END IF;
  RETURN NEW;
END; $$;