-- Calls the send-apns edge function for every new notification.
-- Before applying, store two secrets in Vault (Dashboard > Project Settings > Vault, or SQL):
--   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
--   select vault.create_secret('<random string, same as WEBHOOK_SECRET>', 'webhook_secret');

create extension if not exists pg_net with schema extensions;

create function public.push_on_notification() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  base_url text := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url');
  secret   text := (select decrypted_secret from vault.decrypted_secrets where name = 'webhook_secret');
begin
  perform net.http_post(
    url     := base_url || '/functions/v1/send-apns',
    headers := jsonb_build_object('content-type', 'application/json', 'x-webhook-secret', secret),
    body    := jsonb_build_object('type', 'INSERT', 'table', 'notifications', 'schema', 'public',
                                  'record', to_jsonb(new))
  );
  return new;
end $$;

create trigger notifications_push after insert on public.notifications
  for each row execute function public.push_on_notification();
