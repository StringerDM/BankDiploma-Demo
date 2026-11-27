CREATE TABLE received_event (
    event_id uuid PRIMARY KEY,
    fingerprint char(64) NOT NULL,
    payload jsonb NOT NULL,
    received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE notification (
    id uuid PRIMARY KEY,
    event_id uuid NOT NULL REFERENCES received_event(event_id),
    recipient_subject varchar(255) NOT NULL,
    transfer_id uuid NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9000000000000000),
    currency char(3) NOT NULL CHECK (currency = 'RUB'),
    recorded_at timestamptz NOT NULL,
    received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    read_at timestamptz,
    UNIQUE(event_id, recipient_subject)
);
CREATE INDEX notification_owner_page_idx ON notification(recipient_subject, received_at DESC, id DESC);
CREATE TABLE audit_event (
    attempt_id uuid PRIMARY KEY,
    subject varchar(255),
    action varchar(64) NOT NULL,
    result_code varchar(64) NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
