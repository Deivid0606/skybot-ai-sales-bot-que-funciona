import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * The HTTP ingress writes each inbound message before acknowledging Meta.
 * No AI, contact lookups, or media downloads occur in this request.
 * A duplicate Meta delivery has the same event_key and is ignored.
 */
export async function enqueueWhatsAppWebhook(payload: unknown): Promise<number> {
  if (!payload || typeof payload !== "object") throw new Error("Invalid webhook payload");
  const entries = (payload as { entry?: unknown }).entry;
  if (!Array.isArray(entries)) return 0;
  let enqueued = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const source = entry as { id?: string; changes?: unknown[] };
    for (const change of source.changes ?? []) {
      if (!change || typeof change !== "object") continue;
      const item = change as { field?: string; value?: Record<string, unknown> };
      const value = item.value;
      const phoneNumberId = String((value?.metadata as {phone_number_id?: string} | undefined)?.phone_number_id ?? "").trim();
      if (!phoneNumberId || !Array.isArray(value?.messages)) continue;

      for (const message of value.messages) {
        if (!message || typeof message !== "object") continue;
        const incoming = message as { id?: string; from?: string };
        if (!incoming.id || !incoming.from) continue;

        const isolated = {
          entry: [{
            id: source.id,
            changes: [{
              field: item.field ?? "messages",
              value: {
                metadata: value.metadata,
                contacts: value.contacts,
                messages: [message],
              },
            }],
          }],
        };
        const row = {
          event_key: `${phoneNumberId}:${incoming.id}`,
          phone_number_id: phoneNumberId,
          sender_phone: String(incoming.from).replace(/\D/g, ""),
          payload: isolated,
        };
        // Unique event_key prevents Meta retries and overlapping HTTP requests
        // from queuing the same WhatsApp message multiple times.
        const { error } = await (supabaseAdmin as any)
          .from("botsky_webhook_jobs")
          .upsert(row, { onConflict: "event_key", ignoreDuplicates: true });
        if (error) throw error; // 503 => Meta retries; never acknowledge a failed insert.
        enqueued++;
      }
    }
  }
  return enqueued;
}

type WebhookJob = {
  id: number;
  payload: unknown;
  attempts: number;
};

async function processWhatsAppQueueOnce() {
  const { data, error } = await (supabaseAdmin as any)
    .rpc("botsky_claim_webhook_jobs", { p_limit: 4 });
  if (error) throw error;

  const jobs = (data ?? []) as WebhookJob[];
  const results = await Promise.allSettled(jobs.map(async (job) => {
    try {
      const { handleWhatsAppWebhook } = await import("@/lib/whatsapp-webhook.server");
      await handleWhatsAppWebhook(job.payload as Parameters<typeof handleWhatsAppWebhook>[0]);
      const { error: completedError } = await (supabaseAdmin as any)
        .from("botsky_webhook_jobs")
        .update({
          status: "done", completed_at: new Date().toISOString(),
          leased_until: null, last_error: null, updated_at: new Date().toISOString(),
        }).eq("id", job.id).eq("status", "processing").eq("attempts", job.attempts);
      if (completedError) throw completedError;
      return { id: job.id, status: "done" };
    } catch (cause) {
      const terminal = job.attempts >= 6;
      const delaySeconds = Math.min(900, 30 * Math.pow(2, Math.min(job.attempts, 5)));
      const next = new Date(Date.now() + delaySeconds * 1000).toISOString();
      const { error: updateError } = await (supabaseAdmin as any)
        .from("botsky_webhook_jobs")
        .update({
          status: terminal ? "dead" : "retry",
          leased_until: null, available_at: next,
          last_error: String(cause instanceof Error ? cause.message : cause).slice(0, 900),
          updated_at: new Date().toISOString(),
        }).eq("id", job.id).eq("status", "processing").eq("attempts", job.attempts);
      if (updateError) {
        console.error("[BOT_SKY_QUEUE_UPDATE_FAILED]", { id: job.id, error: updateError.message });
        throw updateError;
      }
      console.error("[BOT_SKY_QUEUE_PROCESSING_FAILED]", {
        jobId: job.id, attempts: job.attempts, terminal,
        error: cause instanceof Error ? cause.message : String(cause),
      });
      return { id: job.id, status: terminal ? "dead" : "retry" };
    }
  }));

  const completed = results.filter(item => item.status === "fulfilled" && item.value.status === "done").length;
  const failed = results.filter(item => item.status === "rejected").length;
  return { claimed: jobs.length, completed, failed };
}

/**
 * Drain in bounded batches. One invocation can work through several messages
 * instead of leaving high-traffic stores with a multi-hour backlog.
 * The database caps total active leases across overlapping cron invocations.
 */
export async function processWhatsAppQueueBatch() {
  const start = Date.now();
  const totals = { claimed: 0, completed: 0, failed: 0, rounds: 0 };
  while (Date.now() - start < 150_000 && totals.rounds < 20) {
    const round = await processWhatsAppQueueOnce();
    totals.rounds += 1;
    totals.claimed += round.claimed;
    totals.completed += round.completed;
    totals.failed += round.failed;
    if (round.claimed === 0 || round.failed > 0) break;
  }
  return totals;
}
