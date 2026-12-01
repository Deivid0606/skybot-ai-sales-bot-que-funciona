import { createFileRoute } from "@tanstack/react-router";

/** pg_cron calls this with the existing BOTSKY_CRON_SECRET. */
export const Route = createFileRoute("/api/internal/whatsapp-queue-cron")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const secret = process.env.BOTSKY_CRON_SECRET;
        if (!secret) return Response.json({ error: "Worker not configured" }, { status: 503 });
        if (request.headers.get("authorization") !== `Bearer ${secret}`) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        try {
          const { processWhatsAppQueueBatch } = await import("@/lib/whatsapp-queue.server");
          return Response.json(await processWhatsAppQueueBatch(), {
            headers: { "Cache-Control": "no-store" },
          });
        } catch (error) {
          console.error("[BOT_SKY_WHATSAPP_QUEUE_CRON]", error);
          return Response.json({ error: "Queue temporarily unavailable" }, { status: 503 });
        }
      },
    },
  },
});
