-- Run the durable WhatsApp worker every minute. The queue itself controls
-- concurrent leases and per-sender ordering. Uses existing Vault credential.
select cron.schedule(
  'botsky-whatsapp-queue',
  '* * * * *',
  $job$
  select net.http_post(
    url := 'https://skybot-ai-sales-130022.vercel.app/api/internal/whatsapp-queue-cron',
    headers := jsonb_build_object(
      'Content-Type','application/json',
      'Authorization', 'Bearer ' || (
        select decrypted_secret from vault.decrypted_secrets
        where name='botsky_cron_secret'
        order by created_at desc limit 1
      )
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 190000
  );
  $job$
);
