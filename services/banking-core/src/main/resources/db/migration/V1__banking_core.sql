CREATE TABLE client (
    id uuid PRIMARY KEY,
    identity_subject varchar(255) NOT NULL UNIQUE,
    display_name varchar(200) NOT NULL,
    status varchar(16) NOT NULL CHECK (status IN ('ACTIVE', 'BLOCKED'))
);

-- Minor units: integer kopecks, below the exact integer limit of JavaScript.
CREATE TABLE account (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES client(id),
    currency char(3) NOT NULL DEFAULT 'RUB' CHECK (currency = 'RUB'),
    status varchar(16) NOT NULL CHECK (status IN ('ACTIVE', 'BLOCKED')),
    opening_balance_minor bigint NOT NULL CHECK (opening_balance_minor BETWEEN 0 AND 9000000000000000),
    balance_minor bigint NOT NULL CHECK (balance_minor BETWEEN 0 AND 9000000000000000)
);
CREATE INDEX account_owner_idx ON account(owner_id, id);

CREATE TABLE transfer (
    id uuid PRIMARY KEY,
    initiator_id uuid NOT NULL REFERENCES client(id),
    source_account_id uuid NOT NULL REFERENCES account(id),
    destination_account_id uuid NOT NULL REFERENCES account(id),
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9000000000000000),
    currency char(3) NOT NULL CHECK (currency = 'RUB'),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (source_account_id <> destination_account_id),
    UNIQUE (id, initiator_id)
);

-- A reservation cannot commit without its successful transfer. The deferred FK
-- permits reserving the key BEFORE taking account locks, in the same transaction.
CREATE TABLE request_result (
    initiator_id uuid NOT NULL REFERENCES client(id),
    client_key uuid NOT NULL,
    request_fingerprint char(64) NOT NULL,
    transfer_id uuid NOT NULL UNIQUE,
    PRIMARY KEY (initiator_id, client_key),
    FOREIGN KEY (transfer_id, initiator_id) REFERENCES transfer(id, initiator_id)
        DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE entry (
    id uuid PRIMARY KEY,
    transfer_id uuid NOT NULL REFERENCES transfer(id),
    account_id uuid NOT NULL REFERENCES account(id),
    delta_minor bigint NOT NULL CHECK (delta_minor <> 0),
    recorded_at timestamptz NOT NULL,
    UNIQUE (transfer_id, account_id)
);
CREATE INDEX entry_history_idx ON entry(account_id, recorded_at DESC, id DESC);

CREATE TABLE outbox_event (
    id uuid PRIMARY KEY,
    transfer_id uuid NOT NULL UNIQUE REFERENCES transfer(id),
    event_type varchar(64) NOT NULL,
    event_version integer NOT NULL CHECK (event_version > 0),
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    delivery_status varchar(16) NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING', 'DELIVERED')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX outbox_pending_idx ON outbox_event(next_attempt_at, id) WHERE delivery_status = 'PENDING';

-- No FK to transfer: failures have no committed transfer. No raw token/request.
CREATE TABLE audit_event (
    attempt_id uuid PRIMARY KEY,
    subject varchar(255),
    action varchar(64) NOT NULL,
    object_id uuid,
    result_code varchar(64) NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
