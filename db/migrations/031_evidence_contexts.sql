-- Extend private evidence metadata to support field inspections, shifts, and acceptances
-- alongside disputes, preserving existing dispute rows, immutable triggers, and private blob keys.

ALTER TABLE dispatch.evidence
  ALTER COLUMN dispute_id DROP NOT NULL,
  ADD COLUMN context_type TEXT NOT NULL DEFAULT 'DISPUTE'
    CHECK (context_type IN ('DISPUTE', 'INSPECTION', 'SHIFT', 'ACCEPTANCE')),
  ADD COLUMN booking_id UUID REFERENCES dispatch.bookings(id),
  ADD COLUMN shift_id UUID REFERENCES dispatch.shifts(id),
  ADD CONSTRAINT evidence_context_target_check CHECK (
    (context_type = 'DISPUTE' AND dispute_id IS NOT NULL AND booking_id IS NULL AND shift_id IS NULL) OR
    (context_type IN ('INSPECTION', 'ACCEPTANCE') AND booking_id IS NOT NULL AND dispute_id IS NULL AND shift_id IS NULL) OR
    (context_type = 'SHIFT' AND shift_id IS NOT NULL AND dispute_id IS NULL AND booking_id IS NULL)
  );

CREATE INDEX evidence_inspection_booking_idx
  ON dispatch.evidence (booking_id, created_at, id)
  WHERE context_type = 'INSPECTION';

CREATE INDEX evidence_acceptance_booking_idx
  ON dispatch.evidence (booking_id, created_at, id)
  WHERE context_type = 'ACCEPTANCE';

CREATE INDEX evidence_shift_idx
  ON dispatch.evidence (shift_id, created_at, id)
  WHERE context_type = 'SHIFT';

CREATE UNIQUE INDEX evidence_booking_context_dedupe_idx
  ON dispatch.evidence (context_type, booking_id, uploader_id, sha256)
  WHERE booking_id IS NOT NULL AND status IN ('PENDING', 'UPLOADED');

CREATE UNIQUE INDEX evidence_shift_dedupe_idx
  ON dispatch.evidence (shift_id, uploader_id, sha256)
  WHERE shift_id IS NOT NULL AND status IN ('PENDING', 'UPLOADED');

CREATE OR REPLACE FUNCTION dispatch.guard_evidence_insert() RETURNS trigger AS $$
BEGIN
  IF NEW.status <> 'PENDING' THEN
    RAISE EXCEPTION 'evidence must start PENDING' USING ERRCODE = '23001';
  END IF;

  IF NEW.context_type = 'DISPUTE' THEN
    IF NOT EXISTS (
      SELECT 1 FROM dispatch.disputes d
      WHERE d.id = NEW.dispute_id
        AND d.status = 'OPEN'
        AND NEW.uploader_id IN (d.claimant_id, d.respondent_id)
    ) THEN
      RAISE EXCEPTION 'evidence requires open dispute party' USING ERRCODE = '23001';
    END IF;
    IF NEW.object_key <> NEW.dispute_id::text || '/' || NEW.id::text || '/' || NEW.sha256 THEN
      RAISE EXCEPTION 'evidence object_key mismatch' USING ERRCODE = '23001';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.context_type = 'INSPECTION' THEN
    IF NOT EXISTS (
      SELECT 1 FROM dispatch.bookings b
      JOIN dispatch.package_bookings pb ON pb.booking_id = b.id
      JOIN dispatch.packages p ON p.id = pb.package_id
      WHERE b.id = NEW.booking_id
        AND b.coordinator_id = NEW.uploader_id
        AND p.coop_id = NEW.uploader_id
        AND b.state IN ('GROUPED', 'ASSIGNED')
        AND p.status IN ('OPEN', 'CLAIMED')
        AND NOT EXISTS (SELECT 1 FROM dispatch.shifts s WHERE s.package_id = p.id)
    ) THEN
      RAISE EXCEPTION 'inspection evidence requires pre-shift grouped booking coop' USING ERRCODE = '23001';
    END IF;
    IF NEW.object_key <> NEW.booking_id::text || '/' || NEW.id::text || '/' || NEW.sha256 THEN
      RAISE EXCEPTION 'evidence object_key mismatch' USING ERRCODE = '23001';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.context_type = 'SHIFT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM dispatch.shifts s
      JOIN dispatch.packages p ON p.id = s.package_id
      WHERE s.id = NEW.shift_id
        AND p.operator_id = NEW.uploader_id
        AND s.status IN ('RUNNING', 'PAUSED')
    ) THEN
      RAISE EXCEPTION 'shift evidence requires active shift operator' USING ERRCODE = '23001';
    END IF;
    IF NEW.object_key <> NEW.shift_id::text || '/' || NEW.id::text || '/' || NEW.sha256 THEN
      RAISE EXCEPTION 'evidence object_key mismatch' USING ERRCODE = '23001';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.context_type = 'ACCEPTANCE' THEN
    IF NOT EXISTS (
      SELECT 1 FROM dispatch.bookings b
      JOIN dispatch.package_bookings pb ON pb.booking_id = b.id
      JOIN dispatch.packages p ON p.id = pb.package_id
      WHERE b.id = NEW.booking_id
        AND b.state = 'ASSIGNED'
        AND p.status = 'CLAIMED'
        AND p.provider_id IS NOT NULL
        AND b.owner_id <> p.provider_id
        AND NEW.uploader_id IN (b.owner_id, p.provider_id)
        AND EXISTS (SELECT 1 FROM dispatch.shifts s WHERE s.package_id = p.id AND s.status = 'COMPLETED')
        AND NOT EXISTS (SELECT 1 FROM dispatch.disputes d WHERE d.booking_id = b.id AND d.status IN ('OPEN', 'CLOSED_UNRESOLVED'))
        AND NOT EXISTS (
          SELECT 1 FROM dispatch.acceptances a
          WHERE a.booking_id = b.id
            AND a.version = (SELECT MAX(a2.version) FROM dispatch.acceptances a2 WHERE a2.booking_id = b.id)
            AND (SELECT COUNT(*) FROM dispatch.acceptance_consents c WHERE c.booking_id = a.booking_id AND c.version = a.version) = 2
        )
    ) THEN
      RAISE EXCEPTION 'acceptance evidence requires completed shift and open acceptance' USING ERRCODE = '23001';
    END IF;
    IF NEW.object_key <> NEW.booking_id::text || '/' || NEW.id::text || '/' || NEW.sha256 THEN
      RAISE EXCEPTION 'evidence object_key mismatch' USING ERRCODE = '23001';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'unsupported evidence context' USING ERRCODE = '23001';
END;
$$ LANGUAGE plpgsql;
