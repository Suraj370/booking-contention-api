-- 001_init: core inventory and booking tables.
-- Executed inside a single transaction by the migration runner (src/db/migrate.ts);
-- do not add BEGIN/COMMIT here.

-- General Admission inventory: one row per show, a single counter that every
-- booking decrements. This is the deliberate "hot row" for contention testing.
CREATE TABLE show_inventory (
    show_id         INT PRIMARY KEY,
    available_seats INT NOT NULL CHECK (available_seats >= 0),
    version         INT NOT NULL DEFAULT 1
);

-- Assigned seating: one row per physical seat (A1, A2, ...). Non-fungible, so
-- contention is per-seat rather than per-show.
CREATE TABLE show_seats (
    show_id      INT          NOT NULL,
    seat_id      VARCHAR(10)  NOT NULL,
    status       VARCHAR(20)  NOT NULL DEFAULT 'AVAILABLE'
                 CONSTRAINT show_seats_status_check
                 CHECK (status IN ('AVAILABLE', 'LOCKED', 'BOOKED')),
    locked_by    VARCHAR(64),
    locked_until TIMESTAMPTZ,
    version      INT          NOT NULL DEFAULT 1,
    PRIMARY KEY (show_id, seat_id)
);

-- Lets a sweeper find expired holds without scanning every seat.
CREATE INDEX show_seats_expiring_locks_idx
    ON show_seats (locked_until)
    WHERE status = 'LOCKED';

CREATE TABLE bookings (
    id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key VARCHAR(64)  UNIQUE NOT NULL,
    show_id         INT          NOT NULL,
    user_id         VARCHAR(64)  NOT NULL,
    seat_ids        TEXT[]       NOT NULL CHECK (cardinality(seat_ids) > 0),
    status          VARCHAR(20)  NOT NULL,
    created_at      TIMESTAMPTZ  DEFAULT NOW()
);

CREATE INDEX bookings_show_id_idx ON bookings (show_id);
CREATE INDEX bookings_user_id_created_at_idx ON bookings (user_id, created_at DESC);
