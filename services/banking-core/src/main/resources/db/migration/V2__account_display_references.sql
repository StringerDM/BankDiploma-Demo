ALTER TABLE account ADD COLUMN display_reference varchar(40);
UPDATE account SET display_reference = 'D-' || upper(replace(id::text, '-', ''));
ALTER TABLE account ALTER COLUMN display_reference SET NOT NULL;
ALTER TABLE account ALTER COLUMN display_reference SET DEFAULT ('D-' || upper(replace(gen_random_uuid()::text, '-', '')));
ALTER TABLE account ADD CONSTRAINT account_reference_unique UNIQUE (display_reference);
ALTER TABLE account ADD CONSTRAINT account_reference_format CHECK (display_reference ~ '^[A-Z0-9-]{3,40}$');
ALTER TABLE account ADD COLUMN display_name varchar(80) NOT NULL DEFAULT 'Счёт';
