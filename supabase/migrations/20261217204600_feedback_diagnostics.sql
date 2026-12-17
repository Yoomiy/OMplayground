-- Existing feedback RLS applies. Old clients and reports without logs omit this column.
alter table public.feedback_reports add column diagnostics jsonb
  constraint feedback_diagnostics_bounded check (
    diagnostics is null or (
      jsonb_typeof(diagnostics) = 'object'
      and diagnostics ? 'events'
      and jsonb_typeof(diagnostics->'events') = 'array'
      and jsonb_array_length(diagnostics->'events') <= 50
      -- jsonb::text includes whitespace absent from compact browser JSON.
      and octet_length(diagnostics::text) <= 20480
    )
  );
