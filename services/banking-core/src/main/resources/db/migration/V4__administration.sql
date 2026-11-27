CREATE TABLE admin_command (
    id uuid PRIMARY KEY,
    actor_subject varchar(255) NOT NULL,
    command_key uuid NOT NULL,
    target_kind varchar(16) NOT NULL CHECK (target_kind IN ('CLIENT', 'ACCOUNT')),
    target_id uuid NOT NULL,
    desired_status varchar(16) NOT NULL CHECK (desired_status IN ('ACTIVE', 'BLOCKED')),
    identity_subject varchar(255),
    status varchar(16) NOT NULL CHECK (status IN ('PENDING', 'COMPLETE')),
    lease_token uuid,
    leased_until timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error varchar(64),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    UNIQUE (actor_subject, command_key),
    CHECK ((target_kind = 'CLIENT' AND identity_subject IS NOT NULL) OR target_kind = 'ACCOUNT'),
    CHECK ((status = 'COMPLETE') = (completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX admin_pending_target_idx ON admin_command(target_kind, target_id) WHERE status = 'PENDING';
CREATE INDEX admin_command_page_idx ON admin_command(created_at DESC, id DESC);

-- Multiple transitions can belong to one HTTP attempt. No credentials or bodies.
CREATE TABLE admin_transition (
    id uuid PRIMARY KEY,
    command_id uuid NOT NULL REFERENCES admin_command(id),
    attempt_id uuid NOT NULL,
    actor_subject varchar(255) NOT NULL,
    result_code varchar(64) NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX admin_transition_page_idx ON admin_transition(recorded_at DESC, id DESC);
