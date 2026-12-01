import { createFileRoute } from "@tanstack/react-router";

const textResponse = (
  body: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
) =>
  new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      ...extraHeaders,
    },
  });

export const Route = createFileRoute("/api/public/whatsapp/webhook")({
  server: {
    handlers: {
      OPTIONS: async () =>
        new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "86400",
          },
        }),

      /**
       * Meta utiliza GET para verificar el webhook.
       *
       * Envía:
       * - hub.mode
       * - hub.verify_token
       * - hub.challenge
       *
       * Debemos devolver únicamente hub.challenge con estado 200.
       */
      GET: async ({ request }) => {
        try {
          const url = new URL(request.url);

          const mode = url.searchParams.get("hub.mode");
          const receivedToken = url.searchParams.get("hub.verify_token");
          const challenge = url.searchParams.get("hub.challenge");

          console.log("[WhatsApp webhook] Solicitud de verificación", {
            mode,
            hasToken: Boolean(receivedToken),
            hasChallenge: Boolean(challenge),
          });

          if (mode !== "subscribe") {
            console.warn("[WhatsApp webhook] Modo inválido:", mode);
            return textResponse("Invalid mode", 400);
          }

          if (!receivedToken) {
            console.warn("[WhatsApp webhook] Falta hub.verify_token");
            return textResponse("Missing verify token", 400);
          }

          if (!challenge) {
            console.warn("[WhatsApp webhook] Falta hub.challenge");
            return textResponse("Missing challenge", 400);
          }

          /*
           * Primera opción: validar con la variable de entorno.
           * Esta es la forma más estable para la verificación de Meta.
           */
          const environmentToken = process.env.WHATSAPP_VERIFY_TOKEN?.trim();

          if (
            environmentToken &&
            receivedToken.trim() === environmentToken
          ) {
            console.log(
              "[WhatsApp webhook] Verificación correcta mediante variable de entorno",
            );

            return textResponse(challenge, 200);
          }

          /*
           * Segunda opción: buscar el token en Supabase.
           * Esto permite utilizar tokens distintos por conexión.
           */
          const { supabaseAdmin } = await import(
            "@/integrations/supabase/client.server"
          );

          const { data, error } = await supabaseAdmin
            .from("whatsapp_connections")
            .select("id")
            .eq("verify_token", receivedToken.trim())
            .maybeSingle();

          if (error) {
            console.error(
              "[WhatsApp webhook] Error consultando Supabase:",
              {
                message: error.message,
                code: error.code,
                details: error.details,
                hint: error.hint,
              },
            );

            return textResponse("Database verification error", 500);
          }

          if (!data) {
            console.warn(
              "[WhatsApp webhook] Token de verificación no encontrado",
            );

            return textResponse("Forbidden", 403);
          }

          console.log(
            "[WhatsApp webhook] Verificación correcta mediante Supabase",
            {
              connectionId: data.id,
            },
          );

          return textResponse(challenge, 200);
        } catch (error) {
          console.error(
            "[WhatsApp webhook] Error inesperado durante la verificación:",
            error,
          );

          return textResponse("Internal server error", 500);
        }
      },

      /**
       * Meta utiliza POST para enviar mensajes entrantes
       * y actualizaciones de estado.
       */
      POST: async ({ request }) => {
        try {
          const payload = await request.json().catch((error) => {
            console.error(
              "[WhatsApp webhook] JSON inválido recibido:",
              error,
            );

            return null;
          });

          /*
           * Respondemos 200 incluso cuando el cuerpo no contiene JSON válido,
           * para evitar reintentos innecesarios de Meta.
           */
          if (!payload) {
            return textResponse("ok", 200);
          }

          // Opt-in rollout: keep the existing handler available until the
          // database migration and the cron worker have both been verified.
          const canaryPhoneId = process.env.BOTSKY_WEBHOOK_QUEUE_CANARY_PHONE_ID?.trim();
          const incomingPhoneIds = (Array.isArray(payload?.entry) ? payload.entry : [])
            .flatMap((entry: any) => Array.isArray(entry?.changes) ? entry.changes : [])
            .filter((change: any) => Array.isArray(change?.value?.messages) && change.value.messages.length > 0)
            .map((change: any) => String(change.value?.metadata?.phone_number_id ?? ""));
          const queueEnabled = process.env.BOTSKY_WEBHOOK_QUEUE_ENABLED === "1" &&
            incomingPhoneIds.length > 0 &&
            (!canaryPhoneId || incomingPhoneIds.every((id: string) => id === canaryPhoneId));
          if (queueEnabled) {
            try {
              const { enqueueWhatsAppWebhook } = await import("@/lib/whatsapp-queue.server");
              await enqueueWhatsAppWebhook(payload);
              // Only acknowledge after durable storage succeeds.
              return textResponse("ok", 200);
            } catch (error) {
              console.error("[BOT_SKY_QUEUE_ENQUEUE_FAILED]", error);
              return textResponse("Temporary webhook error", 503, { "Retry-After": "15" });
            }
          }

          const { handleWhatsAppWebhook } = await import(
            "@/lib/whatsapp-webhook.server"
          );

          try {
            await handleWhatsAppWebhook(payload);
          } catch (error) {
            // Si falla infraestructura o la importación del módulo, el mensaje
            // NO fue procesado completamente. Un 200 hace que Meta lo pierda.
            // Un 503 permite el reintento; el webhook es idempotente por wamid.
            console.error(
              "[BOT_SKY_WEBHOOK_UNAVAILABLE] Error procesando el evento:",
              error,
            );
            return textResponse("Temporary webhook error", 503, { "Retry-After": "15" });
          }

          return textResponse("ok", 200);
        } catch (error) {
          console.error(
            "[BOT_SKY_WEBHOOK_UNAVAILABLE] Error inesperado en POST:",
            error,
          );
          return textResponse("Temporary webhook error", 503, { "Retry-After": "15" });
        }
      },
    },
  },
});
