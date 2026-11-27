-- A durable lease, independent of the money transaction. Old workers may not
-- acknowledge or reschedule an event claimed by a newer worker.
ALTER TABLE outbox_event ADD COLUMN lease_token uuid;
ALTER TABLE outbox_event ADD COLUMN last_error varchar(64);
