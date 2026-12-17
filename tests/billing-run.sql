-- psql -X -v ON_ERROR_STOP=1 -f tests/billing-run.sql on a fresh, isolated test database only.
\set ON_ERROR_STOP on
\ir fixtures/jobs-schema.sql
\ir fixtures/billing-schema.sql
\ir ../supabase/migrations/0010_referrals.sql
\ir ../supabase/migrations/0017_payments.sql
\ir ../supabase/migrations/0027_reserve_thumbs_grants.sql
\ir ../supabase/migrations/0030_gifts.sql
\ir ../supabase/migrations/20261217194000_claim_and_grants.sql
\ir ../supabase/migrations/20261217194100_payment_orders.sql
\ir billing-claims.sql
\ir billing-orders.sql
