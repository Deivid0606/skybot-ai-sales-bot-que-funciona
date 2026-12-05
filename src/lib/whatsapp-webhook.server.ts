function isAiQuotaFailure(error: unknown): boolean {
  const e = error as {status?:number;code?:string;message?:string};
  const msg = String(e?.message ?? error ?? "").toLowerCase();
  return e?.status === 429 || /(?:insufficient[_ ]quota|resource[_ ]exhausted|quota exceeded|rate[_ -]?limit|credit[s]? exhausted|sin cr[eé]ditos|saldo de ia|429)/i.test(msg);
}
import { handlePostSaleRecipientCi, shouldAskPostSaleCi } from "./recipient-ci.server";
import { safePostSaleReply } from "@/lib/post-sale-reply-guard";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { formatGs } from "@/lib/format";
import { parseReceiptFields } from "@/lib/media-ai.server";
import { reconcileOrderWithSaleState, recoverSaleStateFromHistory, isValidCustomerName, isValidDeliveryAddress, normalizeCustomerName, isAcceptableManualName } from "@/lib/sale-reconciliation.server";
import { buildRegisteredOrderConfirmation } from "@/lib/order-confirmation.server";
import { resolveCartPricing, type MultiProductLine } from "@/lib/multi-product-cart";
import { buildWorkspaceAiContext } from "@/lib/ai-context.server";
import { generateAiReply, applyDynamicSellerTrainingReply, type AiContext } from "@/lib/ai.server";
import { extractSaleWithAi, applyAiExtraction, vetoUnsupportedChanges } from "@/lib/ai-extract.server";
import { advanceRuleSale, cityIn, sellerUsesFirstOffer, isEncomiendaAdvanceOrder, sellerRequiresEncomiendaCi, isValidRecipientCi, extractRecipientCiFromCustomerText, type SaleState } from "@/lib/rule-sales.server";
import { classifyCustomerIntent, addVerifiedOrderContext, addPendingSaleContext } from "@/lib/hybrid-intent.server";
import { coordinatesFromText, validCoords } from "@/lib/hybrid-intent.server";
import { shippingFeeForCity, orderCharges, normalizeNoShipping, noShippingInstruction, declaredCityFromTexts, applyDeclaredCity, parseCoverage, verifiedCoverage, sellerAllowsNationwideAdvance, deliveryPolicyForCity, hasTemplatePlaceholder, stripBankDetailsForCod, enforceVerifiedPaymentReply, isNonCityPhrase, sellerBankText, cleanReplyForPolicy, codTransferAllowed, customerWantsTransfer } from "@/lib/rule-sales.server";
import { findParaguayPlace } from "@/lib/py-cities";
import { resolveDepartamento } from "@/lib/orders";
import { AsyncLocalStorage } from "node:async_hooks";
import { sendWhatsAppText as sendWhatsAppTextNow } from "@/lib/whatsapp.server";

/**
 * Tiempo de respuesta configurado por cada vendedor (Configuraciones →
 * «Tiempo de respuesta del bot»): la primera respuesta sale a los N segundos de
 * recibir el mensaje. Si preparar la respuesta tarda más, sale apenas esté lista.
 */
type TurnClock = { startedAt: number; delayMs: number; waited: boolean; workspaceId?: string; conversationId?: string };
const turnClock = new AsyncLocalStorage<TurnClock>();
async function waitConfiguredReplyDelay(): Promise<void> {
  const clock = turnClock.getStore();
  if (!clock || clock.waited) return;
  clock.waited = true;
  const rest = clock.delayMs - (Date.now() - clock.startedAt);
  if (rest > 0) await new Promise(resolve => setTimeout(resolve, rest));
}
/** El texto anuncia un pedido confirmado/registrado o una entrega. */
const CLAIMS_ORDER_OR_DELIVERY = /(?:pedido|compra)[^.!?\n]{0,80}\b(?:est[aá]|qued[oó]|fue|ya\s+est[aá])\s+(?:confirmad|registrad|agendad)|PEDIDO\s+(?:CONFIRMADO|REGISTRADO)|recibir[aá]s\s+(?:el|tu)\s+(?:paquete|pedido)/i;
/**
 * ÚLTIMO CONTROL antes de enviar CUALQUIER texto: sin pedido registrado no se promete
 * entrega ni se confirma el pedido, salga por el camino que salga (GPS, postventa,
 * respaldo…). Casos reales: «Recibirás tu pedido mañana» y «Tu pedido está en proceso
 * y se entregará mañana» sin ningún pedido.
 */
async function guardNoOrderPromises(text: string): Promise<string> {
  const clock = turnClock.getStore();
  if (!clock?.conversationId || !clock.workspaceId) return text;
  const risky = (t: string) => promisesShipment(t) || CLAIMS_ORDER_OR_DELIVERY.test(t);
  if (!risky(text)) return text;
  const { data: order } = await supabaseAdmin.from("orders").select("id")
    .eq("workspace_id", clock.workspaceId).eq("conversation_id", clock.conversationId).limit(1).maybeSingle();
  if (order) return text;
  console.warn("[BOT_SKY_NO_ORDER_PROMISE_BLOCKED]", JSON.stringify({ conversationId: clock.conversationId, text: text.slice(0, 200) }));
  const kept = text.split("\n").map(line => line.split(/(?<=[.!?])\s+/).filter(part => !risky(part)).join(" ")).join("\n")
    .replace(/\n{3,}/g, "\n\n").trim();
  return (kept.match(/\p{L}{2,}/gu) ?? []).length >= 3 ? kept
    : "Ya estoy revisando los datos para registrar tu pedido 😊 En un momento te confirmo.";
}
async function sendWhatsAppText(...args: Parameters<typeof sendWhatsAppTextNow>) {
  await waitConfiguredReplyDelay();
  const [conn, to, body] = args;
  return sendWhatsAppTextNow(conn, to, await guardNoOrderPromises(body));
}
import { detectComplaint, COMPLAINT_REASON_LABELS } from "@/lib/complaints";
import { deliveryIsToday, nextDeliveryText, promisesSameDayDelivery } from "@/lib/business-profile";
import { stripBotFillers } from "@/lib/human-text";

type CheckoutPrompt = "city" | "name" | "address" | "recipient_ci";

const looksLikeCheckoutQuestion = (reply: string, stage: CheckoutPrompt): boolean => {
  // La pregunta debe existir en la respuesta, no basta con listar «Nombre: ...».
  const questions = reply.match(/¿[^?\n]{1,220}\?|[^\n¿?]{1,220}\?/g) ?? [];
  const target = stage === "city"
    ? /\b(?:ciudad|localidad|d[oó]nde\s+(?:lo|te)\s+(?:enviamos|entregamos|recib[ií]s)|d[oó]nde\s+quer[eé]s\s+recibir)\b/i
    : stage === "name"
      ? /\b(?:nombre|apellido|c[oó]mo\s+te\s+llam[aá]s|qui[eé]n\s+(?:lo\s+)?recibe)\b/i
      : stage === "recipient_ci"
        ? /\b(?:c[eé]dula|c\.?i\.?|documento\s+de\s+identidad)\b/i
        : /\b(?:direcci[oó]n|domicilio|calle|referencia|ubicaci[oó]n|google\s+maps)\b/i;
  return questions.some(question => target.test(question));
};

function requiredCheckoutPrompt(
  state: SaleState | null | undefined,
  customerNameValid: boolean,
): { stage: CheckoutPrompt; question: string } | null {
  if (!state?.productId) return null;
  // No pedir ciudad si todavía falta seleccionar presentación/cantidad.
  if (state.awaiting === "city" && !state.cityVerified &&
      (state.optionId || state.cartLines?.length || (state.quantity ?? 0) > 0)) {
    return {
      stage: "city",
      question: "📍 Para continuar con tu pedido, ¿en qué ciudad querés recibirlo?",
    };
  }
  // El nombre es obligatorio tanto en contraentrega como en encomienda.
  // Para encomienda el extractor deja awaiting='receipt' hasta que el
  // comprobante documentalmente compatible esté disponible.
  if ((state.awaiting === "name" || state.awaiting === "address" || state.awaiting === null) &&
      state.cityVerified && state.city && state.department && (state.quantity ?? 0) > 0 &&
      !customerNameValid) {
    return {
      stage: "name",
      question: "😊 Para preparar tu pedido, ¿me pasás tu nombre y apellido?",
    };
  }
  if (state.awaiting === "recipient_ci" && state.cityVerified && customerNameValid) {
    return { stage: "recipient_ci", question: "🪪 Para registrar la encomienda, ¿me pasás la cédula del destinatario?" };
  }
  if (state.awaiting === "address" && state.cityVerified && customerNameValid &&
      state.paymentMethod === "contraentrega" && !isValidDeliveryAddress(state.street) && !isValidDeliveryAddress(state.locationUrl)) {
    return {
      stage: "address",
      question: "📍 Para completar la entrega, ¿me pasás tu dirección con una referencia o tu ubicación de Google Maps?",
    };
  }
  return null;
}

function ensureCheckoutProgressReply(args: {
  reply: string;
  state: SaleState | null | undefined;
  customerNameValid: boolean;
  checkoutActive: boolean;
}): string {
  const reply = args.reply.trim();
  if (!args.checkoutActive || !reply) return reply;
  const pending = requiredCheckoutPrompt(args.state, args.customerNameValid);
  if (!pending || looksLikeCheckoutQuestion(reply, pending.stage)) return reply;

  // Una pregunta vaga después de un resumen («¿Seguimos?», «¿Así está bien?»)
  // hace que el cliente crea que la compra terminó. Reemplazar únicamente esa
  // pregunta final por la solicitud del dato faltante, sin borrar el resumen.
  const withoutGenericEnding = reply.replace(
    /\s*¿\s*(?:seguimos|te\s+parece|as[ií]\s+est[aá]\s+bien|est[aá]\s+(?:todo\s+)?bien|est[aá]\s+correcto|quer[eé]s\s+(?:confirmar|que\s+lo\s+prepare)|confirm[aá]s\s+(?:el|tu)\s+pedido)\s*\?[\s😊🙂👍]*$/iu,
    "",
  ).trim();

  return `${withoutGenericEnding}\n\n${pending.question}`;
}

/**
 * Un comprobante puede mostrar un monto mayor al de la compra aunque la
 * validación documental de destinatario todavía esté pendiente. La IA jamás
 * puede describir esa diferencia como dinero faltante.
 * Esta función NO valida ni acredita la transferencia.
 */
export function correctReceiptAmountReply(args: {
  reply: string;
  expectedTotal: number | null;
  parsedAmount: number | null;
  documentAccepted: boolean;
  customerNameValid: boolean;
}): string {
  const {reply,expectedTotal,parsedAmount,documentAccepted,customerNameValid}=args;
  if (expectedTotal===null || !Number.isSafeInteger(expectedTotal) || expectedTotal<=0 ||
      parsedAmount===null || !Number.isSafeInteger(parsedAmount) || parsedAmount<expectedTotal) return reply;
  // Solo intervenir cuando la IA comete un error aritmético o exige un pago adicional.
  if (!/(?:\b(?:te\s+)?falt(?:a|an|aria|arian)\b|\b(?:complemento|diferencia\s+por\s+transferir|pago\s+adicional|otro\s+comprobante|comprobante\s+del\s+complemento)\b)/i.test(
    reply.normalize("NFD").replace(/[\u0300-\u036f]/g,""))) return reply;
  const gs=(value:number)=>`Gs. ${value.toLocaleString("es-PY")}`;
  const intro = parsedAmount === expectedTotal
    ? `El importe leído en tu comprobante es ${gs(parsedAmount)}, igual al total de ${gs(expectedTotal)}.`
    : `El importe leído en tu comprobante es ${gs(parsedAmount)}, ${gs(parsedAmount-expectedTotal)} más que el total de ${gs(expectedTotal)}.`;
  const status = documentAccepted
    ? "El comprobante coincide documentalmente con los datos configurados, pendiente de acreditación bancaria."
    : "El importe alcanza, pero todavía debemos comprobar que el comprobante corresponda a la cuenta destinataria correcta.";
  return `😊 ${intro} No te falta dinero. ${status}` +
    (!customerNameValid ? "\n\n¿Me pasás el nombre y apellido de quien recibirá el pedido?" : "");
}

type MediaPart = { id?: string; mime_type?: string; caption?: string; voice?: boolean };

type IncomingMessage = {
  from: string;
  id: string;
  type: string;
  text?: { body: string };
  interactive?: { button_reply?: { title: string }; list_reply?: { title: string } };
  location?: {
    latitude?: number;
    longitude?: number;
    name?: string;
    address?: string;
  };
  referral?: {
    source_id?: string;
    source_url?: string;
    source_type?: string;
    headline?: string;
    body?: string;
    image_url?: string;
    video_url?: string;
    thumbnail_url?: string;
    media_type?: string;
    /** Código del clic del anuncio «Enviar mensaje por WhatsApp» (atribución en Meta). */
    ctwa_clid?: string;
  };
  image?: MediaPart;
  audio?: MediaPart;
  voice?: MediaPart;
  video?: MediaPart;
  document?: MediaPart & { filename?: string };
  sticker?: MediaPart;
};

type WebhookPayload = {
  entry?: {
    changes?: {
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: { profile?: { name?: string }; wa_id?: string }[];
        messages?: IncomingMessage[];
      };
    }[];
  }[];
};

function textOf(message: IncomingMessage) {
  if (message.text?.body) return message.text.body;
  if (message.interactive?.button_reply?.title) return message.interactive.button_reply.title;
  if (message.interactive?.list_reply?.title) return message.interactive.list_reply.title;
  return `[${message.type}]`;
}

function mediaOf(message: IncomingMessage) {
  const map: [string, MediaPart | undefined][] = [
    ["image", message.image ?? message.sticker],
    ["audio", message.audio ?? message.voice],
    ["video", message.video],
    ["document", message.document],
  ];
  for (const [type, part] of map) {
    if (part?.id) return { type: type as "image" | "audio" | "video" | "document", part };
  }
  return null;
}


type ReferralData = {
  adId: string | null;
  adName: string | null;
  adUrl: string | null;
  mediaUrl: string | null;
  mediaType: "image" | "video" | null;
  ctwaClid?: string | null;
  /** Copy (texto) del anuncio. */
  adBody?: string | null;
};

function referralOf(message: IncomingMessage): ReferralData {
  const referral = message.referral;

  if (!referral) {
    return {
      adId: null,
      adName: null,
      adUrl: null,
      mediaUrl: null,
      mediaType: null,
    };
  }

  // En anuncios con video, Meta manda en video_url el LINK de la publicación de Facebook (no el
  // archivo): no se puede reproducir. Se usa la miniatura (imagen) y el link queda como «ver anuncio».
  const rawVideo = referral.video_url?.trim() || null;
  const videoIsFile = Boolean(rawVideo && (/fbcdn\.net|\.(?:mp4|mov|webm|m4v|3gp)(?:\?|$)/i.test(rawVideo)));
  const videoUrl = videoIsFile ? rawVideo : null;
  const imageUrl =
    referral.image_url?.trim() ||
    referral.thumbnail_url?.trim() ||
    null;

  const rawMediaType = referral.media_type?.trim().toLowerCase() || "";
  const mediaType: "image" | "video" | null =
    videoUrl
      ? "video"
      : imageUrl || rawMediaType.startsWith("image") || rawMediaType.startsWith("video")
        ? (imageUrl ? "image" : rawMediaType.startsWith("video") ? "video" : "image")
        : null;

  return {
    adId: referral.source_id?.trim() || null,
    adName: referral.headline?.trim() || null,
    adUrl: referral.source_url?.trim() || (!videoIsFile ? rawVideo : null),
    mediaUrl: videoUrl ?? imageUrl,
    mediaType,
    ctwaClid: referral.ctwa_clid?.trim() || null,
    adBody: referral.body?.trim() || null,
  };
}

function normalizeIntentText(value: string) {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Detecta cuando un cliente que ya cerró una venta realmente quiere iniciar
 * otra compra. Mensajes posteriores como ubicación, forma de pago o un
 * agradecimiento no deben abrir una nueva venta ni crear otro pedido.
 */
function isNewPurchaseIntent(text: string, hasReferral: boolean) {
  // Un anuncio visto otra vez no equivale a solicitar otra compra.
  // La reapertura exige una intención explícita del cliente.

  const normalized = normalizeIntentText(text);
  if (!normalized || normalized.startsWith("[location")) return false;

  const phrases = [
    "quiero comprar",
    "quiero pedir",
    "quiero llevar",
    "quiero otro",
    "quiero otra",
    "quiero uno mas",
    "quiero una mas",
    "otro pedido",
    "otra compra",
    "nuevo pedido",
    "nueva compra",
    "volver a comprar",
    "comprar nuevamente",
    "comprar de nuevo",
    "pedir nuevamente",
    "pedir de nuevo",
    "deseo comprar",
    "deseo pedir",
    "necesito otro",
    "necesito otra",
    "tambien quiero",
    "tambien voy a querer",
    "voy a querer tambien",
    "quiero tambien",
    "quiero agregar",
    "quiero sumar",
    "agregame el",
    "agregame la",
    "sumale el",
    "sumale la",
    "lo agrego",
    "la agrego",
    "llevo tambien",
  ];

  if (phrases.some((phrase) => normalized.includes(phrase))) return true;

  // Consultas comerciales nuevas también deben abrir un ciclo, aun días después.
  // Excluir postventa antes de interpretar «pedido» o «precio» como compra.
  const postSale = /\b(?:mi pedido|mis pedidos|pedido anterior|pedido que hice|mi compra|mi entrega|mi envio|mi paquete|seguimiento|guia|reclamo|devolucion|reembolso|cuando llega|donde esta|no llego|garantia de mi|cambiar mi pedido)\b/.test(normalized);
  if (postSale) return false;
  // "Voy a querer también" después de mostrar un producto es intención
  // explícita de una nueva compra, no un simple agradecimiento.
  return /\b(?:me interesa|estoy interesado|estoy interesada|precio|precios|cuanto cuesta|cuanto sale|cuanto vale|que precio tiene|a cuanto|quiero el|quiero la|quisiera el|quisiera la|tenes el|tienen el|tenes la|tienen la)\b/.test(normalized);
}

/**
 * Guarda una ubicación recibida DESPUÉS de una venta en el pedido más reciente
 * de esta conversación, sin tocar la ciudad verificada, el estado de venta
 * ni crear otra orden. Usa la columna existente orders.observations.
 * Devuelve true únicamente cuando se ha comprobado que está almacenada.
 */
/** Primer nombre usable del cliente («Elba Suarez» → «Elba»). */
function firstNameOf(name: string | null | undefined): string {
  const w = String(name ?? "").trim().split(/\s+/)[0] ?? "";
  return /^\p{L}{2,20}$/u.test(w) && !/^(?:mi|soy|el|la|nombre)$/i.test(w) ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : "";
}

/** Pedido ya cargado/enviado: avisar a la tienda que el cliente mandó un dato de entrega nuevo. */
async function notifyPostSaleDeliveryData(args: { workspaceId: string; ownerId: string;
  order: { order_number?: string | null; status?: string | null } | null; what: string }) {
  if (!args.order?.order_number) return;
  if (!/cargad|enviad|despach|en camino|ruta/i.test(String(args.order.status ?? ""))) return;
  const title = `Dato de entrega nuevo · ${args.order.order_number}`;
  const { data: recent } = await supabaseAdmin.from("notifications").select("id").eq("workspace_id", args.workspaceId)
    .eq("title", title).gte("created_at", new Date(Date.now() - 30 * 60 * 1000).toISOString()).limit(1);
  if (recent?.length) return;
  await supabaseAdmin.from("notifications").insert({ workspace_id: args.workspaceId, user_id: args.ownerId, type: "pedido",
    title, body: `El cliente mandó ${args.what} después de cargar el pedido. Quedó en las observaciones: pasáselo al repartidor/E-commerce.`,
    link: "/pedidos", audience: "user" } as any);
}

export async function attachPostSaleGpsToLatestOrder(args: {
  workspaceId: string;
  conversationId: string;
  gpsUrl: string;
}): Promise<boolean> {
  const url = args.gpsUrl.trim();
  if (!/^https:\/\//i.test(url) || url.length > 700) return false;
  const {data: lastOrder,error: readError} = await supabaseAdmin.from("orders")
    .select("id,observations")
    .eq("workspace_id",args.workspaceId)
    .eq("conversation_id",args.conversationId)
    .neq("status","cancelado")
    .order("created_at",{ascending:false}).limit(1).maybeSingle();
  if(readError) throw readError;
  if(!lastOrder) return false;
  const observations = String(lastOrder.observations ?? "");
  if (observations.includes(url)) return true;
  // No borrar notas anteriores del pedido.
  const updated = [observations,`GPS de entrega: ${url}`].filter(Boolean).join(" | ");
  const {error: updateError} = await supabaseAdmin.from("orders")
    .update({observations:updated})
    .eq("workspace_id",args.workspaceId)
    .eq("conversation_id",args.conversationId)
    .eq("id",lastOrder.id);
  if(updateError) throw updateError;
  return true;
}

/** Descarga el archivo de WhatsApp, lo guarda y deja que la IA lo interprete. */
async function ingestMedia(args: {
  workspaceId: string;
  accessToken: string;
  mediaId: string;
  type: "image" | "audio" | "video" | "document";
  allowAiInterpretation?: boolean;
}) {
  const { downloadWhatsAppMediaUrl } = await import("@/lib/whatsapp.server");
  const { transcribeAudio, describeImage, toBase64 } = await import(
    "@/lib/media-ai.server"
  );

  const emptyResult = {
    storagePath: null as string | null,
    transcript: null as string | null,
    aiError: null as string | null,
  };
  let aiError: string | null = null;

  try {
    const mediaUrl = await downloadWhatsAppMediaUrl(
      args.mediaId,
      args.accessToken,
    );

    if (!mediaUrl) {
      console.error("[WhatsApp media] Meta no devolvió una URL", {
        mediaId: args.mediaId,
        type: args.type,
      });

      return emptyResult;
    }

    const response = await fetch(mediaUrl, {
      headers: {
        Authorization: `Bearer ${args.accessToken}`,
      },
    });

    if (!response.ok) {
      console.error("[WhatsApp media] Error descargando desde Meta", {
        mediaId: args.mediaId,
        type: args.type,
        status: response.status,
        statusText: response.statusText,
      });

      return emptyResult;
    }

    const rawMime =
      response.headers.get("content-type") ||
      "application/octet-stream";

    const mime = rawMime.split(";")[0].trim().toLowerCase();
    const bytes = await response.arrayBuffer();

    if (bytes.byteLength === 0) {
      console.error("[WhatsApp media] Meta devolvió un archivo vacío", {
        mediaId: args.mediaId,
        type: args.type,
        mime,
      });

      return emptyResult;
    }

    const extensionByMime: Record<string, string> = {
      "image/jpeg": "jpg",
      "image/jpg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "image/gif": "gif",

      "audio/ogg": "ogg",
      "audio/opus": "ogg",
      "audio/mpeg": "mp3",
      "audio/mp3": "mp3",
      "audio/mp4": "m4a",
      "audio/aac": "aac",
      "audio/wav": "wav",
      "audio/x-wav": "wav",

      "video/mp4": "mp4",
      "video/3gpp": "3gp",
      "video/webm": "webm",

      "application/pdf": "pdf",
      "application/msword": "doc",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        "docx",
      "application/vnd.ms-excel": "xls",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
        "xlsx",
    };

    const fallbackExtension =
      mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin";

    const extension = extensionByMime[mime] || fallbackExtension;
    const safeMediaId = args.mediaId.replace(/[^a-zA-Z0-9_-]/g, "");

    const storagePath =
      `${args.workspaceId}/inbound/` +
      `${Date.now()}-${safeMediaId}.${extension}`;

    const { data: uploadedFile, error: uploadError } =
      await supabaseAdmin.storage
        .from("chat-media")
        .upload(storagePath, bytes, {
          contentType: mime,
          upsert: false,
        });

    if (uploadError) {
      console.error("[WhatsApp media] Error subiendo a chat-media", {
        mediaId: args.mediaId,
        type: args.type,
        storagePath,
        mime,
        size: bytes.byteLength,
        error: uploadError.message,
      });

      return emptyResult;
    }

    if (!uploadedFile?.path) {
      console.error("[WhatsApp media] Supabase no devolvió la ruta subida", {
        mediaId: args.mediaId,
        type: args.type,
        storagePath,
      });

      return emptyResult;
    }

    let transcript: string | null = null;

    try {
      const base64 = args.allowAiInterpretation === false ? null : toBase64(bytes);

      if (base64 && args.type === "audio") {
        const result = await transcribeAudio(base64, mime, args.workspaceId);
        transcript = result?.trim() || null;

        if (!transcript) {
          console.warn("[WhatsApp media] Audio sin transcripción", {
            mediaId: args.mediaId,
            mime,
          });
        }
      } else if (base64 && args.type === "image") {
        const result = await describeImage(base64, mime, args.workspaceId);
        transcript = result?.trim() || null;
        // Una captura bancaria clasificada como consulta/imagen: releer SOLO como comprobante.
        if ((!transcript || !parseReceiptFields(transcript)) &&
            (!transcript || /comprobante|transferen|transf\.|monto|debitad|destino|beneficiari|origen|eko|banco|gs\.?\b|₲/i.test(transcript))) {
          const { readReceiptImage } = await import("@/lib/media-ai.server");
          const receiptText = await readReceiptImage(base64, mime, args.workspaceId);
          if (receiptText && parseReceiptFields(receiptText)) {
            console.info("[WhatsApp media] Comprobante leído en segunda lectura", { mediaId: args.mediaId });
            transcript = receiptText;
          }
        }

        if (!transcript) {
          console.warn("[WhatsApp media] Imagen sin interpretación", {
            mediaId: args.mediaId,
            mime,
          });
        }
      }
    } catch (error) {
      aiError = error instanceof Error ? error.message : String(error);
      console.error("[WhatsApp media] Error procesando archivo con IA", {
        mediaId: args.mediaId,
        type: args.type,
        mime,
        error,
      });
    }

    return {
      storagePath: uploadedFile.path,
      transcript,
      aiError,
    };
  } catch (error) {
    console.error("[WhatsApp media] Error inesperado procesando archivo", {
      mediaId: args.mediaId,
      type: args.type,
      error,
    });

    return emptyResult;
  }
}


/**
 * Si el cliente envía una imagen o documento después de elegir pago anticipado,
 * vincula ese archivo al pedido más reciente de la misma conversación.
 *
 * Reglas:
 * - Solo imágenes/documentos.
 * - Solo pedidos con forma de pago anticipado/transferencia/depósito/giro.
 * - No pisa un comprobante ya existente.
 * - Cambia payment_status a "anticipado" únicamente cuando existe archivo real.
 * - Registra también payment_receipts para conservar historial.
 */
async function attachPaymentReceiptToLatestOrder(args: {
  workspaceId: string;
  ownerId: string;
  conversationId: string;
  mediaPath: string;
  mediaType: "image" | "audio" | "video" | "document";
  transcript?: string | null;
}) {
  if (
    args.mediaType !== "image" &&
    args.mediaType !== "document"
  ) {
    return false;
  }

  /*
   * Una misma conversación puede contener varias compras del mismo cliente.
   * Por eso NO tomamos simplemente el último pedido: buscamos entre los pedidos
   * recientes el último que realmente sea compatible con pago anticipado,
   * todavía no tenga comprobante y no esté cancelado.
   */
  const { data: recentOrders, error: ordersError } =
    await supabaseAdmin
      .from("orders")
      .select(
        "id, order_number, payment_method, payment_status, receipt_url, total, status, created_at",
      )
      .eq("workspace_id", args.workspaceId)
      .eq("conversation_id", args.conversationId)
      .order("created_at", { ascending: false })
      .limit(20);

  if (ordersError) {
    console.error(
      "[Comprobante] Error buscando pedidos de la conversación",
      {
        workspaceId: args.workspaceId,
        conversationId: args.conversationId,
        error: ordersError.message,
      },
    );

    return false;
  }

  const order =
    (recentOrders ?? []).find((candidate) => {
      const paymentMethod = normalizeIntentText(
        candidate.payment_method ?? "",
      );

      const isAdvancePayment =
        paymentMethod.includes("anticipado") ||
        paymentMethod.includes("transferencia") ||
        paymentMethod.includes("transfer") ||
        paymentMethod.includes("deposito") ||
        paymentMethod.includes("giro") ||
        paymentMethod.includes("bancari");

      return (
        isAdvancePayment &&
        !candidate.receipt_url &&
        candidate.status !== "cancelado"
      );
    }) ?? null;

  if (!order) {
    console.warn(
      "[Comprobante] No se encontró un pedido compatible para asociar el comprobante",
      {
        workspaceId: args.workspaceId,
        conversationId: args.conversationId,
        mediaPath: args.mediaPath,
      },
    );

    return false;
  }

  /*
   * Si el pedido ya estaba validado como pagado, conservamos ese estado.
   * En los demás casos pasa a anticipado porque ya existe un comprobante real.
   */
  const nextPaymentStatus =
    order.payment_status === "pagado"
      ? "pagado"
      : "anticipado";

  const { error: updateError } = await supabaseAdmin
    .from("orders")
    .update({
      receipt_url: args.mediaPath,
      payment_status: nextPaymentStatus,
    })
    .eq("id", order.id)
    .eq("workspace_id", args.workspaceId);

  if (updateError) {
    console.error(
      "[Comprobante] No se pudo asociar el archivo al pedido",
      {
        orderId: order.id,
        orderNumber: order.order_number,
        error: updateError.message,
      },
    );

    return false;
  }

  /*
   * Evita duplicar el mismo archivo en payment_receipts si por alguna razón
   * esta función se invoca dos veces dentro del mismo flujo.
   */
  const { data: existingReceipt, error: existingReceiptError } =
    await supabaseAdmin
      .from("payment_receipts")
      .select("id")
      .eq("workspace_id", args.workspaceId)
      .eq("order_id", order.id)
      .eq("url", args.mediaPath)
      .limit(1)
      .maybeSingle();

  if (existingReceiptError) {
    console.error(
      "[Comprobante] No se pudo verificar payment_receipts",
      {
        orderId: order.id,
        error: existingReceiptError.message,
      },
    );
  } else if (!existingReceipt) {
    const noteParts = [
      "Comprobante recibido por WhatsApp",
    ];

    const cleanTranscript = args.transcript?.trim();

    if (cleanTranscript) {
      noteParts.push(
        cleanTranscript.slice(0, 1200),
      );
    }

    const { error: receiptError } = await supabaseAdmin
      .from("payment_receipts")
      .insert({
        workspace_id: args.workspaceId,
        user_id: args.ownerId,
        order_id: order.id,
        url: args.mediaPath,
        // No escribir order.total como monto transferido: son conceptos distintos.
        // La lectura del importe exige extracción estructurada y comprobación
        // documental. Hasta entonces el monto recibido permanece sin verificar.
        amount: null,
        note: [...noteParts, "MONTO NO EXTRAÍDO: no confundir total de orden con monto del comprobante"].join(" | "),
      });

    if (receiptError) {
      /*
       * El pedido ya quedó correctamente actualizado. No revertimos receipt_url
       * solo porque falle el registro histórico secundario.
       */
      console.error(
        "[Comprobante] Pedido actualizado, pero falló payment_receipts",
        {
          orderId: order.id,
          orderNumber: order.order_number,
          error: receiptError.message,
        },
      );
    }
  }

  console.info(
    "[Comprobante] Comprobante asociado correctamente",
    {
      orderId: order.id,
      orderNumber: order.order_number,
      conversationId: args.conversationId,
      receiptUrl: args.mediaPath,
    },
  );

  return true;
}


/**
 * Adjunta el comprobante documentalmente compatible del ciclo ACTUAL al pedido
 * recién insertado. No depende de una ventana de 3 horas, no busca imágenes
 * arbitrarias y jamás usa un archivo vinculado a otro pedido.
 * El estado `anticipado` indica comprobante recibido, NO pago acreditado.
 */
async function linkVerifiedReceiptToOrder(args: {
  workspaceId: string;
  ownerId: string;
  conversationId: string;
  orderId: string;
  verifiedReceiptPath: string;
}): Promise<boolean> {
  const {data: inbound, error: inboundError} = await supabaseAdmin.from("messages")
    .select("id,media_url")
    .eq("workspace_id", args.workspaceId)
    .eq("conversation_id", args.conversationId)
    .eq("direction", "inbound")
    .eq("media_url", args.verifiedReceiptPath)
    .limit(1).maybeSingle();
  if (inboundError || !inbound) return false;
  const {data: alreadyUsed, error: usedError} = await supabaseAdmin.from("orders")
    .select("id")
    .eq("workspace_id", args.workspaceId)
    .eq("receipt_url", args.verifiedReceiptPath)
    .neq("id", args.orderId)
    .limit(1).maybeSingle();
  if (usedError || alreadyUsed) return false;
  const {data: order, error: orderError} = await supabaseAdmin.from("orders")
    .select("id,payment_method,payment_status,receipt_url")
    .eq("workspace_id", args.workspaceId)
    .eq("conversation_id", args.conversationId)
    .eq("id", args.orderId)
    .maybeSingle();
  if (orderError || !order || !/anticip|transfer|deposit|giro/i.test(order.payment_method ?? "") ||
      (order.receipt_url && order.receipt_url !== args.verifiedReceiptPath)) return false;
  if (!order.receipt_url) {
    const {error: updateError} = await supabaseAdmin.from("orders").update({
      receipt_url: args.verifiedReceiptPath,
      payment_status: order.payment_status === "pagado" ? "pagado" : "anticipado",
    }).eq("workspace_id",args.workspaceId).eq("id",args.orderId);
    if (updateError) return false;
  }
  const {data: existing, error: receiptLookupError} = await supabaseAdmin.from("payment_receipts")
    .select("id")
    .eq("workspace_id",args.workspaceId).eq("order_id",args.orderId)
    .eq("url",args.verifiedReceiptPath).limit(1).maybeSingle();
  if (receiptLookupError) {
    console.error("[BOT_SKY_RECEIPT_HISTORY_LOOKUP_ERROR]", receiptLookupError.message);
  } else if (!existing) {
    const {error: historyError} = await supabaseAdmin.from("payment_receipts").insert({
      workspace_id: args.workspaceId, user_id: args.ownerId,
      order_id: args.orderId, url: args.verifiedReceiptPath, amount: null,
      note: "Comprobante compatible documentado en el checkout; pendiente de acreditación bancaria",
    });
    if (historyError) console.error("[BOT_SKY_RECEIPT_HISTORY_INSERT_ERROR]", historyError.message);
  }
  return true;
}

/**
 * Recupera un comprobante que el cliente pudo haber enviado ANTES de que
 * el pedido terminara de crearse.
 *
 * Esto cubre el caso:
 * 1. Cliente elige transferencia/pago anticipado.
 * 2. Envía el comprobante.
 * 3. Todavía faltaba algún dato del pedido.
 * 4. En un mensaje posterior se completa la venta y recién ahí se crea orders.
 *
 * Reglas de seguridad:
 * - Solo trabaja con pedidos de pago anticipado/transferencia/depósito/giro.
 * - No toca pedidos que ya tengan receipt_url.
 * - Solo considera mensajes inbound con imagen/documento.
 * - Excluye archivos que ya estén asociados como receipt_url a cualquier pedido
 *   de esta misma conversación.
 * - Prefiere mensajes cuyo texto/transcripción parezca realmente un comprobante.
 * - Como fallback, usa el archivo inbound no utilizado más reciente únicamente
 *   si fue enviado dentro de los 30 minutos anteriores a la creación del pedido.
 */
export async function recoverRecentPaymentReceiptForOrder(args: {
  workspaceId: string;
  ownerId: string;
  conversationId: string;
  orderId: string;
}) {
  const { data: order, error: orderError } = await supabaseAdmin
    .from("orders")
    .select(
      "id, order_number, payment_method, payment_status, receipt_url, total, status, created_at",
    )
    .eq("workspace_id", args.workspaceId)
    .eq("conversation_id", args.conversationId)
    .eq("id", args.orderId)
    .maybeSingle();

  if (orderError) {
    console.error(
      "[Comprobante recuperación] Error buscando el pedido recién creado",
      {
        workspaceId: args.workspaceId,
        conversationId: args.conversationId,
        orderId: args.orderId,
        error: orderError.message,
      },
    );
    return false;
  }

  if (!order || order.receipt_url || order.status === "cancelado") {
    return false;
  }

  const paymentMethod = normalizeIntentText(order.payment_method ?? "");

  const isAdvancePayment =
    paymentMethod.includes("anticipado") ||
    paymentMethod.includes("transferencia") ||
    paymentMethod.includes("transfer") ||
    paymentMethod.includes("deposito") ||
    paymentMethod.includes("giro") ||
    paymentMethod.includes("bancari");

  if (!isAdvancePayment) {
    return false;
  }

  const orderCreatedAt = new Date(order.created_at);

  if (Number.isNaN(orderCreatedAt.getTime())) {
    console.warn(
      "[Comprobante recuperación] created_at inválido en pedido",
      {
        orderId: order.id,
        orderNumber: order.order_number,
        createdAt: order.created_at,
      },
    );
    return false;
  }

  /*
   * Buscamos hasta 3 horas hacia atrás. Es una ventana suficientemente amplia
   * para conversaciones donde el cliente tarda en terminar de pasar sus datos,
   * pero evita rescatar imágenes antiguas de compras anteriores.
   */
  const lookbackStart = new Date(
    orderCreatedAt.getTime() - 3 * 60 * 60 * 1000,
  ).toISOString();

  const { data: candidateMessages, error: messagesError } =
    await supabaseAdmin
      .from("messages")
      .select(
        "id, media_url, media_type, transcript, body, created_at, direction, sender",
      )
      .eq("workspace_id", args.workspaceId)
      .eq("conversation_id", args.conversationId)
      .eq("direction", "inbound")
      .not("media_url", "is", null)
      .in("media_type", ["image", "document"])
      .gte("created_at", lookbackStart)
      .lte("created_at", order.created_at)
      .order("created_at", { ascending: false })
      .limit(30);

  if (messagesError) {
    console.error(
      "[Comprobante recuperación] Error buscando multimedia reciente del chat",
      {
        orderId: order.id,
        orderNumber: order.order_number,
        error: messagesError.message,
      },
    );
    return false;
  }

  if (!candidateMessages?.length) {
    return false;
  }

  /*
   * No reutilizamos un archivo que ya esté enlazado a otro pedido
   * de la misma conversación.
   */
  const { data: ordersWithReceipt, error: usedReceiptsError } =
    await supabaseAdmin
      .from("orders")
      .select("id, receipt_url")
      .eq("workspace_id", args.workspaceId)
      .eq("conversation_id", args.conversationId)
      .not("receipt_url", "is", null);

  if (usedReceiptsError) {
    console.error(
      "[Comprobante recuperación] No se pudieron verificar comprobantes ya usados",
      {
        orderId: order.id,
        error: usedReceiptsError.message,
      },
    );
    return false;
  }

  const usedReceiptUrls = new Set(
    (ordersWithReceipt ?? [])
      .filter((candidate) => candidate.id !== order.id)
      .map((candidate) => candidate.receipt_url)
      .filter((value): value is string => Boolean(value)),
  );

  const availableMessages = candidateMessages.filter(
    (candidate) =>
      Boolean(candidate.media_url) &&
      !usedReceiptUrls.has(candidate.media_url as string),
  );

  if (!availableMessages.length) {
    return false;
  }

  function looksLikePaymentReceipt(candidate: {
    body?: string | null;
    transcript?: string | null;
  }) {
    const normalized = normalizeIntentText(
      `${candidate.body ?? ""} ${candidate.transcript ?? ""}`,
    );

    const paymentSignals = [
      "comprobante",
      "transferencia",
      "transferido",
      "transferi",
      "pago realizado",
      "pague",
      "pagado",
      "pago",
      "deposito",
      "depositado",
      "giro",
      "banco",
      "bancaria",
      "operacion",
      "transaccion",
      "recibo",
      "importe",
      "monto",
      "gs",
      "pyg",
      "guaran",
    ];

    return paymentSignals.some((signal) =>
      normalized.includes(signal),
    );
  }

  /*
   * Primero preferimos una imagen/documento que la interpretación de IA,
   * el caption o el texto del mensaje identifique como pago/comprobante.
   */
  let selectedMessage =
    availableMessages.find((candidate) =>
      looksLikePaymentReceipt(candidate),
    ) ?? null;

  /*
   * Fallback:
   * si la IA no pudo interpretar la imagen, permitimos tomar el archivo inbound
   * más reciente no utilizado, pero SOLO si llegó como máximo 30 minutos antes
   * de la creación del pedido.
   */
  if (!selectedMessage) {
    const fallback = availableMessages[0] ?? null;

    if (fallback?.created_at) {
      const mediaCreatedAt = new Date(fallback.created_at);
      const ageMs =
        orderCreatedAt.getTime() - mediaCreatedAt.getTime();

      if (
        Number.isFinite(ageMs) &&
        ageMs >= 0 &&
        ageMs <= 30 * 60 * 1000
      ) {
        selectedMessage = fallback;
      }
    }
  }

  if (!selectedMessage?.media_url) {
    console.info(
      "[Comprobante recuperación] No se encontró un archivo reciente suficientemente confiable",
      {
        orderId: order.id,
        orderNumber: order.order_number,
        conversationId: args.conversationId,
      },
    );
    return false;
  }

  const mediaType =
    selectedMessage.media_type === "document"
      ? "document"
      : "image";

  console.info(
    "[Comprobante recuperación] Recuperando comprobante enviado antes de crear el pedido",
    {
      orderId: order.id,
      orderNumber: order.order_number,
      conversationId: args.conversationId,
      messageId: selectedMessage.id,
      mediaUrl: selectedMessage.media_url,
      mediaType,
    },
  );

  /*
   * Reutilizamos la misma función central. Como el pedido recién creado es
   * el más reciente compatible y aún no tiene receipt_url, quedará asociado
   * al pedido correcto y también se registrará payment_receipts.
   */
  return attachPaymentReceiptToLatestOrder({
    workspaceId: args.workspaceId,
    ownerId: args.ownerId,
    conversationId: args.conversationId,
    mediaPath: selectedMessage.media_url,
    mediaType,
    transcript: selectedMessage.transcript ?? null,
  });
}

export async function handleWhatsAppWebhook(payload: WebhookPayload) {
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      const messages = value?.messages ?? [];
      if (!phoneNumberId || messages.length === 0) continue;

      const { data: conn, error: connectionError } = await supabaseAdmin
        .from("whatsapp_connections")
        .select("workspace_id, user_id, phone_number_id, access_token, waba_id")
        .eq("phone_number_id", phoneNumberId)
        .maybeSingle();
      if (connectionError) {
        console.error("[BOT_SKY_WEBHOOK_CONNECTION_QUERY_FAILED]", {
          phoneNumberId, error: connectionError.message,
        });
        throw connectionError; // 503: Meta podrá reintentar, en vez de perder el evento.
      }
      if (!conn) {
        console.error("[BOT_SKY_WEBHOOK_CONNECTION_MISSING] WhatsApp sin conexión activa", {
          phoneNumberId, messages: messages.length,
        });
        continue;
      }

      // El id del evento ES la cuenta de WhatsApp Business del número (fuente oficial).
      // Si falta o quedó otro guardado, se corrige: Meta exige que coincida con la del
      // clic del anuncio para atribuir las ventas («no coincide con el identificador de clic»).
      const wabaFromEvent = String((entry as any)?.id ?? "").trim();
      if (/^\d{6,25}$/.test(wabaFromEvent) && String((conn as any).waba_id ?? "").trim() !== wabaFromEvent) {
        const previousWaba = String((conn as any).waba_id ?? "").trim() || null;
        const { error: wabaError } = await supabaseAdmin.from("whatsapp_connections").update({ waba_id: wabaFromEvent } as any)
          .eq("phone_number_id", phoneNumberId);
        if (!wabaError) {
          (conn as any).waba_id = wabaFromEvent;
          console.info("[BOT_SKY_WABA_SYNC]", JSON.stringify({ workspaceId: conn.workspace_id, previousWaba, wabaFromEvent }));
          try {
            const { resyncAfterWabaChange } = await import("@/lib/meta-capi.server");
            await resyncAfterWabaChange(conn.workspace_id);
          } catch (syncError) {
            console.warn("[BOT_SKY_WABA_SYNC] sin reenvío", syncError instanceof Error ? syncError.message : syncError);
          }
        }
      }

      // Aislar cada mensaje: un error de un contacto no debe impedir el
      // procesamiento de otros mensajes del mismo evento de Meta.
      for (const message of messages) {
        try {
          await turnClock.run({ startedAt: Date.now(), delayMs: 0, waited: false },
            () => processMessage(conn, value?.contacts?.[0]?.profile?.name ?? null, message));
        } catch (error) {
          // Algunos fallos (contacto, conversación, permisos y deduplicación)
          // ocurren ANTES del try/catch de processMessage. Antes se perdían:
          // la ruta HTTP devolvía 200 y no quedaba respuesta al cliente.
          console.error("[BOT_SKY_WEBHOOK_EARLY_FAILURE]", {
            workspaceId: conn.workspace_id,
            wamid: message.id,
            error: error instanceof Error ? error.message : String(error),
          });
          await recoverFailedInboundMessage(conn, message, error);
        }
      }
    }
  }
}

/**
 * Rescate de errores que suceden antes de la lógica de IA. No inventa precios,
 * pagos, cobertura ni confirma pedidos; informa y deja trazabilidad al vendedor.
 * La comprobación de salida reciente evita enviar otra respuesta si el envío
 * llegó a WhatsApp pero falló el guardado posterior.
 */
async function recoverFailedInboundMessage(
  conn: Conn,
  message: IncomingMessage,
  originalError: unknown,
): Promise<void> {
  const phone = String(message.from ?? "").replace(/\D/g, "");
  if (!phone) return;
  try {
    const { data: inbound } = await supabaseAdmin.from("messages")
      .select("conversation_id,created_at")
      .eq("workspace_id", conn.workspace_id)
      .eq("wamid", message.id)
      .maybeSingle();
    let conversationId: string | null = inbound?.conversation_id ?? null;
    if (!conversationId) {
      const { data: contact } = await supabaseAdmin.from("contacts")
        .select("id").eq("workspace_id", conn.workspace_id)
        .eq("phone", phone).maybeSingle();
      if (contact) {
        const { data: conversation } = await supabaseAdmin.from("conversations")
          .select("id").eq("workspace_id", conn.workspace_id)
          .eq("contact_id", contact.id).order("created_at", { ascending: true })
          .limit(1).maybeSingle();
        conversationId = conversation?.id ?? null;
      }
    }
    if (conversationId) {
      const { error: queueError } = await supabaseAdmin.from("ai_failed_messages").upsert({
        workspace_id: conn.workspace_id,
        user_id: conn.user_id,
        conversation_id: conversationId,
        wamid: message.id,
        error_message: `Webhook antes de IA: ${String(originalError instanceof Error ? originalError.message : originalError).slice(0,1300)}`,
        status: "pending",
        updated_at: new Date().toISOString(),
      }, { onConflict: "workspace_id,wamid" });
      if (queueError) console.error("[BOT_SKY_EARLY_FAILURE_QUEUE_ERROR]", queueError.message);
      await sendSilenceFallback({
        conn, workspaceId: conn.workspace_id, ownerId: conn.user_id,
        conversationId, adId: null, phone, wamid: message.id,
        reason: "No se pudo completar el procesamiento del mensaje; revisar los logs del webhook.",
        reply: "Hubo un inconveniente técnico al procesar el último mensaje. Respondé el último mensaje del cliente con el entrenamiento; si no podés, decí que un asesor lo revisa.",
        queue: false,
      });
    } else {
      // Sin conversación no hay contexto para que la IA responda: no enviar
      // texto fijo; queda registrado en los logs para revisión del vendedor.
      console.error("[BOT_SKY_EARLY_FAILURE_NO_CONVERSATION]", { workspaceId: conn.workspace_id, wamid: message.id });
    }
  } catch (recoveryError) {
    console.error("[BOT_SKY_WEBHOOK_RECOVERY_FAILED]", {
      workspaceId: conn.workspace_id,
      wamid: message.id,
      error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
    });
  }
}

/**
 * Alias de compatibilidad para rutas antiguas o imports con otros nombres.
 * Todos ejecutan exactamente el mismo webhook principal.
 */
export const processWhatsAppWebhook = handleWhatsAppWebhook;
export const processWebhook = handleWhatsAppWebhook;
export const handleWebhook = handleWhatsAppWebhook;
export const whatsappWebhookHandler = handleWhatsAppWebhook;

export default handleWhatsAppWebhook;

type Conn = {
  workspace_id: string;
  user_id: string;
  phone_number_id: string | null;
  access_token: string | null;
};

async function processMessage(conn: Conn, profileName: string | null, message: IncomingMessage) {
  const workspaceId = conn.workspace_id;
  const ownerId = conn.user_id;
  const phone = String(message.from ?? "").replace(/\D/g, "");

  if (!phone) {
    console.warn("[WhatsApp webhook] Mensaje sin teléfono válido", {
      workspaceId,
      wamid: message.id,
    });
    return;
  }

  const media = mediaOf(message);
  const referral = referralOf(message);
  // La imagen del anuncio que manda Meta vence en horas: se guarda una copia propia (pública).
  if (referral.adId && referral.mediaUrl && referral.mediaType === "image" && /fbcdn\.net/i.test(referral.mediaUrl)) {
    referral.mediaUrl = await persistAdImage(workspaceId, referral.adId, referral.mediaUrl).catch(() => referral.mediaUrl);
  }

  const latitude =
    message.type === "location" && typeof message.location?.latitude === "number"
      ? message.location.latitude
      : null;

  const longitude =
    message.type === "location" && typeof message.location?.longitude === "number"
      ? message.location.longitude
      : null;

  const locationName =
    message.type === "location"
      ? message.location?.name?.trim() || null
      : null;

  const locationAddress =
    message.type === "location"
      ? message.location?.address?.trim() || null
      : null;

  const isLocation = latitude !== null && longitude !== null && validCoords(latitude,longitude);

  const googleMapsUrl = isLocation
    ? `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`
    : null;

  let body = isLocation
    ? [
        "📍 Ubicación compartida",
        locationName,
        locationAddress,
        googleMapsUrl,
      ]
        .filter(Boolean)
        .join("\n")
    : media?.part.caption?.trim() || textOf(message);

  let mediaPath: string | null = null;
  let transcript: string | null = null;

  /*
   * Meta puede reenviar el mismo webhook. Si el wamid ya existe,
   * no volvemos a procesar ni responder el mensaje.
   */
  const { data: existingMessage, error: existingMessageError } =
    await supabaseAdmin
      .from("messages")
      .select("id")
      .eq("wamid", message.id)
      .maybeSingle();

  if (existingMessageError) throw existingMessageError;
  if (existingMessage) return;

  /*
   * Un contacto es único por workspace + teléfono normalizado.
   * Requiere el índice único indicado en la migración SQL.
   */
  const normalizedProfileName = profileName?.trim() || null;

  const { data: contact, error: contactError } = await supabaseAdmin
    .from("contacts")
    .upsert(
      {
        workspace_id: workspaceId,
        user_id: ownerId,
        phone,
        ...(normalizedProfileName ? { name: normalizedProfileName } : {}),
      },
      {
        onConflict: "workspace_id,phone",
        ignoreDuplicates: false,
      },
    )
    .select("id, name")
    .single();

  if (contactError) throw contactError;

  /*
   * Siempre reutilizamos una sola conversación por contacto.
   * Nunca se crea otro chat por venir desde un anuncio ni por tener
   * una venta anterior marcada como cerrada.
   */
  let { data: conversation, error: conversationLookupError } =
    await supabaseAdmin
      .from("conversations")
      .select("id, ai_paused, product_id, is_closed, sale_closed, ad_id")
      .eq("workspace_id", workspaceId)
      .eq("contact_id", contact.id)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

  if (conversationLookupError) throw conversationLookupError;

  let isNewConversation = false;

  if (!conversation) {
    const { data: created, error: createConversationError } =
      await supabaseAdmin
        .from("conversations")
        .insert({
          workspace_id: workspaceId,
          user_id: ownerId,
          contact_id: contact.id,
          status: "abierta",
          sale_closed: false,
          is_closed: false,
          product_id: null,
          ad_id: referral.adId,
          ad_name: referral.adName,
          ad_url: referral.adUrl,
          ad_media_url: referral.mediaUrl,
          ad_media_type: referral.mediaType,
          ...(referral.adBody ? { ad_body: referral.adBody } : {}),
          ...(referral.ctwaClid ? { ctwa_clid: referral.ctwaClid } : {}),
        } as any)
        .select("id, ai_paused, product_id, is_closed, sale_closed, ad_id")
        .single();

    if (createConversationError) {
      /*
       * Si dos webhooks llegaron juntos, el índice único puede hacer
       * que uno de los inserts falle con 23505. En ese caso recuperamos
       * la conversación que creó el otro proceso.
       */
      if (createConversationError.code !== "23505") {
        throw createConversationError;
      }

      const { data: concurrentConversation, error: concurrentLookupError } =
        await supabaseAdmin
          .from("conversations")
          .select("id, ai_paused, product_id, is_closed, sale_closed, ad_id")
          .eq("workspace_id", workspaceId)
          .eq("contact_id", contact.id)
          .single();

      if (concurrentLookupError) throw concurrentLookupError;
      conversation = concurrentConversation;
    } else {
      conversation = created;
      isNewConversation = true;
    }
  } else {
    /*
     * Una conversación vendida solamente vuelve a habilitar una venta cuando
     * el cliente expresa una intención clara de comprar otra vez o entra desde
     * un anuncio nuevo. Ubicación, forma de pago y mensajes de seguimiento
     * conservan sale_closed=true para impedir órdenes duplicadas.
     */
    const startsNewPurchase =
      conversation.sale_closed &&
      isNewPurchaseIntent(body, Boolean(referral.adId));
    // «Quiero otro igual» conserva el producto; una consulta por otro producto no.
    const sameProductRepeat = /\b(?:quiero|dame|mandame|necesito|llevo)\s+(?:otro|otra|uno mas|una mas)(?:\s+(?:igual|del mismo|de lo mismo))?\b|\b(?:otro|otra)\s+(?:igual|del mismo)\b/i.test(normalizeIntentText(body));
    if (startsNewPurchase) {
      // Los campos del checkout anterior NUNCA deben contaminar la nueva compra.
      // El historial y los registros reales en orders se conservan intactos.
      const { error: clearStateError } = await supabaseAdmin.from("bot_sale_states")
        .delete().eq("workspace_id",workspaceId).eq("conversation_id",conversation.id);
      if (clearStateError) throw clearStateError;
    }

    const { data: reopened, error: reopenError } = await supabaseAdmin
      .from("conversations")
      .update({
        status: startsNewPurchase
          ? "abierta"
          : conversation.sale_closed
            ? "vendida"
            : "abierta",
        is_closed: false,
        ...(startsNewPurchase
          ? {
              sale_closed: false,
              product_id: sameProductRepeat ? conversation.product_id : null,
            }
          : {}),
        ...(referral.adId ? { ad_id: referral.adId } : {}),
        ...(referral.adName ? { ad_name: referral.adName } : {}),
        ...(referral.adUrl ? { ad_url: referral.adUrl } : {}),
        ...(referral.mediaUrl ? { ad_media_url: referral.mediaUrl } : {}),
        ...(referral.mediaType ? { ad_media_type: referral.mediaType } : {}),
        ...(referral.adBody ? { ad_body: referral.adBody } : {}),
        ...(referral.ctwaClid ? { ctwa_clid: referral.ctwaClid } : {}),
      } as any)
      .eq("id", conversation.id)
      .eq("workspace_id", workspaceId)
      .select("id, ai_paused, product_id, is_closed, sale_closed, ad_id")
      .single();

    if (reopenError) throw reopenError;
    conversation = reopened;
  }

  if (!conversation) {
    throw new Error("No se pudo crear ni recuperar la conversación");
  }

  /*
   * Snapshot de atribución: cada mensaje conserva el anuncio vigente en ESTE
   * momento. Si Meta trae referral, ese anuncio gana; si no, se hereda el
   * anuncio actual de la conversación. Así un referral futuro no reescribe
   * históricamente los mensajes anteriores.
   */
  const attributedAdId = referral.adId ?? conversation.ad_id ?? null;

  if (media) {
    // En pruebas forzadas y durante la emergencia, guardar comprobantes e
    // imágenes sin ejecutar una API de visión que podría seguir sin saldo.
    const {data:mediaMode}=await supabaseAdmin.from("ai_settings")
      .select("emergency_mode,emergency_active_until")
      .eq("workspace_id",workspaceId).maybeSingle();
    const mediaEmergency=mediaMode?.emergency_mode==="forzado" ||
      (mediaMode?.emergency_mode==="automatico" &&
        Boolean(mediaMode.emergency_active_until && Date.parse(mediaMode.emergency_active_until)>Date.now()));
    if (!conn.access_token) {
      console.error("[WhatsApp media] La conexión no tiene access_token", {
        workspaceId,
        mediaId: media.part.id,
        type: media.type,
      });
    } else {
      // El audio se debe transcribir siempre: la configuración del modo de
      // conversación no puede impedir que la IA escuche al comprador.
      const ingested = await ingestMedia({
        workspaceId,
        accessToken: conn.access_token,
        mediaId: media.part.id!,
        type: media.type,
        allowAiInterpretation: !mediaEmergency,
      });

      mediaPath = ingested.storagePath;
      transcript = ingested.transcript;
      // Aviso al vendedor: si la IA no pudo leer una imagen, el motivo queda en la campanita.
      if (media.type === "image" && !transcript) {
        await supabaseAdmin.from("notifications").insert({
          workspace_id: workspaceId, user_id: ownerId, type: "ia",
          title: `No se pudo leer una imagen · ${phone}`,
          body: (ingested.aiError ? `Motivo: ${ingested.aiError}` : (mediaPath ? "La IA de imágenes no devolvió texto." : "No se pudo descargar o guardar la imagen de WhatsApp.")).slice(0, 240),
          link: "/inbox", audience: "user",
        });
      }

      if (transcript) {
        body =
          media.type === "audio"
            ? transcript
            : `${body && body !== `[${message.type}]` ? body + "\n" : ""}[imagen] ${transcript}`;
      }
    }
  }

  const { data: savedMessage, error: savedMessageError } = await supabaseAdmin
    .from("messages")
    .insert({
      workspace_id: workspaceId,
      user_id: ownerId,
      conversation_id: conversation.id,
      ad_id: attributedAdId,
      direction: "inbound",
      sender: "customer",
      body,
      transcript,
      media_url: mediaPath,
      media_type: media?.type ?? null,
      latitude,
      longitude,
      location_name: locationName,
      location_address: locationAddress,
      wamid: message.id,
      status: "received",
    })
    .select("id,created_at")
    .single();
  // Meta reenvía el mismo mensaje si tardamos en contestarle. Si otro intento
  // ya guardó este mensaje (índice único workspace_id + wamid), ese intento es
  // el que responde: este se detiene para no mandar la respuesta dos veces.
  if (savedMessageError?.code === "23505") {
    console.info("[BOT_SKY_DUPLICATE_DELIVERY]", JSON.stringify({conversationId:conversation.id, wamid:message.id}));
    return;
  }

  /*
   * Si ya existe un pedido anticipado para esta conversación, el archivo
   * recibido se convierte inmediatamente en su comprobante.
   */
  if (mediaPath && media) {
    await attachPaymentReceiptToLatestOrder({
      workspaceId,
      ownerId,
      conversationId: conversation.id,
      mediaPath,
      mediaType: media.type,
      transcript,
    });
  }

  await supabaseAdmin
    .from("conversations")
    .update({
      last_message: body,
      last_message_at: new Date().toISOString(),
      unread_count: 1,
    })
    .eq("id", conversation.id);

  const complaint = detectComplaint(body);
  if (complaint) {
    await supabaseAdmin.from("complaints").insert({
      workspace_id: workspaceId,
      user_id: ownerId,
      conversation_id: conversation.id,
      contact_id: contact.id,
      message_id: savedMessage?.id ?? null,
      phone,
      contact_name: contact.name,
      body,
      reason: complaint.reason,
      severity: complaint.severity,
      status: "nuevo",
    });

    await supabaseAdmin.from("notifications").insert({
      workspace_id: workspaceId,
      user_id: ownerId,
      type: "reclamo",
      title: `Reclamo detectado · ${phone}`,
      body: `${COMPLAINT_REASON_LABELS[complaint.reason] ?? "Reclamo"}: ${body.slice(0, 160)}`,
      link: "/reclamos",
      audience: "user",
    });
  }

  // Balance: one conversation credit per new conversation
  const { data: balance } = await supabaseAdmin
    .from("conversation_balances")
    .select("id, available, consumed")
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  if (isNewConversation) {
    if (!balance || balance.available <= 0) {
      console.warn("[BOT_SKY_REPLY_SKIPPED_BALANCE]", {
        workspaceId, conversationId: conversation.id,
        hasBalance: Boolean(balance), available: balance?.available ?? null,
      });
      await supabaseAdmin.from("notifications").insert({
        workspace_id: workspaceId,
        user_id: ownerId,
        type: "saldo",
        title: "Sin conversaciones disponibles",
        body: "Tu bot no respondió porque tu saldo se agotó. Recarga un plan para continuar.",
        link: "/planes",
        audience: "user",
      });
      return;
    }
    await supabaseAdmin
      .from("conversation_balances")
      .update({ available: balance.available - 1, consumed: balance.consumed + 1 })
      .eq("id", balance.id);
    await supabaseAdmin.from("conversation_usage").insert({
      workspace_id: workspaceId,
      user_id: ownerId,
      conversation_id: conversation.id,
      amount: 1,
      reason: "nueva_conversacion",
      wamid: message.id,
    });
  } else if (!balance || balance.available <= 0) {
    console.warn("[BOT_SKY_REPLY_SKIPPED_BALANCE]", {
      workspaceId, conversationId: conversation.id,
      hasBalance: Boolean(balance), available: balance?.available ?? null,
    });
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { data: recentSaldo } = await supabaseAdmin.from("notifications").select("id")
      .eq("workspace_id", workspaceId).eq("type", "saldo").gte("created_at", since).limit(1);
    if (!recentSaldo?.length) {
      await supabaseAdmin.from("notifications").insert({
        workspace_id: workspaceId, user_id: ownerId, type: "saldo",
        title: "Sin conversaciones disponibles",
        body: `Tu bot no respondió a ${phone} porque se agotaron las conversaciones de tu plan BOT SKY (no es el saldo de la API de IA). Recarga un plan para continuar.`,
        link: "/planes", audience: "user",
      });
    }
    return;
  }

  const { data: aiSettings } = await supabaseAdmin
    .from("ai_settings")
    .select("ai_enabled, reply_delay_seconds, hybrid_mode, hybrid_fallback_enabled, emergency_mode, emergency_recover_pending, emergency_dry_run, emergency_active_until")
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  const replyClock = turnClock.getStore();
  if (replyClock) {
    replyClock.delayMs = Math.min(30, Math.max(0, Number(aiSettings?.reply_delay_seconds) || 0)) * 1000;
    replyClock.workspaceId = workspaceId;
    replyClock.conversationId = conversation.id;
  }
  if (!aiSettings?.ai_enabled || conversation.ai_paused || conversation.is_closed) {
    console.warn("[BOT_SKY_REPLY_SKIPPED_SETTINGS]", {
      workspaceId, conversationId: conversation.id,
      missingAiSettings: !aiSettings,
      aiEnabled: aiSettings?.ai_enabled ?? null,
      aiPaused: Boolean(conversation.ai_paused),
      isClosed: Boolean(conversation.is_closed),
    });
    return;
  }

  const emergencyMode=(aiSettings?.emergency_mode??"automatico") as EmergencyMode;
  const emergencyWindow=Boolean(aiSettings?.emergency_active_until &&
    Date.parse(aiSettings.emergency_active_until)>Date.now());
  if (emergencyMode==="forzado" || (emergencyMode==="automatico" && emergencyWindow)) {
    const handled=await runEmergencySale({
      conn,workspaceId,ownerId,conversationId:conversation.id,
      contactId:contact.id,adId:attributedAdId,phone,wamid:message.id,
      body,mediaPath,mediaType:media?.type??null,productId:conversation.product_id,
      saleClosed:conversation.sale_closed,force:emergencyMode==="forzado",
      dryRun:aiSettings?.emergency_dry_run===true,
    });
    if(handled)return;
    if(emergencyMode==="forzado") {
      await supabaseAdmin.from("notifications").insert({
        workspace_id:workspaceId,user_id:ownerId,type:"ia",
        title:`Venta por código necesita revisión · ${phone}`,
        body:"No se pudo identificar con seguridad el producto, precio, ciudad o datos de pago.",
        link:"/inbox",audience:"user",
      });
      return;
    }
  }

  if (conversation.sale_closed) {
    let ciResult: Awaited<ReturnType<typeof handlePostSaleRecipientCi>> = null;
    try {
      ciResult = await handlePostSaleRecipientCi({client:supabaseAdmin,workspaceId,
        conversationId:conversation.id,training:(await buildWorkspaceAiContext(supabaseAdmin,workspaceId,[],conversation.product_id,phone)).training,
        customerText:message.type === "text" ? body : ""});
    } catch (error) {
      console.error("[Postventa] No se pudo actualizar la cédula",error);
      ciResult = {reply:"El pedido sigue confirmado, pero no se pudo guardar la cédula todavía; un asesor la revisará.",orderId:null};
    }
    if (ciResult) {
      // El resultado técnico de la cédula lo comunica la IA con el estilo del vendedor.
      const ciCtx = await buildWorkspaceAiContext(supabaseAdmin,workspaceId,[{role:"user",content:body}],conversation.product_id,phone);
      // Cédula guardada = último paso de la encomienda: agradecer y despedirse.
      const ciSaved = /agregu[eé] la c[eé]dula|ya est[aá] guardada/i.test(ciResult.reply);
      const ciText = await aiCompose(ciCtx, ciSaved
        ? `${ciResult.reply} Es el último dato: agradecé la compra y despedite cordialmente, sin pedir nada más.`
        : ciResult.reply);
      if (!ciText) {
        await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,phone,wamid:message.id,
          reason:"La IA no pudo responder sobre la cédula", reply:ciResult.reply, queue:false});
        return;
      }
      ciResult = {...ciResult, reply: ciText};
      const wamid=await sendWhatsAppText(conn,phone,ciResult.reply);
      await supabaseAdmin.from("messages").insert({workspace_id:workspaceId,user_id:ownerId,
        conversation_id:conversation.id,ad_id:attributedAdId,direction:"outbound",sender:"ai",
        body:ciResult.reply,response_origin:"ai",wamid,status:"sent"});
      await supabaseAdmin.from("conversations").update({last_message:ciResult.reply,
        last_message_at:new Date().toISOString(),unread_count:0}).eq("workspace_id",workspaceId).eq("id",conversation.id);
      return;
    }
  }

  // El número de casa es OPCIONAL. Si lo preguntamos al confirmar la compra,
  // interpretar solo respuestas inequívocas y guardarlas sin generar otra orden.
  if (conversation.sale_closed && !media && !isLocation) {
    const {data: recentQuestion} = await supabaseAdmin.from("messages")
      .select("body,created_at").eq("workspace_id",workspaceId)
      .eq("conversation_id",conversation.id).eq("direction","outbound")
      .order("created_at",{ascending:false}).limit(1).maybeSingle();
    const askedForHouseNumber = /¿Tu casa tiene número\?/i.test(String(recentQuestion?.body??"")) &&
      (!recentQuestion?.created_at || Date.now()-new Date(recentQuestion.created_at).getTime()<48*60*60*1000);
    const normalizedHouseReply = normalizeIntentText(body);
    const noNumber = /^(?:no|no tiene|no tengo|sin numero)(?:[.,! ]|$)/.test(normalizedHouseReply);
    const numbered = body.trim().match(/^(?:(?:numero|nro|n°|nº|casa)\s*[:#-]?\s*)?(\d{1,6}[a-zA-Z]?)(?:\s+(?:numero|nro|n°|nº)\s*(?:de\s+)?casa)?\s*[.!]?$/i);
    if (askedForHouseNumber && (noNumber || numbered)) {
      const {data: orderToClarify} = await supabaseAdmin.from("orders")
        .select("id,order_number,status,observations")
        .eq("workspace_id",workspaceId).eq("conversation_id",conversation.id)
        .neq("status","cancelado").order("created_at",{ascending:false}).limit(1).maybeSingle();
      if (orderToClarify) {
        const note=noNumber
          ? `CASA SIN NUMERO (declarado por el cliente): ${body.trim().slice(0,160)}`
          : `NUMERO DE CASA: ${numbered![1]}`;
        const prior=String(orderToClarify.observations??"")
          .split(" | ").filter((part:string)=>!/^NUMERO DE CASA:|^CASA SIN NUMERO/i.test(part));
        const {error: houseErr}=await supabaseAdmin.from("orders")
          .update({observations:[...prior,note].filter(Boolean).join(" | ")} as any)
          .eq("workspace_id",workspaceId).eq("id",orderToClarify.id);
        if (!houseErr) {
          await notifyPostSaleDeliveryData({workspaceId,ownerId,order:orderToClarify,what:"el número de casa"});
          const response=noNumber
            ? "¡Anotado! 😊 Si tu casa no tiene número, pasame una referencia fácil de ubicar (color del portón, negocio cercano o esquina), así llega mejor el delivery."
            : "¡Perfecto! 😊 Ya agregué el número de casa a las indicaciones de tu pedido.";
          const responseWamid=await sendWhatsAppText(conn,phone,response);
          await supabaseAdmin.from("messages").insert({workspace_id:workspaceId,user_id:ownerId,
            conversation_id:conversation.id,ad_id:attributedAdId,direction:"outbound",
            sender:"ai",response_origin:"code",body:response,wamid:responseWamid,status:"sent"} as any);
          await supabaseAdmin.from("conversations")
            .update({last_message:response,last_message_at:new Date().toISOString(),unread_count:0})
            .eq("workspace_id",workspaceId).eq("id",conversation.id);
          return;
        }
        console.error("[BOT_SKY_HOUSE_NUMBER_SAVE]",houseErr);
      }
    }
  }

  // POSTVENTA: nunca reiniciar checkout ni volver a preguntar la ciudad por un GPS.
  // El mensaje ya fue insertado en messages (incluidas coordenadas nativas).
  // Asociar su enlace al pedido realmente registrado, sin tocar PEDIDOS/UI.
  if (conversation.sale_closed) {
    const coordsAfterSale = isLocation && googleMapsUrl ? googleMapsUrl : coordinatesFromText(body);
    const postSaleUrl = typeof coordsAfterSale === "string" ? coordsAfterSale
      : coordsAfterSale ? `https://www.google.com/maps/search/?api=1&query=${coordsAfterSale.latitude},${coordsAfterSale.longitude}`
      : body.match(/https?:\/\/[^\s]+/i)?.[0] ?? null;
    const postSaleGps = Boolean(isLocation || coordsAfterSale ||
      (postSaleUrl && /(?:maps\.app\.goo\.gl|goo\.gl\/maps|google\.[^\s/]+\/maps|maps\.google\.)/i.test(postSaleUrl)));
    if (postSaleGps && postSaleUrl) {
      let attached = false;
      try {
        attached = await attachPostSaleGpsToLatestOrder({
          workspaceId,conversationId:conversation.id,gpsUrl:postSaleUrl,
        });
      } catch(error) {
        console.error("[BOT SKY postventa] No se pudo asociar el GPS al pedido",error);
      }
      // GPS guardado: agradecer como una persona (caso real: la IA dijo «No puedo guardar la
      // ubicación» cuando SÍ se guardó). Si el pedido ya está cargado, avisar a la tienda.
      if (attached) {
        const {data:gpsOrd}=await supabaseAdmin.from("orders").select("order_number,status,customer_name")
          .eq("workspace_id",workspaceId).eq("conversation_id",conversation.id)
          .order("created_at",{ascending:false}).limit(1).maybeSingle();
        await notifyPostSaleDeliveryData({workspaceId,ownerId,order:gpsOrd,what:"la ubicación GPS"});
        const first=firstNameOf(gpsOrd?.customer_name);
        const thanks=`¡Gracias por la ubicación${first?`, ${first}`:""}! 😊 Ya la agregué a tu pedido para que el repartidor llegue sin problema.\n\n🏠 ¿Tu casa tiene número? Pasame el número; si no, decime «sin número» y una referencia para el delivery.`;
        const tw=await sendWhatsAppText(conn,phone,thanks);
        await supabaseAdmin.from("messages").insert({workspace_id:workspaceId,user_id:ownerId,
          conversation_id:conversation.id,ad_id:attributedAdId,direction:"outbound",sender:"ai",
          response_origin:"code",body:thanks,wamid:tw,status:"sent"} as any);
        await supabaseAdmin.from("conversations").update({last_message:thanks,
          last_message_at:new Date().toISOString(),unread_count:0})
          .eq("workspace_id",workspaceId).eq("id",conversation.id);
        return;
      }
      const {data:gpsHistory}=await supabaseAdmin.from("messages")
        .select("sender,body").eq("workspace_id",workspaceId)
        .eq("conversation_id",conversation.id)
        .order("created_at",{ascending:false}).limit(24);
      const gpsChatHistory=(gpsHistory??[]).reverse().filter(m=>Boolean(m.body))
        .map(m=>({role:m.sender==="customer"?("user" as const):("assistant" as const),content:String(m.body)}));
      const gpsCtx=await buildWorkspaceAiContext(supabaseAdmin,workspaceId,gpsChatHistory,conversation.product_id,phone);
      const gpsVerified=await addVerifiedOrderContext(supabaseAdmin,gpsCtx,workspaceId,phone);
      try {
        const gpsReply=(await generateAiReply({...gpsVerified,systemInstruction:gpsVerified.systemInstruction+
          `\nHECHO VERIFICADO DEL ÚLTIMO MENSAJE: ubicación GPS ${attached?"ASOCIADA AL PEDIDO EN SUPABASE":"RECIBIDA, PERO NO SE PUDO ASOCIAR AL PEDIDO"}. Respondé natural y brevemente; no afirmes haber guardado la ubicación si no se pudo.`})).reply;
        const {data:gpsOrder}=await supabaseAdmin.from("orders")
          .select("order_number,status").eq("workspace_id",workspaceId)
          .eq("conversation_id",conversation.id).order("created_at",{ascending:false}).limit(1).maybeSingle();
        const checkedGps=safePostSaleReply({reply:gpsReply,customerText:body,
          orderNumber:gpsOrder?.order_number,orderStatus:gpsOrder?.status});
        if(checkedGps.corrected)console.warn("[BOT_SKY_POSTSALE_RECONFIRM_BLOCKED]",{conversationId:conversation.id,source:"gps"});
        const gpsWamid=await sendWhatsAppText(conn,phone,checkedGps.reply);
        await supabaseAdmin.from("messages").insert({workspace_id:workspaceId,user_id:ownerId,
          conversation_id:conversation.id,ad_id:attributedAdId,direction:"outbound",sender:"ai",
          response_origin:checkedGps.corrected?"code":"ai",body:checkedGps.reply,wamid:gpsWamid,status:"sent"} as any);
        await supabaseAdmin.from("conversations").update({last_message:checkedGps.reply,
          last_message_at:new Date().toISOString(),unread_count:0})
          .eq("workspace_id",workspaceId).eq("id",conversation.id);
      } catch(error){console.error("[BOT SKY postventa] Respuesta IA pendiente",error);}
      return;
    }
  }

  // Si una dirección llega DESPUÉS de despachar, nunca editar la logística
  // silenciosamente: avisar al vendedor para que confirme la actualización.
  // Dirección o referencia escrita DESPUÉS del pedido («Juan XXIII 2709 casi Laguna Grande»,
  // «frente a la escuela»): se agrega a las observaciones del pedido y se agradece.
  if(conversation.sale_closed && !media && !/[?¿]/.test(body) && body.length <= 300 &&
     /\b(?:calle|avenida|avda|av\.|barrio|b[°º]|casa\s*(?:n[°º.]?\s*)?\d+|esquina|esq\.|casi|c\/|frente|al lado|detr[aá]s|referencia|domicilio|direcci[oó]n|port[oó]n|muralla|edificio|depto|piso)\b/i.test(body) &&
     !/\b(?:cancel\w*|anul\w*|no quiero|cambi\w*|equivoc\w*|cuando|cu[aá]ndo|llega|reclamo)\b/i.test(body)) {
    const {data:addrOrder}=await supabaseAdmin.from("orders")
      .select("id,order_number,status,customer_name,observations,street").eq("workspace_id",workspaceId)
      .eq("conversation_id",conversation.id).neq("status","cancelado")
      .order("created_at",{ascending:false}).limit(1).maybeSingle();
    const addrText=body.replace(/\s+/g," ").trim();
    if(addrOrder && !String(addrOrder.observations??"").includes(addrText) && normalizeIntentText(String(addrOrder.street??""))!==normalizeIntentText(addrText)){
      const obs=[String(addrOrder.observations??""),`DIRECCIÓN/REFERENCIA del cliente (después del pedido): ${addrText}`].filter(Boolean).join(" | ");
      const {error:addrErr}=await supabaseAdmin.from("orders").update({observations:obs}).eq("workspace_id",workspaceId).eq("id",addrOrder.id);
      if(!addrErr){
        await notifyPostSaleDeliveryData({workspaceId,ownerId,order:addrOrder,what:"una dirección o referencia"});
        const first=firstNameOf(addrOrder.customer_name);
        const thanks=`¡Gracias${first?`, ${first}`:""}! 😊 Ya agregué esa dirección a tu pedido para el repartidor.`;
        const tw=await sendWhatsAppText(conn,phone,thanks);
        await supabaseAdmin.from("messages").insert({workspace_id:workspaceId,user_id:ownerId,
          conversation_id:conversation.id,ad_id:attributedAdId,direction:"outbound",sender:"ai",
          response_origin:"code",body:thanks,wamid:tw,status:"sent"} as any);
        await supabaseAdmin.from("conversations").update({last_message:thanks,
          last_message_at:new Date().toISOString(),unread_count:0})
          .eq("workspace_id",workspaceId).eq("id",conversation.id);
        return;
      }
    }
  }
  if(conversation.sale_closed &&
     /\b(?:calle|avenida|avda|barrio|casa\s*\d+|esquina|casi|frente|referencia|domicilio|direcci[oó]n)\b/i.test(body)) {
    const {data:lastShipped}=await supabaseAdmin.from("orders")
      .select("id,order_number,status").eq("workspace_id",workspaceId)
      .eq("conversation_id",conversation.id).order("created_at",{ascending:false}).limit(1).maybeSingle();
    if(lastShipped && ["enviado","entregado","despachado","cargado"].includes(String(lastShipped.status).toLowerCase())){
      const {data:recentNotice}=await supabaseAdmin.from("notifications")
        .select("id").eq("workspace_id",workspaceId)
        .eq("title",`Revisar dirección · ${lastShipped.order_number}`)
        .gte("created_at",new Date(Date.now()-30*60*1000).toISOString()).limit(1);
      if(!recentNotice?.length)await supabaseAdmin.from("notifications").insert({
        workspace_id:workspaceId,user_id:ownerId,type:"pedido",
        title:`Revisar dirección · ${lastShipped.order_number}`,
        body:"El cliente envió una dirección nueva después del registro/despacho. Revisá el chat y coordiná el cambio con logística antes de prometerlo.",
        link:"/pedidos",audience:"user",
      });
    }
  }

  // POSTVENTA GENERAL: una venta cerrada no vuelve al catálogo por un saludo,
  // reclamo, consulta logística o mensaje ambiguo. Solo una intención inequívoca
  // de COMPRA NUEVA puede reabrir la venta (decidido antes, al cargar conversación).
  if (conversation.sale_closed) {
    const { data: recentHistory } = await supabaseAdmin.from("messages")
      .select("sender,body").eq("workspace_id",workspaceId)
      .eq("conversation_id",conversation.id)
      .order("created_at",{ascending:false}).limit(24);
    const history=(recentHistory??[]).reverse().filter(m=>Boolean(m.body)).map(m=>({
      role:m.sender==="customer"?("user" as const):("assistant" as const),content:String(m.body),
    }));
    const ctx=await buildWorkspaceAiContext(supabaseAdmin,workspaceId,history,conversation.product_id,phone);
    const verified=await addVerifiedOrderContext(supabaseAdmin,ctx,workspaceId,phone);
    // Pide ANULAR o reclama la CANTIDAD / el pedido: se avisa al vendedor de verdad (campanita +
    // nota en el pedido) y la IA dice exactamente eso, sin inventar ni «confirmá y lo gestiono».
    const postSaleRequest = (() => {
      const t = normalizeIntentText(body);
      if (/\b(?:sin efecto|cancel\w*|anul\w*|ya no (?:lo |la )?(?:quiero|necesit\w*|nesecit\w*)|no quiero (?:el|mi|ese) pedido|deja(?:lo)? sin efecto|no (?:lo |la )?voy a (?:recibir|querer)|devol\w*)\b/.test(t)) return "anular";
      // «Ojo ciudad de Concepción le dije, no Asunción»: corrige la CIUDAD del pedido.
      if (/\b(?:le dije|te dije|no es|ojo|equivoc\w*|esta mal|cambi\w*|corrig\w*|en realidad|mejor (?:a|en|para))\b/.test(t) &&
          declaredCityFromTexts(ctx.training, [body])) return "ciudad";
      if (/\bpor ?que\b.{0,30}\b(?:\d+|dos|tres|cuatro|cinco)\s+unidades\b|\byo (?:quiero|queria|pedi|ped[ií]) (?:una|uno|1|solo una|solo uno)\b|\b(?:me cobraron|me cobran|cobraste|esta mal el (?:total|precio|pedido))\b/.test(t)) return "corregir";
      // «Necesito dos unidades», «quiero una más», «agregame otra»: cambiar la CANTIDAD del pedido ya registrado.
      if (/\b(?:necesit\w*|nesecit\w*|quiero|quisiera|mejor|serian?|aument\w*)\b[^.?!]{0,20}\b(?:dos|tres|cuatro|cinco|[2-9])\s*(?:unidad\w*|en total|de (?:esos|esas))?\s*$|\b(?:dos|tres|cuatro|cinco|[2-9])\s+unidad\w*|\b(?:una|uno|otra|otro)\s+mas\b|\b(?:agreg\w*|sum\w*)\s+(?:otra|otro|una|uno)\b/.test(t)) return "cantidad";
      return null;
    })();
    let postSaleNote = "";
    if (postSaleRequest) {
      const { data: lastOrder } = await supabaseAdmin.from("orders").select("id,order_number,observations,quantity,total,city")
        .eq("workspace_id",workspaceId).eq("conversation_id",conversation.id).order("created_at",{ascending:false}).limit(1).maybeSingle();
      if (lastOrder) {
        const newCity = postSaleRequest === "ciudad" ? declaredCityFromTexts(ctx.training, [body]) : null;
        if (postSaleRequest === "ciudad" && newCity && normalizeIntentText(newCity.city) === normalizeIntentText(String(lastOrder.city ?? ""))) {
          // Ya es la ciudad registrada: nada que corregir.
        } else {
        const marker = postSaleRequest === "anular" ? "CLIENTE PIDE ANULAR" : postSaleRequest === "ciudad" ? `CLIENTE CORRIGE LA CIUDAD A ${newCity?.city ?? "?"}`
          : postSaleRequest === "cantidad" ? "CLIENTE PIDE CAMBIAR LA CANTIDAD" : "CLIENTE RECLAMA EL PEDIDO";
        if (!String(lastOrder.observations ?? "").includes(marker)) {
          await supabaseAdmin.from("orders").update({ observations: [lastOrder.observations, `${marker}: «${body.slice(0, 160)}»`].filter(Boolean).join(" | ") } as any)
            .eq("workspace_id",workspaceId).eq("id",lastOrder.id);
          await supabaseAdmin.from("notifications").insert({
            workspace_id: workspaceId, user_id: ownerId, type: "reclamo", audience: "user", link: "/inbox",
            title: `${postSaleRequest === "anular" ? "⚠️ Piden ANULAR" : postSaleRequest === "ciudad" ? `⚠️ Corregir CIUDAD (${newCity?.city ?? "?"}) en`
              : postSaleRequest === "cantidad" ? "⚠️ Cambiar CANTIDAD en" : "⚠️ Reclamo en"} el pedido ${lastOrder.order_number} · ${phone}`,
            body: `«${body.slice(0, 200)}». Pedido: ${lastOrder.quantity} u. · ${formatGs(lastOrder.total)}. Revisalo y corregilo en DCANP.`,
          } as any);
        }
        postSaleNote = `\nEL CLIENTE ${postSaleRequest === "anular" ? "PIDE ANULAR EL PEDIDO" : "RECLAMA EL PEDIDO (cantidad, precio o datos)"}. El sistema YA avisó a la tienda (esto sí es verdad). Respondé con empatía y en 1 o 2 frases: que ya le avisaste a la tienda y que una persona lo revisa y le confirma. NO digas que lo anulaste o corregiste vos, NO le pidas que confirme y NO afirmes datos distintos a los registrados (cantidad ${lastOrder.quantity}, total ${formatGs(lastOrder.total)}): si dice que pidió otra cantidad, reconocé que puede haber un error y que la tienda lo corrige.`;
        if (postSaleRequest === "cantidad") {
          postSaleNote = `\nEL CLIENTE QUIERE CAMBIAR LA CANTIDAD DE SU PEDIDO YA REGISTRADO (hoy: ${lastOrder.quantity} u., ${formatGs(lastOrder.total)}). El sistema YA avisó a la tienda (esto sí es verdad). Respondé en 1 o 2 frases: que le pasaste el cambio a la tienda y que te confirman el nuevo total (podés decir el precio del catálogo para esa cantidad). PROHIBIDO decir «actualizaré», «actualicé» o «ya está cambiado» y PROHIBIDO pedirle que confirme: el cambio lo hace una persona.`;
        }
        if (postSaleRequest === "ciudad" && newCity) {
          const policy = deliveryPolicyForCity(newCity.city, newCity.department, ctx.training);
          postSaleNote = `\nEL CLIENTE CORRIGE LA CIUDAD DEL PEDIDO: es ${newCity.city} (no ${lastOrder.city}). El sistema YA avisó a la tienda para corregirla (esto sí es verdad). ${newCity.listed || policy ? `${newCity.city} SÍ tiene envío de esta tienda${policy?.paymentMethod === "contraentrega" ? " con pago al recibir" : ""}: NUNCA digas que no hay envío a ${newCity.city}.` : `${newCity.city} no figura en la cobertura: decí que la tienda lo revisa y le confirma; no lo niegues vos.`} Respondé con empatía en 1 o 2 frases: pedí disculpas por el error y decí que la tienda corrige la ciudad y le confirma. No digas que lo corregiste vos.`;
        }
        }
      }
    }
    const safeCtx={...verified,systemInstruction:verified.systemInstruction+postSaleNote+`\nNUNCA afirmes una cantidad, un precio o un total distinto del que figura en el pedido registrado.`+`\nPRIORIDAD ABSOLUTA: El cliente YA COMPRÓ (sale_closed=true). Esto es POSTVENTA. Contestá su último mensaje y su reclamo primero. PROHIBIDO reiniciar venta, ofrecer promociones, solicitar cantidad, ciudad, GPS, nombre o domicilio que ya proporcionó, o generar otro pedido. Si pide entrega hoy, solo confirmala si hay fecha exacta en datos verificados. Nunca afirmes haber avisado a logística, priorizado, coordinado o registrado cambios sin una herramienta que lo haga. Si envía un saludo o agradecimiento, responde muy brevemente. Evitá repeticiones.`};
    let reply:string;
    try { reply=(await generateAiReplyWithRetry(safeCtx)).reply?.trim() || ""; }
    catch (error) {
      console.error("[BOT SKY postventa] IA no disponible; pendiente",error);
      await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,phone,wamid:message.id,
        reason:`IA sin respuesta en postventa: ${error instanceof Error ? error.message : String(error)}`});
      return;
    }
    // Barrera de modalidad también en POSTVENTA: la forma de pago del pedido
    // registrado y la cobertura del vendedor no cambian por una pregunta.
    if (reply) {
      const { data: lastOrder } = await supabaseAdmin.from("orders")
        .select("city,departamento,payment_method").eq("workspace_id",workspaceId)
        .eq("conversation_id",conversation.id).order("created_at",{ascending:false}).limit(1).maybeSingle();
      if (lastOrder?.city) {
        const check = (text: string) => enforceVerifiedPaymentReply({reply:text, city:lastOrder.city,
          department:lastOrder.departamento, cityVerified:true, training:ctx.training});
        const first = check(reply);
        const registeredCod = /contra ?entrega/i.test(String(lastOrder.payment_method ?? "")) || first.paymentMethod === "contraentrega";
        const wrongForCod = registeredCod && /(?:\bbanco\b|\btitular\b|cuenta desde|\balias\b|comprobante|total a transferir|encomienda)/i.test(reply);
        if (first.corrected || wrongForCod) {
          console.warn("[BOT_SKY_POSTSALE_PAYMENT_GUARD]", JSON.stringify({conversationId:conversation.id, city:lastOrder.city, paymentMethod:lastOrder.payment_method}));
          const mode = registeredCod
            ? `El pedido ya registrado de ${lastOrder.city} es CONTRAENTREGA: el cliente paga al recibir. No digas que es encomienda ni envíes datos bancarios ni pidas comprobante; si quiere transferir, explicá según el entrenamiento que en su zona se paga al recibir.`
            : `El pedido ya registrado de ${lastOrder.city} es con pago anticipado; no prometas pago al recibir.`;
          const rewritten = await aiCompose(safeCtx, mode);
          // Último recurso: quitar solo las líneas contradictorias del texto de la IA.
          reply = rewritten && !check(rewritten).corrected ? rewritten
            : cleanReplyForPolicy(rewritten ?? reply, registeredCod ? "contraentrega" : "anticipado");
        }
      }
    }
    // Barrera de COBERTURA también en POSTVENTA: nunca negar envío a una ciudad que la tienda
    // tiene en Zonas de cobertura (caso: «Concepción no está en nuestra lista» con Concepción activa).
    if (reply && deniesShipping(reply)) {
      const mentioned = declaredCityFromTexts(ctx.training, [reply]) ?? declaredCityFromTexts(ctx.training, [body]);
      const policy = mentioned ? deliveryPolicyForCity(mentioned.city, mentioned.department, ctx.training) : null;
      if (mentioned && (mentioned.listed || policy)) {
        console.warn("[BOT_SKY_POSTSALE_COVERAGE_GUARD]", JSON.stringify({conversationId:conversation.id, city:mentioned.city}));
        const fact = `${mentioned.city} SÍ tiene envío de esta tienda${policy?.paymentMethod === "contraentrega" ? " con pago al recibir" : policy?.paymentMethod === "anticipado" ? " por encomienda con pago anticipado" : ""}. NUNCA digas que no hay envío a ${mentioned.city}. Si el cliente pide cambiar la ciudad del pedido, decí que la tienda lo corrige y le confirma.`;
        const rewritten = await aiCompose(safeCtx, fact);
        reply = rewritten && !deniesShipping(rewritten) ? rewritten
          : reply.split(/(?<=[.!?\n])\s*/).filter(part => !deniesShipping(part)).join(" ").trim() ||
            `Sí, hacemos envíos a ${mentioned.city}. 😊 Ya le avisé a la tienda para que revise tu pedido y te confirme.`;
      }
    }
    // POSTVENTA: no prometer entrega «hoy» si el pedido se confirmó después del corte (o hoy no
    // se entrega), y no inventar precios ni «confirmar» cambios de cantidad/precio.
    if (reply) {
      const { data: po } = await supabaseAdmin.from("orders").select("created_at,total,quantity,product_title,status")
        .eq("workspace_id", workspaceId).eq("conversation_id", conversation.id)
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      const dp = ctx.deliveryProfile ?? null;
      const sameDayOk = !dp || !po?.created_at || deliveryIsToday(dp, new Date(po.created_at));
      const known = new Set<number>([Number(po?.total ?? 0),
        ...ctx.products.flatMap(p => (p.product_prices ?? []).map(o => Math.round(Number(o.price)))),
      ].filter(n => n > 0));
      const badAmount = (t: string) => Boolean(po) && (t.match(/\d{1,3}(?:[.,]\d{3})+/g) ?? [])
        .some(raw => !known.has(Number(raw.replace(/[.,]/g, ""))));
      const badToday = (t: string) => !sameDayOk && promisesSameDayDelivery(t);
      // Pedido todavía «nuevo»: nadie verificó el pago ni lo despachó. No decir «el pago está
      // confirmado» ni «tu pedido está en camino» (caso real: pedido sin revisar, cliente esperando).
      const fresh = !po?.status || /^(?:nuevo|pendiente|new)$/i.test(String(po.status));
      const badStatus = (t: string) => fresh && (/\b(?:pago|transferencia|comprobante)\s+(?:ya\s+)?(?:est[aá]|fue|qued[oó])\s+(?:confirmad|verificad|acreditad|aprobad)[oa]\b/i.test(t) ||
        /\b(?:pedido|paquete|encomienda|producto)\s+(?:ya\s+)?(?:est[aá]|va|sali[oó])\s+en\s+camino\b|\best[aá]\s+en\s+camino\b|\bya\s+(?:fue|sali[oó])\s+(?:enviad[oa]|despachad[oa])\b/i.test(t));
      if (badAmount(reply) || badToday(reply) || badStatus(reply)) {
        console.warn("[BOT_SKY_POSTSALE_FACTS_GUARD]", JSON.stringify({conversationId:conversation.id, amount:badAmount(reply), today:badToday(reply), status:badStatus(reply)}));
        const fact = [
          po ? `El pedido registrado es: ${po.product_title ?? "producto"}, cantidad ${po.quantity}, total ${formatGs(Number(po.total))}. NO inventes precios ni confirmes cambios: si el cliente quiere cambiar cantidad, precio o dirección, decile que se lo pasás a la tienda para que lo modifique y le confirme.` : "",
          badToday(reply) && dp ? `Este pedido NO se entrega hoy: la entrega es ${nextDeliveryText(dp, new Date(po!.created_at))}. No digas que llega o se entrega hoy.` : "",
          badStatus(reply) ? "El pedido está REGISTRADO y la tienda todavía tiene que revisarlo: NO digas que el pago está confirmado ni que el pedido está en camino. Decí que ya está registrado y que la tienda lo revisa y le avisa la entrega." : "",
        ].filter(Boolean).join(" ");
        const rewritten = await aiCompose(safeCtx, fact);
        reply = rewritten && !badAmount(rewritten) && !badToday(rewritten) && !badStatus(rewritten) ? rewritten
          : reply.split(/(?<=[.!?\n])\s*/).filter(part => !badAmount(part) && !badToday(part) && !badStatus(part)).join(" ").trim();
      }
    }
    // La depuración de modalidad pudo dejar la respuesta vacía: una sola
    // reescritura breve antes de dar la falla por perdida.
    if (!reply) {
      const { data: postOrder } = await supabaseAdmin.from("orders").select("payment_method")
        .eq("workspace_id",workspaceId).eq("conversation_id",conversation.id)
        .order("created_at",{ascending:false}).limit(1).maybeSingle();
      const isCod = /contra ?entrega/i.test(String(postOrder?.payment_method ?? ""));
      const brief = await aiCompose(safeCtx, isCod
        ? "Respondé en 1 o 2 frases el último mensaje del cliente. Su pedido es CONTRAENTREGA: se paga en efectivo al recibir, no hace falta transferir ni enviar comprobante. No incluyas datos bancarios."
        : "Respondé en 1 o 2 frases el último mensaje del cliente sobre su pedido ya registrado, sin inventar estados de entrega.");
      if (brief) reply = isCod ? cleanReplyForPolicy(brief, "contraentrega") : brief;
    }
    if(!reply) {
      await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,phone,wamid:message.id,
        reason:"La IA devolvió una respuesta vacía en postventa", reply:"El cliente ya compró. Respondé su último mensaje sobre el pedido sin inventar estados de entrega."});
      return;
    }
    const {data:lastPersisted}=await supabaseAdmin.from("orders")
      .select("order_number,status").eq("workspace_id",workspaceId)
      .eq("conversation_id",conversation.id).order("created_at",{ascending:false}).limit(1).maybeSingle();
    reply = stripBotFillers(reply);
    // Cliente que ya compró y saluda: «¿En qué puedo ayudarte hoy?» suena a bot; un vendedor
    // pregunta por su pedido o si quiere algo más.
    reply = reply.replace(/¿\s*(?:y\s+)?(?:en\s+)?qu[eé]\s+(?:m[aá]s\s+)?(?:te\s+)?puedo\s+ayudar(?:te)?(?:\s+(?:hoy|esta\s+(?:noche|tarde|ma[ñn]ana)|espec[ií]ficamente))?\s*\??/gi,
      "¿Querés consultar algo de tu pedido o te interesa otro producto?").trim();
    const safe=safePostSaleReply({reply,customerText:body,
      orderNumber:lastPersisted?.order_number,orderStatus:lastPersisted?.status});
    if(safe.corrected)console.warn("[BOT_SKY_POSTSALE_RECONFIRM_BLOCKED]",{conversationId:conversation.id,source:"general"});
    const wamid=await sendWhatsAppText(conn,phone,safe.reply);
    await supabaseAdmin.from("messages").insert({workspace_id:workspaceId,user_id:ownerId,conversation_id:conversation.id,ad_id:attributedAdId,direction:"outbound",sender:"ai",response_origin:safe.corrected?"code":"ai",body:safe.reply,wamid,status:"sent"});
    await supabaseAdmin.from("conversations").update({last_message:safe.reply,last_message_at:new Date().toISOString(),unread_count:0}).eq("workspace_id",workspaceId).eq("id",conversation.id);
    return;
  }

  // Primera consulta de un producto identificado: enviar UNA VEZ el copy y las
  // imágenes que el VENDEDOR guardó en su catálogo. No redactar guiones aquí.
  // Después de la presentación, todas las respuestas conversacionales usan IA.
  // Un comprobante (su texto leído) no es una consulta de producto: no dispara catálogo.
  const isReceiptMedia = Boolean(media && (media.type === "image" || media.type === "document") &&
    (parseReceiptFields(transcript) || /^\s*COMPROBANTE\b/i.test(String(transcript ?? ""))));
  // An explicit multi-product purchase must reach the cart parser. A single
  // product catalog template must not consume the whole WhatsApp turn.
  const multiProductInquiry = /\b(?:quiero|quisiera|llevo|necesito|comprar|pedir|agrega|sumale)\b.{2,100}\by\b.{2,100}/i.test(normalizeIntentText(body));
  // MENSAJES SEGUIDOS: si el mensaje anterior del cliente llegó hace segundos y todavía se está
  // procesando (el producto aún no se guardó), esperar a que termine en vez de adivinar el
  // producto. Caso real: «Quiero el Cortador…» y 5 s después «Costo xfgracias» → el segundo,
  // sin producto guardado, eligió otro producto del catálogo.
  if (!conversation.product_id) {
    const { data: prevInbound } = await supabaseAdmin.from("messages").select("created_at")
      .eq("workspace_id", workspaceId).eq("conversation_id", conversation.id)
      .eq("direction", "inbound").lt("created_at", savedMessage?.created_at ?? new Date().toISOString())
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    const gapMs = prevInbound?.created_at ? Date.now() - new Date(prevInbound.created_at).getTime() : Infinity;
    if (gapMs < 25_000) {
      for (let waited = 0; waited < 10_000; waited += 1_000) {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        const { data: fresh } = await supabaseAdmin.from("conversations").select("product_id")
          .eq("workspace_id", workspaceId).eq("id", conversation.id).maybeSingle();
        if (fresh?.product_id) {
          conversation.product_id = fresh.product_id;
          console.info("[BOT_SKY_BURST_WAIT_PRODUCT]", JSON.stringify({ conversationId: conversation.id, waitedMs: waited + 1_000 }));
          break;
        }
      }
    }
  }
  // PRODUCTO POR EL ANUNCIO: si el cliente no nombra el producto, se usa el anuncio del que vino
  // (anuncio vinculado en la tabla de anuncios, o palabras clave en el título/copy del anuncio).
  const adProductHint = !conversation.product_id && attributedAdId && !isReceiptMedia && !multiProductInquiry
    ? await productHintFromAd(workspaceId, ownerId, attributedAdId, referral) : "";
  // Primero manda lo que escribió el cliente; el anuncio solo si no nombró ningún producto.
  const customerProduct = adProductHint ? await sendCatalogByKeyword({
    workspaceId, ownerId, conversationId: conversation.id, adId: attributedAdId, conn, phone, text: body, identifyOnly: true,
  }) : null;
  const catalogResult = isReceiptMedia || multiProductInquiry ? null : await sendCatalogByKeyword({
    workspaceId, ownerId, conversationId: conversation.id, currentProductId: conversation.product_id,
    adId: attributedAdId, conn, phone, text: adProductHint && !customerProduct ? adProductHint : body,
  });
  if (catalogResult?.productId && catalogResult.productId !== conversation.product_id) {
    // A fresh product selection starts its own checkout. Never carry the old
    // product/variant/quantity/receipt into this catalogue, even in the same chat.
    const { data: activeSale } = await supabaseAdmin.from("bot_sale_states").select("state")
      .eq("workspace_id", workspaceId).eq("conversation_id", conversation.id).maybeSingle();
    const activeProduct = (activeSale?.state as SaleState | undefined)?.productId ?? conversation.product_id;
    if (activeProduct !== catalogResult.productId) {
      // A saved cycle boundary prevents historic product selections, names and
      // quantities from being replayed into this new sale.
      // Cambiar de producto en MEDIO de la charla no borra los datos del cliente: si ya dijo
      // «Soy de Asunción», su nombre o su dirección, se conservan (caso real Mellystore: el bot
      // volvió a preguntar la ciudad 4 veces). Producto, variante, cantidad y comprobantes sí se reinician.
      const prev = (!conversation.sale_closed ? (activeSale as any)?.state : null) as SaleState | null | undefined;
      const keep: Partial<SaleState> = prev ? {
        ...(prev.city ? { city: prev.city, department: prev.department ?? null, cityVerified: prev.cityVerified ?? false,
          coverageStatus: prev.coverageStatus, paymentMethod: prev.paymentMethod ?? null } : {}),
        ...(prev.customerName ? { customerName: prev.customerName } : {}),
        ...(prev.street ? { street: prev.street } : {}),
        ...(prev.locationUrl ? { locationUrl: prev.locationUrl } : {}),
        ...(prev.recipientCi ? { recipientCi: prev.recipientCi } : {}),
        ...(prev.alternatePhone ? { alternatePhone: prev.alternatePhone } : {}),
      } : {};
      const { error: resetError } = await supabaseAdmin.from("bot_sale_states").upsert({
        workspace_id: workspaceId, conversation_id: conversation.id,
        state: { ...keep, productId: catalogResult.productId, cycleStartedAt: savedMessage?.created_at ?? new Date().toISOString() },
        updated_at: new Date().toISOString(),
      }, { onConflict: "workspace_id,conversation_id" });
      if (resetError) throw resetError;
      console.info("[BOT_SKY_PRODUCT_SWITCH]", JSON.stringify({conversationId: conversation.id, kept: Object.keys(keep)}));
    }
    conversation.product_id = catalogResult.productId;
    // An explicit different catalog product starts a fresh purchase even when
    // the prior purchase was already marked sold. Historical orders remain.
    conversation.sale_closed = false;
    const { error: productUpdateError } = await supabaseAdmin.from("conversations")
      .update({ product_id: catalogResult.productId, sale_closed: false, status: "abierta" })
      .eq("workspace_id", workspaceId).eq("id", conversation.id);
    if (productUpdateError) throw productUpdateError;
  }
  // Refresh the active product from the last catalog actually sent.
  // This handles messages like "3 unidades" and "Angelina Grissetti" in which
  // the customer never repeats the product name, but the catalog was just sent.
  if(!conversation.sale_closed && !catalogResult?.productId && savedMessage?.created_at){
    const {data:recentCatalog,error:recentCatalogError}=await supabaseAdmin.from("messages")
      .select("catalog_product_id,created_at")
      .eq("workspace_id",workspaceId).eq("conversation_id",conversation.id)
      .eq("direction","outbound").not("catalog_product_id","is",null)
      .gte("created_at",new Date(Date.parse(savedMessage.created_at)-48*60*60*1000).toISOString())
      .lte("created_at",savedMessage.created_at)
      .order("created_at",{ascending:false}).limit(1).maybeSingle();
    if(recentCatalogError)throw recentCatalogError;
    if(recentCatalog?.catalog_product_id && conversation.product_id!==recentCatalog.catalog_product_id){
      const {data:savedState}=await supabaseAdmin.from("bot_sale_states")
        .select("state").eq("workspace_id",workspaceId).eq("conversation_id",conversation.id).maybeSingle();
      const prev=(savedState?.state??{}) as SaleState;
      const keep:Partial<SaleState>={
        city:prev.city,department:prev.department,cityVerified:prev.cityVerified,
        coverageStatus:prev.coverageStatus,paymentMethod:prev.paymentMethod,
        customerName:prev.customerName,street:prev.street,locationUrl:prev.locationUrl,
        recipientCi:prev.recipientCi,alternatePhone:prev.alternatePhone,
      };
      const {error:stateError}=await supabaseAdmin.from("bot_sale_states").upsert({
        workspace_id:workspaceId,conversation_id:conversation.id,
        state:{...keep,productId:recentCatalog.catalog_product_id,cycleStartedAt:recentCatalog.created_at},
        updated_at:new Date().toISOString(),
      },{onConflict:"workspace_id,conversation_id"});
      if(stateError)throw stateError;
      const {error:convError}=await supabaseAdmin.from("conversations")
        .update({product_id:recentCatalog.catalog_product_id})
        .eq("workspace_id",workspaceId).eq("id",conversation.id);
      if(convError)throw convError;
      conversation.product_id=recentCatalog.catalog_product_id;
      console.info("[BOT_SKY_PRODUCT_STATE_RECONCILED]",JSON.stringify({
        conversationId:conversation.id,productId:conversation.product_id,
      }));
    }
  }
  // El copy y la foto ya constituyen la presentación del producto en este turno.
  // No enviar además una respuesta IA duplicada; IA asume los turnos siguientes.
  if (catalogResult?.sent) return;

  // «Pasame foto», «tenés video?», «mandame una imagen»: reenviar las fotos REALES del producto
  // (caso real Mellystore: la IA respondía «No puedo enviar fotos» varias veces).
  // También por AUDIO («¿me podés pasar la foto?» dicho en voz): el texto es la transcripción.
  if ((!media || media.type === "audio") && conversation.product_id &&
      !/\b(?:comprobante|transfer\w*|pago|pague|deposit\w*|captura|recibo|factura|ubicaci[oó]n|direcci[oó]n)\b/i.test(normalizeIntentText(body)) &&
      /\b(?:pas\w*|mand\w*|envi\w*|ten[eé]s|tienen|hay|quiero ver|puedo ver|mostr\w*|ver|con)\b[^.?!]{0,45}\b(?:fotos?|fotitos?|im[aá]gen(?:es)?|videos?|foto real)\b|^\s*(?:fotos?|im[aá]gen(?:es)?|videos?)\s*[?!.]*\s*$/i.test(normalizeIntentText(body))) {
    const prod = await supabaseAdmin.from("products").select("name").eq("workspace_id", workspaceId).eq("id", conversation.product_id).maybeSingle();
    const sentPhotos = await sendProductPhotos({ workspaceId, ownerId, conversationId: conversation.id, adId: attributedAdId,
      conn, phone, productId: conversation.product_id, productName: String(prod.data?.name ?? "producto"),
      wantVideo: /\bvideos?\b/i.test(normalizeIntentText(body)) });
    if (sentPhotos > 0) {
      const follow = conversation.sale_closed ? "Ahí te paso 😊" : "Ahí te paso las fotos 😊 ¿Cuántas te preparo?";
      const fw = await sendWhatsAppText(conn, phone, follow);
      await supabaseAdmin.from("messages").insert({ workspace_id: workspaceId, user_id: ownerId, conversation_id: conversation.id,
        ad_id: attributedAdId, direction: "outbound", sender: "ai", response_origin: "code", body: follow, wamid: fw, status: "sent" } as any);
      await supabaseAdmin.from("conversations").update({ last_message: follow, last_message_at: new Date().toISOString(), unread_count: 0 })
        .eq("workspace_id", workspaceId).eq("id", conversation.id);
      return;
    }
  }

  const { data: activeCycle } = await supabaseAdmin.from("bot_sale_states").select("state")
    .eq("workspace_id", workspaceId).eq("conversation_id", conversation.id).maybeSingle();
  const cycleStart = (activeCycle?.state as SaleState | null)?.cycleStartedAt;
  let historyQuery = supabaseAdmin.from("messages").select("sender, body")
    .eq("workspace_id", workspaceId).eq("conversation_id", conversation.id);
  if (cycleStart && !Number.isNaN(Date.parse(cycleStart))) {
    historyQuery = historyQuery.gte("created_at", cycleStart);
  }
  const { data: history } = await historyQuery.order("created_at", { ascending: false }).limit(24);

  const chatHistory = (history ?? [])
    .reverse()
    .filter((m) => Boolean(m.body))
    .map((m) => ({
      role: m.sender === "customer" ? ("user" as const) : ("assistant" as const),
      content: m.body as string,
    }));

  try {
    const ctx = await buildWorkspaceAiContext(
      supabaseAdmin,
      workspaceId,
      chatHistory,
      conversation.product_id,
      phone,
      conversation.id,
    );
    // IA + entrenamiento redactan siempre; el backend solo verifica y persiste.
    // Persistencia por conversación. El estado no depende de la memoria de Vercel.
    const { data: saleRow, error: saleReadError } = await supabaseAdmin
      .from("bot_sale_states").select("state")
      .eq("workspace_id", workspaceId).eq("conversation_id", conversation.id).maybeSingle();
    if (saleReadError) throw saleReadError;
    const previousSale = recoverSaleStateFromHistory(ctx, (saleRow?.state ?? {}) as SaleState, chatHistory);
    // Recover an explicitly declared recipient CI from prior CUSTOMER messages of
    // this checkout. Never read a bank receipt, an AI reply, bank alias or phone as CI.
    if(!isValidRecipientCi(previousSale.recipientCi) && previousSale.productId &&
       previousSale.cycleStartedAt && previousSale.cityVerified) {
      const {data:ciMessages,error:ciHistoryError}=await supabaseAdmin.from("messages")
        .select("body").eq("workspace_id",workspaceId)
        .eq("conversation_id",conversation.id).eq("direction","inbound")
        .gte("created_at",previousSale.cycleStartedAt)
        .order("created_at",{ascending:false}).limit(35);
      if(ciHistoryError)throw ciHistoryError;
      for(const row of ciMessages??[]){
        const found=extractRecipientCiFromCustomerText(String(row.body??""),false);
        if(!found)continue;
        previousSale.recipientCi=found;
        console.info("[BOT_SKY_RECIPIENT_CI_RECOVERED]",{conversationId:conversation.id});
        break;
      }
    }
    // La IA lee la compra EN PARALELO mientras se revisan comprobantes y estado.
    const extractState: SaleState = {...previousSale, productId: previousSale.productId ?? conversation.product_id};
    // PRIMERO ANALIZAR: la IA lee cada mensaje (también antes de elegir producto)
    // y dice qué datos trae; después se responde.
    const storedSaleState = { ...((saleRow?.state ?? {}) as SaleState) };
    const extractionPromise = !conversation.sale_closed && !isLocation && body.trim() &&
        !(media && (media.type === "image" || media.type === "document"))
      ? extractSaleWithAi(ctx, extractState).catch(extractError => {
          console.warn("[BOT_SKY_AI_EXTRACT] sin extracción", extractError instanceof Error ? extractError.message.slice(0, 200) : extractError);
          return null;
        })
      : Promise.resolve(null);
    // Reintento persistente con límite y espera: un error de Gemini no inutiliza
    // el archivo permanentemente. Los reintentos pertenecen al workspace/chat.
    if (!previousSale.receiptDocuments?.length && !previousSale.receiptPath &&
        previousSale.productId) {
      // Se lee cualquier imagen reciente aunque el método de pago todavía no
      // esté guardado: en encomienda el "anticipado" se fija recién al validar.
      const {data: recentUnparsed, error: pendingReadError} = await supabaseAdmin.from("messages")
        .select("id,media_url,media_type,transcript,created_at")
        .eq("workspace_id",workspaceId).eq("conversation_id",conversation.id)
        .eq("direction","inbound").eq("media_type","image")
        .order("created_at",{ascending:false}).limit(8);
      if (pendingReadError) console.warn("[RECEIPT_MEDIA_READ]", pendingReadError.message);
      const retryState = previousSale as SaleState & {receiptRetry?: Record<string,{count:number;lastAt:number}>};
      const ledger = retryState.receiptRetry ?? {};
      const pending = (recentUnparsed ?? []).find(row => {
        if (!row.media_url || row.transcript) return false;
        const age = Date.now() - new Date(row.created_at).getTime();
        const retry = ledger[row.media_url];
        return age >= 0 && age < 3*60*60*1000 && (!retry ||
          (retry.count < 3 && Date.now()-retry.lastAt > (retry.count === 1 ? 4_000 : 30_000)));
      });
      if (pending?.media_url) {
        const path = pending.media_url;
        try {
          const {data: blob, error: downloadError} = await supabaseAdmin.storage
            .from("chat-media").download(path);
          if (downloadError || !blob) throw downloadError ?? new Error("Archivo no accesible");
          const {describeImage,toBase64} = await import("@/lib/media-ai.server");
          const base64 = toBase64(await blob.arrayBuffer());
          // Reintento inmediato: el cliente suele mandar solo la foto y no
          // escribe más, así que no se puede esperar a su próximo mensaje.
          let description = "";
          let fields: ReturnType<typeof parseReceiptFields> = null;
          for (let attempt = 0; attempt < 3 && !fields; attempt++) {
            if (attempt > 0) await new Promise(r => setTimeout(r, 2500));
            try {
              description = await describeImage(base64,blob.type || "image/jpeg",workspaceId);
              fields = parseReceiptFields(description);
            } catch (readError) {
              if (attempt === 2) throw readError;
            }
          }
          if (!fields) {
            const {readReceiptImage} = await import("@/lib/media-ai.server");
            const receiptText = await readReceiptImage(base64,blob.type || "image/jpeg",workspaceId);
            if (receiptText && parseReceiptFields(receiptText)) { description = receiptText; fields = parseReceiptFields(receiptText); }
          }
          if (!fields) throw new Error("Gemini respondió, pero no identificó un comprobante estructurado: " + description.slice(0, 180));
          console.info("[BOT_SKY_RECEIPT_PARSED]", JSON.stringify({conversationId:conversation.id,
            path,hasAmount:fields.amountGs!==null,hasDestination:Boolean(fields.destinationAccount),
            hasBeneficiary:Boolean(fields.beneficiary)}));
          const {error: transcriptError} = await supabaseAdmin.from("messages")
            .update({transcript:description}).eq("id",pending.id)
            .eq("conversation_id",conversation.id).eq("workspace_id",workspaceId);
          if (transcriptError) throw transcriptError;
          // Si el archivo reintentado es el de ESTE mensaje, usar su lectura ahora.
          if (path === mediaPath) transcript = description;
          // Se utiliza el transcript persistido en el paso de conciliación siguiente.
          delete ledger[path];
        } catch (error) {
          const last = ledger[path]?.count ?? 0;
          ledger[path] = {count:last+1,lastAt:Date.now()};
          console.warn("[BOT_SKY_RECEIPT_RETRY]",JSON.stringify({
            workspaceId,conversationId:conversation.id,path,attempts:ledger[path].count,
            error:error instanceof Error?error.message:String(error)}));
        }
        retryState.receiptRetry = ledger;
      }
    }
    // La imagen puede estar almacenada sin transcript (Gemini falló). No se transforma
    // en pago válido por el simple hecho de existir, ni se reutiliza el precio del carrito.
    if (!previousSale.receiptPath && !previousSale.receiptDocuments?.length) {
      const {data: recentMedia, error: mediaReadError} = await supabaseAdmin.from("messages")
        .select("media_url,media_type,transcript,created_at")
        .eq("workspace_id",workspaceId).eq("conversation_id",conversation.id)
        .eq("direction","inbound").in("media_type",["image","document"])
        .order("created_at",{ascending:false}).limit(8);
      if (mediaReadError) console.warn("[BOT_SKY_RECEIPT_RECOVERY]",mediaReadError.message);
      // Conservar solamente la referencia si se reconoce un documento, nunca
      // asignarle monto sin comprobar cuenta/importe en la lectura estructurada.
      if ((recentMedia??[]).some(row=>Boolean(row.media_url) && parseReceiptFields(row.transcript))) {
        console.info("[BOT_SKY_RECEIPT_RECOVERY] Comprobante histórico disponible para revisión",conversation.id);
      }
    }
    // Evaluar tanto el adjunto del mensaje actual como un comprobante anterior
    // que quedó en messages mientras el comprador facilitaba otros datos.
    const {data: receiptHistory} = await supabaseAdmin.from("messages")
      .select("media_url,transcript,created_at")
      .eq("workspace_id",workspaceId).eq("conversation_id",conversation.id)
      .eq("direction","inbound").in("media_type",["image","document"])
      .order("created_at",{ascending:false}).limit(10);
    const receiptSources = [
      ...(mediaPath && media && (media.type === "image" || media.type === "document")
        ? [{media_url:mediaPath,transcript,created_at:new Date().toISOString()}] : []),
      ...(receiptHistory ?? []),
    ];
    // Un comprobante pertenece a una operación concreta. No reutilizar imágenes
    // ya asociadas a otra orden, incluso cuando sigan visibles en el historial.
    const candidatePaths = [...new Set(receiptSources.map(r => r.media_url).filter((x):x is string => Boolean(x)))];
    const usedReceiptPaths = new Set<string>();
    if (candidatePaths.length) {
      const [ordersUsing, receiptsUsing] = await Promise.all([
        supabaseAdmin.from("orders").select("receipt_url")
          .eq("workspace_id",workspaceId).in("receipt_url",candidatePaths),
        supabaseAdmin.from("payment_receipts").select("url")
          .eq("workspace_id",workspaceId).in("url",candidatePaths),
      ]);
      if (ordersUsing.error || receiptsUsing.error) {
        // Si no podemos verificar reutilización, no sumar el comprobante.
        console.warn("[BOT_SKY_RECEIPT_REUSE_CHECK] No se pudo consultar duplicados",{
          workspaceId,conversationId:conversation.id,
          ordersError:ordersUsing.error?.message,receiptsError:receiptsUsing.error?.message});
        receiptSources.length = 0;
        previousSale.receiptReview = "datos_no_legibles";
      } else {
        for (const row of ordersUsing.data ?? []) if (row.receipt_url) usedReceiptPaths.add(row.receipt_url);
        for (const row of receiptsUsing.data ?? []) if (row.url) usedReceiptPaths.add(row.url);
      }
    }
    if (previousSale.productId && !conversation.sale_closed) {
      const digits = (value: string) => value.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
      // Solo datos del vendedor actual: localizar el bloque bancario AUTORIZADO,
      // nunca el de ejemplos, textos históricos o entidades de otros workspaces.
      // Cada vendedor redacta distinto: sellerBankText tolera otros títulos.
      const authorizedBankBlock = sellerBankText(ctx.training);
      // Acepta: "Número de cuenta:", "N.º de cuenta:",
      // "N° de cuenta para transferencias desde otros bancos:", etc.
      // Las cuentas bancarias y los ALIAS explícitamente autorizados son
      // identificadores distintos del mismo destinatario. Nunca se debe usar
      // una cédula suelta, teléfono ni dato de otra tienda como alias válido.
      // Limpia emojis, viñetas y negritas (**Titular:**) para que las líneas
      // del entrenamiento se reconozcan aunque tengan formato de WhatsApp.
      const bankLines = authorizedBankBlock.split(/\r?\n/).map(line => line
        .replace(/[*_~`]/g, "")
        .replace(/^[^A-Za-zÁÉÍÓÚÑáéíóúñ0-9]+/u, "")
        .trim());
      const authorizedAccounts = [...new Set(bankLines.flatMap(line => {
        const match = line.trim().replace(/^[-*]\s*/, "").match(
          /(?:^|\b)(?:(?:n[úu]mero|n[.º°o\s]*|nro\.?)\s*(?:de\s+)?)?(?:cuenta|cta\.?)(?:\s|\b)[^:\d]{0,60}[:\s#]\s*([\d\s.-]{6,30})\s*$/i
        );
        const account = match?.[1]?.replace(/\D/g, "") ?? "";
        return account.length >= 6 ? [account] : [];
      }))];
      // Solo aceptar alias mencionados explícitamente en el bloque de datos
      // bancarios AUTORIZADOS del workspace. "CI del titular" por sí sola NO
      // habilita la cédula como identificador de transferencia.
      const normalizeDestination = (value: string) => {
        const result = value.toUpperCase().normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "").replace(/[\s._-]/g, "");
        // La IA puede leer la cuenta con texto extra («815060085 (Banco Familiar)»,
        // «Cuenta 815060085», «N° 815060085»): comparar solo el número de cuenta.
        const digitRun = value.replace(/(\d)[\s.-](?=\d)/g, "$1").match(/\d{6,}/g);
        // Alias = celular con código de país (+595 992…) es el mismo que 0992…
        const localPhone = (d: string) => /^5959\d{8}$/.test(d) ? d.slice(3) : d;
        if (digitRun?.length === 1 && !/^\d+$/.test(result) && !/^(?:ALIAS)?(?:CI|CEDULA|RUC)\d{5,12}$/.test(result))
          return localPhone(digitRun[0].replace(/^0+(?=\d)/, ""));
        if (!/^[A-Z0-9]{4,80}$/.test(result)) return "";
        // "CI 4804126", "C.I. 4804126" o "Alias ci 4804126" = mismo alias numérico.
        const ciDigits = result.match(/^(?:ALIAS)?(?:CI|CEDULA|RUC)(\d{5,12})$/)?.[1];
        if (ciDigits) return ciDigits.replace(/^0+(?=\d)/, "");
        return /^\d+$/.test(result) ? localPhone(result.replace(/^0+(?=\d)/, "")) : result;
      };
      const authorizedAliases = [...new Set(bankLines.flatMap(line => {
        const match = line.trim().replace(/^[-*]\s*/, "").match(
          /^(?:alias\b|clave\s+(?:de\s+)?transferencia\b)[^:]*:\s*(.+)$/i
        );
        const alias = (match?.[1]?.trim() ?? "").replace(/\s+/g, "");
        // Para evitar tomar explicaciones por alias, requerir un identificador
        // único y concreto, no una frase descriptiva.
        const normalized = /^[A-Z0-9._-]{4,80}$/i.test(alias)
          ? normalizeDestination(alias) : "";
        return normalized ? [normalized] : [];
      }))];
      const authorizedHolder = bankLines.map(line =>
        line.trim().replace(/^[-*]\s*/, "").match(/^Titular\s*:\s*(.+)$/i)?.[1]?.trim() ?? ""
      ).find(Boolean) ?? null;
      if (!authorizedAccounts.length && !authorizedAliases.length)
        console.warn("[BOT_SKY_RECEIPT_CONFIGURATION] No se encontró cuenta ni alias bancario autorizado en este vendedor",{workspaceId,conversationId:conversation.id});
      // Palabras que la IA puede agregar al leer el titular («– Banco Familiar», «Nombre:»).
      const HOLDER_NOISE = new Set(["BANCO","FAMILIAR","SAECA","SA","EKO","CUENTA","CTA","DESTINO","PARA","NOMBRE","TITULAR","BENEFICIARIO","ENTIDAD"]);
      const normalizeHolder = (value: string) => value.toUpperCase().normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "").replace(/S\.?\s*A\.?\s*E\.?\s*C\.?\s*A\.?/g, " ").replace(/[^A-Z\s]/g, " ")
        .trim().split(/\s+/).filter(token => token && !HOLDER_NOISE.has(token))
        // «E.A.S.» → «EAS»: letras sueltas seguidas forman una sigla.
        .join(" ").replace(/\b([A-Z])(?:\s+(?=[A-Z]\b))/g, "$1").split(" ").filter(Boolean);
      const compatibleHolder = (received: string | null) => {
        // La abreviación de un titular (p.ej., nombre + apellido) es habitual
        // en recibos; si es ambigua debe revisarse, no afirmarse acreditación.
        if (!authorizedHolder || !received) return true;
        const expected = normalizeHolder(authorizedHolder);
        const actual = normalizeHolder(received);
        if (actual.length < 2) return false;
        // Titular COMPLETO en el comprobante y abreviado en Datos bancarios
        // («HUGO RODOLFO AVALOS SANTANDER» con «Hugo Avalos» cargado): todas las palabras cargadas aparecen.
        const expectedWords = expected.filter(word => word.length > 1);
        if (expectedWords.length >= 2 && expectedWords.every(word => actual.includes(word))) return true;
        // Iniciales («PAMELA A. AYALA G.») deben corresponder a algún nombre autorizado.
        return actual.every(token => expected.includes(token) ||
            (token.length === 1 && expected.some(word => word.startsWith(token)))) &&
          actual.some(token => token === expected[0]) && actual.some(token => token === expected[expected.length - 1] || token === expected[expected.length - 2]);
      };
      for (const source of receiptSources) {
        const candidate = parseReceiptFields(source.transcript);
        if (!source.media_url || !candidate) continue;
        // Nunca usar un recibo ya consumido ni documentos antiguos de otro ciclo.
        if (usedReceiptPaths.has(source.media_url)) continue;
        const ageMs = Date.now() - new Date(source.created_at).getTime();
        if (!Number.isFinite(ageMs) || ageMs < -60000 || ageMs > 3*60*60*1000) continue;
        if (previousSale.receiptDocuments?.some(r => r.path === source.media_url)) continue;
        const receivedDestinations = [candidate.destinationAccount, candidate.destinationAlias]
          .filter((value): value is string => Boolean(value && value.trim()));
        // Hay bancos que muestran el ALIAS donde otros muestran la cuenta.
        // Admitir ambos campos y sus formatos, siempre cotejándolos con los
        // identificadores autorizados de ESTE vendedor únicamente.
        const destinationChecks = receivedDestinations.map(value => {
          const normalized = normalizeDestination(value);
          const visibleDigits = value.replace(/\D/g, "");
          // Muchos bancos muestran la cuenta destino enmascarada (****8085):
          // no es una cuenta distinta; se compara con los últimos dígitos.
          const masked = /[*xX•·]{2,}/.test(value) && visibleDigits.length >= 3;
          const accountMatch = normalized !== "" && authorizedAccounts.some(account =>
            normalizeDestination(String(account)) === normalized);
          const maskedMatch = masked && authorizedAccounts.some(account => String(account).endsWith(visibleDigits));
          const aliasMatch = authorizedAliases.includes(normalized) && normalized !== "";
          // Solo un identificador con número (cuenta o CI) puede contradecir la cuenta autorizada;
          // un texto sin dígitos («BANCO FAMILIAR S.A.E.C.A.», «PYG») no es un destino distinto.
          const hasNumber = /\d{4,}/.test(value.replace(/[\s.-]/g, ""));
          // Error de lectura de UN dígito (p. ej. «8150600085» por «815060085»): solo
          // cuenta si la titular también coincide (se verifica más abajo).
          // El banco agrega código de sucursal/producto («AH-0125 0055313002» por «010055313002»):
          // mismos últimos 10 dígitos de una cuenta de 10+ dígitos. Solo cuenta si el titular coincide.
          const receivedDigits = value.replace(/\D/g, "");
          const branchMatch = !accountMatch && receivedDigits.length >= 10 && authorizedAccounts.some(account => {
            const d = String(account).replace(/\D/g, "");
            return d.length >= 10 && receivedDigits.slice(-10) === d.slice(-10);
          });
          const nearMatch = !accountMatch && /^\d{8,}$/.test(normalized) &&
            authorizedAccounts.some(account => oneDigitApart(normalizeDestination(String(account)), normalized));
          return { accountMatch, aliasMatch, masked, maskedMatch, hasNumber, nearMatch: nearMatch || branchMatch };
        });
        // Un identificador completo que contradice la cuenta autorizada bloquea;
        // uno enmascarado solo cuenta si sus últimos dígitos coinciden.
        const holderOkEarly = compatibleHolder(candidate.beneficiary);
        // Si la cuenta o el alias autorizados aparecen COMPLETOS, el comprobante va a la
        // cuenta del vendedor: otro número leído (n.º de comprobante/operación, cuenta de
        // origen) es un error de lectura, no un destino distinto.
        const holderConfirms = Boolean(authorizedHolder && candidate.beneficiary && compatibleHolder(candidate.beneficiary));
        const anyFullMatch = destinationChecks.some(check => check.accountMatch || check.aliasMatch) ||
          (holderConfirms && destinationChecks.some(check => check.nearMatch));
        const accountOk = anyFullMatch || (destinationChecks.length > 0 &&
          destinationChecks.some(check => check.accountMatch || check.aliasMatch || check.maskedMatch) &&
          destinationChecks.every(check => check.accountMatch || check.aliasMatch || check.maskedMatch || !check.hasNumber ||
            // Una cuenta enmascarada que no coincide (p. ej. la de ORIGEN «**** 1904») no anula la cuenta completa.
            check.masked)) ||
          // Comprobante que solo identifica al destinatario por su NOMBRE completo autorizado.
          (destinationChecks.length === 0 && Boolean(authorizedHolder && candidate.beneficiary && holderOkEarly &&
            normalizeHolder(candidate.beneficiary).filter(t => t.length > 1).length >= 2));
        const wrongAccount = destinationChecks.length > 0 && !accountOk;
        const holderOk = compatibleHolder(candidate.beneficiary);
        // Con la cuenta o el alias COMPLETOS coincidiendo, un titular distinto suele ser
        // el nombre de ORIGEN leído por error (el comprobante tiene dos «Nombre»).
        const fullDestinationMatch = destinationChecks.some(c => c.accountMatch || c.aliasMatch);
        const wrongHolder = Boolean(authorizedHolder && candidate.beneficiary && !holderOk && !fullDestinationMatch);
        // Cuenta enmascarada SIN cuenta/alias completos: exigir titular visible y compatible.
        // El alias autorizado alcanza por sí solo (si aparece un titular, debe coincidir).
        const onlyMasked = destinationChecks.some(c => c.maskedMatch) && !destinationChecks.some(c => c.accountMatch || c.aliasMatch);
        const missingAliasHolder = Boolean(onlyMasked && authorizedHolder &&
          (!candidate.beneficiary || !holderOk));
        const amountOk = candidate.amountGs !== null && Number.isSafeInteger(candidate.amountGs);
        // Titular COMPLETO (nombre y apellidos, 3+ palabras) igual al autorizado: el pago fue a la
        // titular de la tienda aunque la cuenta sea otra suya (otro banco/financiera) o la cuenta
        // cargada esté mal escrita. Se acepta y se avisa al vendedor para que verifique el ingreso.
        const fullHolderTokens = candidate.beneficiary ? normalizeHolder(candidate.beneficiary).filter(t => t.length > 1) : [];
        const strongHolder = Boolean(authorizedHolder && candidate.beneficiary && holderOk && fullHolderTokens.length >= 3 &&
          normalizeHolder(authorizedHolder).filter(t => t.length > 1).every(t => fullHolderTokens.includes(t)));
        const acceptedByHolder = !accountOk && strongHolder && amountOk && !missingAliasHolder;
        if (acceptedByHolder) {
          console.warn("[BOT_SKY_RECEIPT_ACCEPTED_BY_HOLDER]",JSON.stringify({conversationId:conversation.id,path:source.media_url,
            read:{destinationAccount:candidate.destinationAccount,destinationAlias:candidate.destinationAlias,beneficiary:candidate.beneficiary,amountGs:candidate.amountGs},authorizedAccounts}));
          await supabaseAdmin.from("notifications").insert({
            workspace_id: workspaceId, user_id: ownerId, type: "ia",
            title: `Verificar pago · ${phone}`,
            body: `Comprobante a nombre de ${candidate.beneficiary} por ${candidate.amountGs} Gs. a la cuenta ${candidate.destinationAccount ?? candidate.destinationAlias ?? "?"}, distinta de la cargada en Datos bancarios. Se registró el pedido: confirmá que entró el dinero y corregí los Datos bancarios si hace falta.`.slice(0, 240),
            link: "/inbox", audience: "user",
          });
        }
        if (!acceptedByHolder && (!accountOk || !amountOk || wrongHolder || missingAliasHolder)) {
          console.warn("[BOT_SKY_RECEIPT_REJECTED]",JSON.stringify({conversationId:conversation.id,
            path:source.media_url,hasConfiguredAccount:authorizedAccounts.length > 0,
            hasConfiguredAlias:authorizedAliases.length > 0,
            hasDestination:Boolean(receivedDestinations.length),amountOk,wrongAccount,wrongHolder,missingAliasHolder,
            read:{destinationAccount:candidate.destinationAccount,destinationAlias:candidate.destinationAlias,
              beneficiary:candidate.beneficiary,amountGs:candidate.amountGs,operation:candidate.operation},
            authorizedAccounts,authorizedAliases}));
          // Aviso al vendedor con lo que se leyó, para que sepa por qué no se aceptó.
          await supabaseAdmin.from("notifications").insert({
            workspace_id: workspaceId, user_id: ownerId, type: "ia",
            title: `Comprobante no aceptado · ${phone}`,
            body: [
              wrongAccount ? "La cuenta o alias de destino no coincide con los datos bancarios del entrenamiento." : "",
              wrongHolder || missingAliasHolder ? "El titular no coincide o no se ve." : "",
              !amountOk ? "No se pudo leer el monto." : "",
              `Leído: monto ${candidate.amountGs ?? "?"}, destino ${candidate.destinationAccount ?? candidate.destinationAlias ?? "?"}, titular ${candidate.beneficiary ?? "?"}.`,
            ].filter(Boolean).join(" ").slice(0, 240),
            link: "/inbox", audience: "user",
          });
          // El último comprobante incompleto bloquea el registro; jamás se inventa monto.
          // No se debe sobreescribir un comprobante válido anterior con otro ilegible.
          if (!previousSale.receiptDocuments?.length)
            previousSale.receiptReview = wrongAccount || wrongHolder ? "cuenta_destino_distinta" : "datos_no_legibles";
          continue;
        }
        previousSale.receiptDocuments = previousSale.receiptDocuments ?? [];
        const op = candidate.operation?.trim() ?? null;
        // El mismo comprobante reenviado (otra foto/captura) no se suma dos veces:
        // misma operación, o mismo importe sin número de operación comparable.
        const opDigits = (v: string | null | undefined) => String(v ?? "").replace(/\D/g, "");
        const duplicate = previousSale.receiptDocuments.some(r =>
          r.path === source.media_url ||
          (op && r.operation && opDigits(r.operation) === opDigits(op) && opDigits(op) !== "") ||
          (r.amountGs === candidate.amountGs && (!op || !r.operation || opDigits(r.operation) === opDigits(op))));
        if (!duplicate) previousSale.receiptDocuments.push({
          path:source.media_url,amountGs:candidate.amountGs!,operation:op});
        previousSale.receiptPath = previousSale.receiptDocuments[0]?.path ?? source.media_url;
        previousSale.receiptReview = null;
        // El comprobante no acredita dinero. Para un destino fuera de
        // contraentrega y con política nacional, el método sí es anticipado.
        if (previousSale.cityVerified && previousSale.city && previousSale.department &&
            sellerAllowsNationwideAdvance(ctx.training) &&
            !verifiedCoverage(previousSale.city,previousSale.department,parseCoverage(ctx.training))?.active) {
          previousSale.paymentMethod = "anticipado";
        }
      }
    }

    // LA IA ENTIENDE LA COMPRA: lee la conversación y devuelve opción, ciudad,
    // nombre y dirección en cualquier redacción. El código solo verifica cada
    // dato (catálogo, cobertura, texto real del cliente) y completa lo que falta.
    let aiApplied: string[] = [];
    const extraction = await extractionPromise;
    if (extraction) {
      // Aplicar sobre el estado ACTUAL (puede haber cambiado por un comprobante).
      const current: SaleState = {...previousSale, productId: previousSale.productId ?? extractState.productId};
      const customerTexts = chatHistory.filter(h => h.role === "user").slice(-16).map(h => h.content);
      aiApplied = applyAiExtraction(ctx, current, extraction, customerTexts);
      if (aiApplied.length) Object.assign(previousSale, current);
      // Lo que las reglas «adivinaron» del historial sin respaldo del análisis se descarta.
      const vetoed = vetoUnsupportedChanges(ctx, storedSaleState, previousSale, extraction, customerTexts);
      console.info("[BOT_SKY_AI_EXTRACT]", JSON.stringify({conversationId:conversation.id, extraction, applied:aiApplied, vetoed}));
    }
    // Persistir recuperación antes de que la IA vuelva a intervenir.
    if (!conversation.sale_closed) {
      const { error: recoveryError } = await supabaseAdmin.from("bot_sale_states").upsert({
        workspace_id: workspaceId, conversation_id: conversation.id,
        state: previousSale, updated_at: new Date().toISOString(),
      }, { onConflict: "workspace_id,conversation_id" });
      if (recoveryError) throw recoveryError;
    }
    // GPS se conserva incluso si la IA responde a continuación. Datos geográficos
    // del mensaje NO son una ciudad confirmada hasta verificar la geocodificación.
    const explicitCoordinates = isLocation && latitude !== null && longitude !== null
      ? { latitude, longitude } : coordinatesFromText(body);
    const isGpsMessage = Boolean(explicitCoordinates || googleMapsUrl || /https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps|(?:www\.)?google\.[^\s/]+\/maps)/i.test(body));
    const gpsUrl = googleMapsUrl || (explicitCoordinates
      ? `https://www.google.com/maps/search/?api=1&query=${explicitCoordinates.latitude},${explicitCoordinates.longitude}`
      : null);
    if (gpsUrl) previousSale.locationUrl = gpsUrl;
    // No deducimos la ciudad a partir de coordenadas: el cliente la confirma.
    // Si una ciudad ya estaba confirmada en ESTA conversación, se conserva.
    if (isGpsMessage && !previousSale.cityVerified) {
      previousSale.city = null;
      previousSale.department = null;
      previousSale.coverageStatus = "unknown";
      previousSale.awaiting = "city";
    }
    if (isGpsMessage) {
      const { error: gpsSaveError } = await supabaseAdmin.from("bot_sale_states").upsert({
        workspace_id:workspaceId,conversation_id:conversation.id,state:previousSale,
        updated_at:new Date().toISOString()
      },{onConflict:"workspace_id,conversation_id"});
      if(gpsSaveError) throw gpsSaveError;
    }
    const intent = isGpsMessage ? "checkout" : classifyCustomerIntent(body);
    // No permitir que texto libre en el nombre/dirección de la ubicación se
    // confunda con ciudades o información del checkout.
    const locationReminder = !isGpsMessage && /\b(?:ya (?:te|le|les) (?:pase|envie|mande)|ya (?:comparti|envie)|ahi ya (?:te|le) pase)\b/i.test(body.normalize("NFD").replace(/[\u0300-\u036f]/g,"")) && /\b(?:ubicacion|gps|maps|localizacion)\b/i.test(body.normalize("NFD").replace(/[\u0300-\u036f]/g,""));
    // Si el GPS está guardado, reconocer el dato real en vez de pedirlo otra vez.
    // El resto de mensajes complejos sigue yendo a la IA.
    const savedSaleReadyForFinalization = Boolean(locationReminder && previousSale.locationUrl && previousSale.cityVerified && previousSale.customerName && previousSale.productId && previousSale.quantity);
    const saleInput = isGpsMessage ? `📍 Ubicación compartida${gpsUrl?`\n${gpsUrl}`:""}` : savedSaleReadyForFinalization ? "Confirmo mis datos para registrar el pedido" : body;
    // Una compra pendiente con comprobante debe seguir en el flujo de checkout
    // incluso si el comprador escribe «y de paso» o pregunta por la demora.
    // Nunca confundirla con una compra ya cerrada ni confirmar sin INSERT.
    const hasPendingDocumentedCheckout = Boolean(!conversation.sale_closed &&
      previousSale.productId && previousSale.cityVerified &&
      ((previousSale.receiptDocuments?.length ?? 0) > 0 || previousSale.receiptPath));
    const awaitingCheckoutDetail = Boolean(previousSale.productId &&
      (["name", "recipient_ci", "details", "address", "quantity", "variant", "city"].includes(String(previousSale.awaiting ?? "")) ||
        hasPendingDocumentedCheckout) &&
      !/\b(?:gracias|chau|adios|no quiero|cancelar|reclamo|mi pedido|donde esta)\b/i.test(normalizeIntentText(body)));
    // Los archivos de pago forman parte del checkout activo aunque el clasificador
    // de intención no reconozca texto de una imagen. No tratar imágenes aisladas
    // como comprobantes cuando no hay una compra anticipada en curso.
    const pendingAdvanceReceipt = Boolean(previousSale.productId &&
      /anticip|transfer|deposit|giro/i.test(String(previousSale.paymentMethod ?? "")) &&
      mediaPath && media && (media.type === "image" || media.type === "document"));
    // Preguntar por la tienda no es proporcionar ciudad ni continuar checkout.
    // Solo se clasifica la intención: el contenido de la respuesta lo crea la IA
    // desde el entrenamiento de este workspace.
    const asksAboutSeller = /\b(?:de\s+d[oó]nde\s+(?:son|son\s+ustedes|es\s+(?:la\s+)?tienda|est[aá]n|queda)|d[oó]nde\s+(?:queda|est[aá])\s+(?:la\s+)?(?:tienda|local|negocio)|tienen\s+(?:local|sucursal|direcci[oó]n)|cu[aá]l\s+es\s+(?:su|la)\s+direcci[oó]n)\b/i.test(body);
    const bypassSale = asksAboutSeller || (!aiApplied.length && !pendingAdvanceReceipt && intent !== "checkout" && !savedSaleReadyForFinalization && !awaitingCheckoutDetail &&
      !(previousSale.productId && !conversation.sale_closed && /(?:calle|barrio|casi|esquina|avenida|ruta|direccion|ubicacion|^[\p{L}]+(?:\s+[\p{L}]+){1,3}$)/iu.test(body)));
    const answerContextBase = intent === "order_status"
      ? await addVerifiedOrderContext(supabaseAdmin, ctx, workspaceId, phone)
      : ctx;
    const answerContext = isGpsMessage ? {...answerContextBase, systemInstruction:answerContextBase.systemInstruction +
          `\nUBICACIÓN RECIBIDA: GPS guardado: ${Boolean(previousSale.locationUrl)}. `+
          `Ciudad verificada: ${previousSale.cityVerified ? previousSale.city : "NO VERIFICADA"}. `+
          `Estado de cobertura: ${previousSale.coverageStatus??"unknown"}. `+
          `No inventes ciudad, departamento ni cobertura. Si está NO VERIFICADA, pedí ciudad. `+
          `Nunca pidas pago anticipado por una ubicación desconocida. `+
          `La IA no puede registrar un pedido ni modificar precios a partir de la ubicación.`}
      : bypassSale ? addPendingSaleContext(answerContextBase, previousSale) : answerContextBase;
    if (asksAboutSeller) {
      answerContext.systemInstruction += "\nPRIORIDAD PARA ESTE MENSAJE: el cliente pregunta por la ubicación u origen de LA TIENDA, NO informa su ciudad de entrega. Respondé la consulta concreta basándote exclusivamente en el entrenamiento de este vendedor. Si la dirección de la tienda no está documentada, indicá que no tenés ese dato confirmado. No repitas la pregunta anterior de ciudad en esta respuesta ni cambies los datos guardados del pedido. Conservá el progreso para el siguiente turno.";
    }
    // «¿Envía a Ciudad del Este?»: una PREGUNTA que nombra una ciudad de la
    // cobertura del vendedor fija esa ciudad, para que la IA responda con la
    // modalidad oficial (contraentrega) y no la deduzca por su cuenta.
    // Ciudad de entrega que el cliente ya nombró («A Lambaré cuánto sería el
    // delivery», también antes de elegir producto o antes de mandar un GPS): se
    // fija con la modalidad de la cobertura del ENTRENAMIENTO, para que la IA no
    // la deduzca por su cuenta.
    if (!conversation.sale_closed && !asksAboutSeller && !previousSale.cityVerified) {
      const recentCustomer = (ctx.history ?? []).filter(h => h.role === "user").slice(-4).map(h => h.content);
      // El GPS de WhatsApp a veces trae la dirección escrita («…, Asunción, PY»).
      const gpsAddressText = [locationName, locationAddress].filter(Boolean).join(", ");
      const declared = declaredCityFromTexts(ctx.training, isGpsMessage
        ? [...recentCustomer, ...(gpsAddressText ? [gpsAddressText] : [])] : [...recentCustomer, body]);
      if (declared) {
        applyDeclaredCity(previousSale, declared, ctx.training);
        const { error: askedCityError } = await (supabaseAdmin.from("bot_sale_states") as any).upsert({
          workspace_id:workspaceId,conversation_id:conversation.id,state:previousSale,
          updated_at:new Date().toISOString()
        },{onConflict:"workspace_id,conversation_id"});
        if (askedCityError) throw askedCityError;
      }
    }
    // Cliente que vuelve: si el bot ofreció «los datos de la vez pasada» y dijo que sí, se completan.
    const customerMemory = await import("@/lib/customer-memory.server")
      .then(m => m.loadCustomerMemory(workspaceId, contact.id, phone)).catch(() => null);
    if (customerMemory && !conversation.sale_closed) {
      const { applyRememberedData } = await import("@/lib/customer-memory.server");
      const lastBotText = [...chatHistory].reverse().find(h => h.role === "assistant")?.content ?? "";
      const remembered = applyRememberedData(previousSale, customerMemory, lastBotText, body, ctx.training);
      if (remembered.length) console.info("[BOT_SKY_CUSTOMER_MEMORY]", JSON.stringify({conversationId:conversation.id, applied:remembered}));
    }
    const beforeRules: SaleState = { ...previousSale };
    const ruleStep = !bypassSale
      ? advanceRuleSale(ctx, saleInput, previousSale, media && (media.type === "image" || media.type === "document") ? mediaPath : null, gpsUrl)
      : null;
    // Inyectar a la IA solo datos de venta efectivamente reconocidos por código.
    const verifiedSaleState = ruleStep?.state ?? previousSale;
    // Las reglas de este mensaje tampoco pueden cambiar ciudad, dirección o nombre
    // si el análisis de la IA dice que el mensaje no trae ese dato.
    if (extraction) {
      const vetoedRules = vetoUnsupportedChanges(ctx, beforeRules, verifiedSaleState, extraction,
        chatHistory.filter(h => h.role === "user").slice(-16).map(h => h.content));
      if (vetoedRules.length) console.info("[BOT_SKY_ANALYSIS_VETO]", JSON.stringify({conversationId:conversation.id, vetoed:vetoedRules, kinds:extraction.last_kinds}));
    }
    // Pestaña «Zonas de cobertura»: ciudad marcada «Sin envío» ⇒ no hay modalidad ni pedido.
    normalizeNoShipping(verifiedSaleState, ctx.training);
    // «¿Tienen para transferencia?», «te transfiero»: en ciudades con pago al recibir el
    // cliente puede elegir transferencia (si la tienda lo acepta); el envío sigue a domicilio.
    {
      const wantsTransfer = customerWantsTransfer(body);
      // También si el producto tiene descuento por pago anticipado (la tienda ya acepta transferencia ahí).
      const productAllowsTransfer = (Number(ctx.products.find(p => p.id === verifiedSaleState.productId)?.advance_discount_percent) || 0) > 0;
      if (wantsTransfer !== null) verifiedSaleState.payByTransfer = wantsTransfer && (codTransferAllowed(ctx.training) || productAllowsTransfer);
    }
    // Fuente autoritativa: cobertura del vendedor, nunca una inferencia de IA.
    const officialDelivery = verifiedSaleState.cityVerified
      ? deliveryPolicyForCity(verifiedSaleState.city,verifiedSaleState.department,ctx.training) : null;
    if (officialDelivery?.paymentMethod) verifiedSaleState.paymentMethod = officialDelivery.paymentMethod;
    answerContext.saleState = verifiedSaleState;
    console.info("[BOT_SKY_CHECKOUT_STATE]", JSON.stringify({conversationId:conversation.id,
      coverageRows:parseCoverage(ctx.training).length,productId:verifiedSaleState.productId,
      city:verifiedSaleState.city,department:verifiedSaleState.department,
      cityVerified:verifiedSaleState.cityVerified,hasName:Boolean(verifiedSaleState.customerName),
      hasAddress:Boolean(verifiedSaleState.street||verifiedSaleState.locationUrl),
      optionId:verifiedSaleState.optionId,awaiting:verifiedSaleState.awaiting,
      paymentMethod:verifiedSaleState.paymentMethod,receiptCount:verifiedSaleState.receiptDocuments?.length??0,
      receiptReview:verifiedSaleState.receiptReview??null}));
    // Ciudad sin envío (pestaña Zonas de cobertura): solo vale la instrucción de «sin envío».
    // Producto y opción del ciclo: delivery por opción y descuento por pago anticipado.
    const chargeProduct = ctx.products.find(p => p.id === verifiedSaleState.productId);
    const chargeOption = chargeProduct?.product_prices?.find(o => o.id === verifiedSaleState.optionId);
    const chargePacks = chargeOption && verifiedSaleState.quantity ? Math.max(1, Math.round(Number(verifiedSaleState.quantity) / Math.max(1, Number(chargeOption.quantity) || 1))) : 1;
    const chargeListTotal = chargeOption ? Number(chargeOption.price) * chargePacks : 0;
    const productDiscountPct = Number(chargeProduct?.advance_discount_percent) || 0;
    const codCity = deliveryPolicyForCity(verifiedSaleState.city, verifiedSaleState.department, ctx.training)?.paymentMethod === "contraentrega";
    const codTransferActive = Boolean(verifiedSaleState.payByTransfer) && (codTransferAllowed(ctx.training) || productDiscountPct > 0) && codCity;
    const cycleCharges = orderCharges({ products: ctx.products, productId: verifiedSaleState.productId,
      optionIds: [verifiedSaleState.optionId], city: verifiedSaleState.cityVerified ? verifiedSaleState.city : null,
      department: verifiedSaleState.department, training: ctx.training, payByTransfer: codTransferActive, productsTotal: chargeListTotal });
    // Envío que se cobra: el de la ciudad, o si la ciudad no tiene, el delivery de la opción elegida.
    const cityShippingFee = verifiedSaleState.cityVerified ? cycleCharges.shippingFee : 0;
    const discountInstruction = codCity && productDiscountPct > 0 && chargeListTotal > 0
      ? (codTransferActive
        ? `\nDESCUENTO POR PAGO ANTICIPADO APLICADO (${productDiscountPct}%): el cliente paga antes por transferencia. Total a transferir: ${formatGs(chargeListTotal + cityShippingFee - Math.round(chargeListTotal * productDiscountPct / 100))} (productos ${formatGs(chargeListTotal)} − ${productDiscountPct}%${cityShippingFee ? ` + envío ${formatGs(cityShippingFee)}` : ""}). Usá ese total exacto.`
        : `\nDESCUENTO POR PAGO ANTICIPADO DISPONIBLE: ${productDiscountPct}% si paga ANTES por transferencia (total ${formatGs(chargeListTotal + cityShippingFee - Math.round(chargeListTotal * productDiscountPct / 100))} en vez de ${formatGs(chargeListTotal + cityShippingFee)}). Mencionalo UNA sola vez, junto con el total a pagar al recibir; si no lo quiere, sigue con pago al recibir. No insistas.`)
      : "";
    const codTransferInstruction = codTransferActive
      ? `\nPAGO POR TRANSFERENCIA (lo pidió el cliente; la tienda lo acepta): el envío a ${verifiedSaleState.city} sigue siendo a domicilio, con la dirección o ubicación. Pasale los datos bancarios oficiales de la tienda y el total; que mande el comprobante cuando transfiera. NO digas encomienda. El pedido se registra igual con nombre y dirección, aunque todavía no haya mandado el comprobante.`
      : (deliveryPolicyForCity(verifiedSaleState.city, verifiedSaleState.department, ctx.training)?.paymentMethod === "contraentrega" && codTransferAllowed(ctx.training)
        ? "\nSi el cliente pregunta si puede pagar por transferencia: SÍ puede (envío igual a domicilio). Por defecto paga al recibir; no ofrezcas transferencia si no la pide."
        : "");
    // OBJECIONES (venta consultiva): «está caro», «dejame pensarlo». En ese turno la IA recibe la
    // instrucción concreta con el VALOR real del producto (problema que resuelve, promo, descuento).
    const objectionText = normalizeIntentText(body);
    const priceObjection = /\b(?:caro|carisimo|muy caro|es mucho|mucha plata|elevado|no me alcanza|no tengo tanto|mas barato|algo mas economico|rebaja|me haces precio|ultimo precio)\b/.test(objectionText);
    const thinkObjection = /\b(?:lo pienso|pensarlo|lo voy a pensar|voy a pensar|despues te aviso|luego te aviso|te aviso|te confirmo|lo consulto|consultar con|consulto con|mi (?:esposo|esposa|marido|senora|pareja)|cuando cobre|a fin de mes|mas adelante|otro dia|por ahora no|ahora no)\b/.test(objectionText);
    const promoOption = (chargeProduct?.product_prices ?? []).filter(o => Number(o.quantity) > 1).sort((a, b) => Number(a.price) / Number(a.quantity) - Number(b.price) / Number(b.quantity))[0];
    const valueFacts = [
      chargeProduct?.pain_point ? `Problema que le resuelve: ${chargeProduct.pain_point}.` : "",
      promoOption ? `Promo real: ${promoOption.label} a ${formatGs(Number(promoOption.price))}.` : "",
      productDiscountPct > 0 && codCity ? `Descuento real: ${productDiscountPct}% si paga antes por transferencia.` : "",
      codCity ? "Paga al recibir: ve el producto antes de pagar, sin riesgo." : "",
    ].filter(Boolean).join(" ");
    const objectionInstruction = priceObjection
      ? `\nEL CLIENTE DICE QUE ESTÁ CARO. No bajes el precio ni te disculpes. Validalo en una frase («Te entiendo») y mostrale el VALOR para SU situación: el resultado que va a tener y lo que le ahorra. ${valueFacts} Terminá con UNA pregunta que avance (ej.: «¿Te lo preparo para que lo pruebes?»). Breve, 2 a 4 líneas.`
      : thinkObjection
        ? `\nEL CLIENTE QUIERE PENSARLO O AVISA DESPUÉS. Respetalo, sin presionar. Preguntale con amabilidad qué le falta para decidir: «¿Te quedó alguna duda del producto, del precio o de la entrega?». Si ya dijo el motivo (plata, consultar con alguien, fecha), respondé ESE motivo. ${valueFacts} Ofrecé reservarlo sin compromiso. Breve.`
        : "";
    if (objectionInstruction) console.info("[BOT_SKY_OBJECTION]", JSON.stringify({conversationId:conversation.id, type: priceObjection ? "precio" : "pensarlo"}));
    const shippingFeeInstruction = cityShippingFee > 0
      ? `\nCOSTO DE ENVÍO a ${verifiedSaleState.city}: ${formatGs(cityShippingFee)} (${cycleCharges.cityFee > 0 ? "pestaña Zonas de cobertura" : "delivery de este producto"}). Cuando des precio o total, decí SIEMPRE el costo de envío y el TOTAL CON ENVÍO (precio del producto + ${formatGs(cityShippingFee)}). Formato: «[precio del catálogo] + delivery ${formatGs(cityShippingFee)} = total [suma exacta]», usando SOLO precios reales del catálogo.`
      : "";
    const officialPolicyInstruction = verifiedSaleState.coverageStatus === "none" ? "" : officialDelivery?.paymentMethod
      ? `\nCOBERTURA DEL VENDEDOR COMPROBADA: ciudad ${officialDelivery.city}, departamento ${officialDelivery.department}; modalidad EXACTA ${officialDelivery.method}; pago permitido ${officialDelivery.paymentMethod}. Esta información es obligatoria, no la reemplaces con pago anticipado ni preguntes cómo quiere pagar cuando el vendedor exige una modalidad. No confundas envío con modalidad de pago.`
      : `\n${sellerAllowsNationwideAdvance(ctx.training) ? "ENCOMIENDA NACIONAL AUTORIZADA: fuera de contraentrega se puede ofrecer pago anticipado sujeto a verificar logística; NO negar todo envío por ausencia en la lista. " : ""}COBERTURA PENDIENTE: la CIUDAD DE ENTREGA es el primer dato logístico obligatorio; NO solicites nombre, dirección, GPS, método de pago ni transferencia antes de verificarla. La ciudad debe estar en la cobertura activa de este vendedor o resolverse según su política de encomienda. No deduzcas municipio desde GPS ni barrio. Si el cliente hace otra consulta, respondela primero sin repetir automáticamente la pregunta de ciudad y conservá la venta.`;
    const aiAnswerContext = {
      ...answerContext,
      systemInstruction: answerContext.systemInstruction + officialPolicyInstruction + shippingFeeInstruction + discountInstruction + objectionInstruction + noShippingInstruction(verifiedSaleState) + codTransferInstruction +
        // Sin producto identificado (anuncio no vinculado y el cliente no lo nombró) la venta no se puede registrar.
        (!verifiedSaleState.productId && (verifiedSaleState.cityVerified || verifiedSaleState.customerName || verifiedSaleState.quantity)
          ? "\nPRODUCTO SIN IDENTIFICAR: todavía no sabemos QUÉ producto quiere el cliente (el anuncio no indica cuál). Antes de cualquier otro dato, preguntale con amabilidad qué producto le interesa (por su nombre o una foto del anuncio). Sin el producto el pedido no se registra." : "") +
        (customerMemory ? (await import("@/lib/customer-memory.server")).customerMemoryInstruction(customerMemory, verifiedSaleState) : "") + `\nMODO IA + ENTRENAMIENTO BOT SKY, PRIORIDAD ALTA: Las respuestas comerciales las generás vos usando únicamente catálogo y entrenamiento de esta tienda. CONVERSÁ VOS con el comprador de forma natural: resolvé una sola pregunta por vez y no repitas catálogo/precios completos ni datos ya recibidos. Cantidad y variante se capturan mediante código y deben respetarse. No confirmes pedidos sin número real generado por Supabase. El cliente puede comprar varias veces. DATOS VERIFICADOS DEL CICLO ACTUAL (no mezclar con pedidos previos): ${JSON.stringify({productId:verifiedSaleState.productId,optionId:verifiedSaleState.optionId,quantity:verifiedSaleState.quantity,city:verifiedSaleState.city,department:verifiedSaleState.department,cityVerified:verifiedSaleState.cityVerified===true,coverageStatus:verifiedSaleState.coverageStatus,customerName:verifiedSaleState.customerName,hasAddress:Boolean(verifiedSaleState.street),gpsReceived:Boolean(verifiedSaleState.locationUrl),paymentMethod:verifiedSaleState.paymentMethod,awaiting:verifiedSaleState.awaiting})}. COBERTURA: si cityVerified no es true, NUNCA digas que tenemos cobertura; cuando nombres la ciudad escribila SIEMPRE exactamente como figura en el campo city de los datos verificados (bien escrita, con tildes y ñ), nunca copies cómo la escribió el cliente; consultá la ciudad si falta. GPS no prueba por sí mismo ninguna ciudad. Si recibiste GPS no vuelvas a solicitarlo. El GPS es dirección suficiente si la configuración de la ciudad admite dirección por ubicación. Respetá el orden de preguntas definido en el entrenamiento del vendedor; nunca repitas hechos conocidos. Si no tenés precio/variante sin ambigüedad pedí aclaración. Si está completo, el código registrará el pedido; no inventes un número de orden ni digas que está confirmado.
AVANCE DEL CIERRE, OBLIGATORIO EN EL MISMO TURNO: si ya identificaste producto, variante, cantidad y ciudad, NO termines una respuesta mostrando solo el detalle o preguntando «¿seguimos?», «¿está bien?» o «¿confirmás?»; pedí inmediatamente el SIGUIENTE dato faltante del estado técnico. Si awaiting="name", solicitá nombre Y apellido en ese mismo mensaje, aun cuando acabes de explicar el pago al recibir y el total. Cuando te respondan el nombre, si awaiting="address", pedí dirección o ubicación. Si awaiting="receipt" para encomienda, explicá las instrucciones de pago SOLO desde los datos bancarios reales de este vendedor y decí que envíe el comprobante; no pidas dirección ni GPS. ORDEN DE CADA RESPUESTA: PRIMERO respondé lo que el cliente preguntó o comentó en su último mensaje (dudas del producto, precio, objeciones como «es caro», envío, garantía, uso) usando el catálogo y el entrenamiento; RECIÉN DESPUÉS, en el mismo mensaje, pedí el dato pendiente sin repetir lo ya dicho. Nunca ignores una consulta para pedir datos. Nunca digas «pedido confirmado» antes de que el servidor lo registre.
Respetá el estilo, productos y condiciones del entrenamiento particular del vendedor; el backend solamente asegura que la venta NO se estanque sin pedir el siguiente dato obligatorio.`
    };
    // Lugar que no es una ciudad conocida («Barrio Vista Alegre»): preguntar la ciudad.
    // Solo en el turno en que el cliente NOMBRÓ ese lugar: no repetir la pregunta
    // del barrio cuando después escribe «Igualmente», un color o una reacción.
    const pendingPlaceIsFresh = (() => {
      const words = normalizeIntentText(String(verifiedSaleState.pendingPlace ?? "")).split(" ").filter(w => w.length >= 3);
      const current = ` ${normalizeIntentText(body)} `;
      return words.length > 0 && words.every(w => current.includes(` ${w} `));
    })();
    if (verifiedSaleState.pendingPlace && !verifiedSaleState.cityVerified && pendingPlaceIsFresh) {
      aiAnswerContext.systemInstruction += `\nLUGAR SIN CIUDAD (dato del sistema): el cliente indicó «${verifiedSaleState.pendingPlace}», que no figura en la lista de ciudades del vendedor ni como ciudad conocida; puede ser un barrio, una compañía o una zona. NO digas todavía si es contraentrega o encomienda, NO envíes datos bancarios ni el detalle a transferir. Preguntale amablemente a qué ciudad corresponde ese lugar (por ejemplo: «📍 ¿Ese barrio en qué ciudad queda?»).`;
    }
    // Comprobante ya ACEPTADO: la IA no debe ver (y copiar) sus mensajes
    // anteriores que pedían otro comprobante o hablaban de un monto incorrecto.
    if (((verifiedSaleState.receiptDocuments ?? previousSale.receiptDocuments)?.length ?? 0) > 0 && !previousSale.receiptReview &&
        /anticip|transfer|deposit|giro/i.test(String(verifiedSaleState.paymentMethod ?? ""))) {
      aiAnswerContext.history = aiAnswerContext.history.filter(h => !(h.role === "assistant" && RECEIPT_RESEND_RE.test(h.content)));
    }
    // Consulta u objeción del cliente en medio de la compra: se responde PRIMERO.
    if (intent !== "checkout" && !isGpsMessage) {
      aiAnswerContext.systemInstruction += `\nEL ÚLTIMO MENSAJE DEL CLIENTE ES UNA CONSULTA U OBJECIÓN («${body.slice(0, 200)}»): respondela primero de forma concreta con el catálogo y el entrenamiento (si es sobre el precio, destacá el valor, la promo y las condiciones reales del vendedor, sin inventar descuentos). Después, en el mismo mensaje y brevemente, invitá a continuar pidiendo el dato pendiente.`;
    }
    // Pidió menos que el paquete mínimo: el sistema tomó la opción mínima.
    if (!bypassSale && verifiedSaleState.packAdjustedFrom && !previousSale.packAdjustedFrom && verifiedSaleState.optionId) {
      const packProduct = ctx.products.find(p => p.id === verifiedSaleState.productId);
      const packOption = packProduct?.product_prices?.find(o => o.id === verifiedSaleState.optionId);
      if (packOption) aiAnswerContext.systemInstruction += `\nAJUSTE DE CANTIDAD (dato del sistema): el cliente pidió ${verifiedSaleState.packAdjustedFrom}, pero la opción mínima disponible es «${packOption.label}» por ${formatGs(Number(packOption.price))}, y quedó seleccionada. Explicáselo amablemente en una frase (mencionando también las demás opciones si existen) y seguí con el siguiente dato del pedido.`;
    }
    // Cantidad/variante pendiente: dar a la IA las opciones REALES del catálogo
    // para que no invente precios ([PRECIO]) ni acepte cantidades inexistentes.
    if (!bypassSale && verifiedSaleState.awaiting === "variant" && verifiedSaleState.productId) {
      const variantProduct = ctx.products.find(p => p.id === verifiedSaleState.productId);
      const variantOptions = (variantProduct?.product_prices ?? []).filter(o => Number(o.price) > 0);
      if (variantOptions.length) {
        aiAnswerContext.systemInstruction += `\nVARIANTE PENDIENTE (dato del sistema): el cliente todavía no eligió una opción válida${verifiedSaleState.quantity ? ` (pidió ${verifiedSaleState.quantity}, que no coincide con ninguna opción)` : ""}. Opciones REALES: ${variantOptions.map(o => `${o.label} = ${formatGs(Number(o.price))}`).join("; ")}. Explicá las opciones con esos precios exactos y preguntá cuál prefiere. No armes el detalle del pedido, no pidas pago ni datos bancarios todavía.`;
      }
    }
    // Comprobantes: pasar a la IA el RESULTADO DOCUMENTAL del backend, no
    // solamente la transcripción visual. El backend valida, la IA conversa.
    // Este contexto nunca implica acreditación del dinero por el banco.
    const currentReceipt = mediaPath && media &&
      (media.type === "image" || media.type === "document")
      ? parseReceiptFields(transcript) : null;
    const receiptInCurrentOrder = Boolean(currentReceipt && mediaPath &&
      verifiedSaleState.receiptDocuments?.some(document => document.path === mediaPath) &&
      !verifiedSaleState.receiptReview);
    // Imagen/archivo durante un pago anticipado que NO se pudo leer como
    // comprobante: la IA recibe ese resultado en lugar de prometer «verificar».
    // Cualquier imagen/archivo en plena compra cuenta (aunque la modalidad aún
    // no esté verificada): nunca responder «voy a verificar, un momento».
    const advanceCheckoutMedia = Boolean(!conversation.sale_closed && mediaPath && media &&
      (media.type === "image" || media.type === "document") && verifiedSaleState.productId);
    if (advanceCheckoutMedia && !currentReceipt &&
        /anticip|transfer|deposit|giro/i.test(String(verifiedSaleState.paymentMethod ?? ""))) {
      if (transcript) await supabaseAdmin.from("notifications").insert({
        workspace_id: workspaceId, user_id: ownerId, type: "ia",
        title: `Imagen no reconocida como comprobante · ${phone}`,
        body: `La IA leyó: ${transcript.replace(/\s+/g, " ").slice(0, 200)}`,
        link: "/inbox", audience: "user",
      });
      aiAnswerContext.systemInstruction += `\nIMAGEN RECIBIDA DURANTE EL PAGO ANTICIPADO (resultado del sistema, YA revisada): no se pudo leer un comprobante de transferencia en ese archivo (ilegible, recortado o no es un comprobante). NO digas «voy a verificar» ni «un momento». Pedí amablemente una captura o foto completa y nítida del comprobante donde se vean el monto, la cuenta o alias de destino y el titular. Si el cliente pregunta otra cosa, respondela también.`;
    }
    if (currentReceipt && !conversation.sale_closed) {
      const productForReceipt = ctx.products.find(p => p.id === verifiedSaleState.productId);
      const chosenOption = productForReceipt?.product_prices?.find(
        o => o.id === verifiedSaleState.optionId);
      const expectedReceiptTotal = chosenOption
        ? Number(chosenOption.price) + cycleCharges.shippingFee - (codTransferActive ? Math.round(Number(chosenOption.price) * productDiscountPct / 100) : 0) : null;
      const documentedReceiptTotal = (verifiedSaleState.receiptDocuments ?? [])
        .reduce((sum, document) => sum + document.amountGs, 0);
      const isEncomiendaReceipt = isEncomiendaAdvanceOrder(ctx.training,
        verifiedSaleState.city, verifiedSaleState.department, verifiedSaleState.paymentMethod);
      const requiresCiAfterReceipt = isEncomiendaReceipt && sellerRequiresEncomiendaCi(ctx.training);
      aiAnswerContext.systemInstruction += `
RESULTADO TÉCNICO DE LA IMAGEN DE COMPROBANTE RECIBIDA AHORA (NO EQUIVALE A ACREDITACIÓN BANCARIA):
- Archivo almacenado: ${Boolean(mediaPath)}.
- Comprobante de ESTE turno compatible y guardado para este pedido: ${receiptInCurrentOrder}.
- Revisión documental: ${verifiedSaleState.receiptReview ?? (receiptInCurrentOrder ? "sin discrepancias detectadas" : "no validada")}.
- Cantidad de comprobantes de esta compra: ${verifiedSaleState.receiptDocuments?.length ?? 0}.
- Importe total documentado compatible: ${documentedReceiptTotal} Gs.
- Total de la variante seleccionada según catálogo: ${expectedReceiptTotal ?? "pendiente de identificación inequívoca"} Gs.
- Ciudad de destino conservada: ${verifiedSaleState.cityVerified ? verifiedSaleState.city : "aún no verificada"}.
- Nombre y apellido del destinatario: ${verifiedSaleState.customerName ? "recibidos" : "faltantes"}.
- Cédula de destinatario: ${requiresCiAfterReceipt ? (isValidRecipientCi(verifiedSaleState.recipientCi) ? "recibida" : "requisito pendiente del destinatario, antes de registrar la encomienda") : "no requerida"}.
${expectedReceiptTotal !== null && documentedReceiptTotal > expectedReceiptTotal ? `- PAGO MAYOR AL TOTAL: el cliente transfirió ${documentedReceiptTotal} Gs y el total es ${expectedReceiptTotal} Gs. El comprobante SE ACEPTA. NO pidas otro comprobante ni que lo reenvíe. Decí solamente que el comprobante quedó recibido, que tiene un SALDO A FAVOR de ${documentedReceiptTotal - expectedReceiptTotal} Gs, y pedí el siguiente dato faltante (nombre y apellido del destinatario).
` : ""}INSTRUCCIÓN PARA ESTA ÚNICA RESPUESTA: la verificación DOCUMENTAL que puede hacer el backend YA SE EJECUTÓ; NO digas 'ahora voy a verificar', 'un momento', 'te aviso después' ni prometas que se ejecutará otra tarea. Respondé ahora al cliente con la IA y el entrenamiento ACTIVO del vendedor, según los hechos anteriores. Si el comprobante quedó en revisión o es ilegible, explicá que requiere revisión y NO pidas otra transferencia. Si quedó documentado como compatible y el monto es insuficiente frente al total OFICIAL, informá la diferencia exacta; si el total oficial aún no es comprobable, pedí únicamente el dato de producto/variante que falta. Si es suficiente y es encomienda, pedí solo el dato realmente pendiente: nombre y apellido, o cédula si el vendedor la exige y aún no está registrada. No pidas nombre, cédula, comprobante ni dirección otra vez si ya los tenemos. Si ya está todo, no inventes número de pedido: el backend hace el INSERT y envía la confirmación. No confundas la cédula del beneficiario bancario con la del destinatario ni creas que una imagen acredita el dinero.`;
      console.info("[BOT_SKY_RECEIPT_TURN_STATUS]", JSON.stringify({
        conversationId: conversation.id, receiptInCurrentOrder,
        receiptReview: verifiedSaleState.receiptReview ?? null,
        documentedReceiptTotal, expectedReceiptTotal,
        hasRecipientName: Boolean(verifiedSaleState.customerName),
        hasRecipientCi: isValidRecipientCi(verifiedSaleState.recipientCi),
      }));
    }
    // Comprobante anterior con monto INSUFICIENTE: el extractor sigue esperando
    // el pago; la IA debe informar la diferencia exacta, no pedir nombre ni cerrar.
    if (!currentReceipt && !conversation.sale_closed && verifiedSaleState.awaiting === "receipt" &&
        verifiedSaleState.receiptDocuments?.length && !verifiedSaleState.receiptReview) {
      const shortfallProduct = ctx.products.find(p => p.id === verifiedSaleState.productId);
      const shortfallOptions = shortfallProduct?.product_prices ?? [];
      const officialTotal = verifiedSaleState.cartLines?.length
        ? verifiedSaleState.cartLines.reduce((sum, line) =>
            sum + Number(shortfallOptions.find(o => o.id === line.optionId)?.price ?? 0) * line.quantity, 0)
        : Number(shortfallOptions.find(o => o.id === verifiedSaleState.optionId)?.price ?? 0);
      const documented = verifiedSaleState.receiptDocuments.reduce((sum, r) => sum + r.amountGs, 0);
      if (officialTotal > 0 && documented < officialTotal) {
        aiAnswerContext.systemInstruction += `\nPAGO ANTICIPADO INCOMPLETO (dato del backend): comprobantes documentados ${formatGs(documented)}; total oficial ${formatGs(officialTotal)}; falta ${formatGs(officialTotal - documented)}. Informá amablemente la diferencia exacta y pedí el comprobante del complemento. No confirmes el pedido ni pidas otros datos todavía.`;
      }
    }
    // El motor nunca puede borrar hechos ya verificados al procesar una dirección.
    if (ruleStep && previousSale.cityVerified && previousSale.city && previousSale.department &&
        !ruleStep.state.cityVerified && !/\b(?:soy de|vivo en|para)\b/i.test(body)) {
      ruleStep.state.city = previousSale.city;
      ruleStep.state.department = previousSale.department;
      ruleStep.state.cityVerified = true;
      ruleStep.state.coverageStatus = previousSale.coverageStatus;
    }
    if (ruleStep) {
      ruleStep.state.receiptDocuments = previousSale.receiptDocuments;
      ruleStep.state.receiptReview = previousSale.receiptReview;
      if (previousSale.receiptPath && !ruleStep.state.receiptPath) ruleStep.state.receiptPath = previousSale.receiptPath;
    }
    const saveStep=ruleStep;
    // Persistir ANTES de pedir una respuesta al proveedor. Si Gemini/OpenAI
    // falla, no perdemos ciudad ni presentación («2 para Capiatá»).
    if (saveStep && !conversation.sale_closed && !bypassSale) {
      const {error: pendingStateError}=await supabaseAdmin.from("bot_sale_states")
        .upsert({workspace_id:workspaceId,conversation_id:conversation.id,
          state:saveStep.state,updated_at:new Date().toISOString()},
          {onConflict:"workspace_id,conversation_id"});
      if (pendingStateError) throw pendingStateError;
    }
    let result: Awaited<ReturnType<typeof generateAiReply>>;
    // Si el motor ya verificó que el checkout está COMPLETO, no depender de
    // una nueva respuesta de Gemini para ejecutar el INSERT. El mensaje de
    // confirmación se construye únicamente tras registrar la orden real.
    const checkoutCompleteByRules = Boolean(saveStep?.complete && !bypassSale && !conversation.sale_closed &&
      !/anticip|transfer|deposit|giro/i.test(String(saveStep?.state.paymentMethod??"")));
    const responseOrigin = checkoutCompleteByRules ? "code" : "ai";
    // TURNO DEL COMPROBANTE: el sistema ya revisó el archivo. La IA redacta, pero
    // con el RESULTADO decidido como objetivo (nunca «voy a verificar»).
    const receiptTurnGoal = (() => {
      if (checkoutCompleteByRules || conversation.sale_closed || !mediaPath || !media ||
          (media.type !== "image" && media.type !== "document")) return null;
      const st = saveStep?.state ?? previousSale;
      if (!st.productId || !/anticip|transfer|deposit|giro/i.test(String(st.paymentMethod ?? ""))) return null;
      const docs = st.receiptDocuments ?? [];
      const accepted = docs.some(d => d.path === mediaPath) && !st.receiptReview;
      if (!accepted && !st.receiptReview && !currentReceipt) return null; // lo cubre la instrucción de imagen ilegible
      const product = ctx.products.find(p => p.id === st.productId);
      const opt = product?.product_prices?.find(o => o.id === st.optionId);
      const qty = Number(st.quantity ?? opt?.quantity ?? 1);
      const optQty = Number(opt?.quantity ?? 1);
      const expected = st.cartLines?.length
        ? st.cartLines.reduce((sum, l) => sum + Number(product?.product_prices?.find(o => o.id === l.optionId)?.price ?? 0) * l.quantity, 0)
        : opt ? (qty === optQty ? Number(opt.price) : optQty === 1 ? Number(opt.price) * qty : Number(opt.price) * Math.max(1, Math.round(qty / optQty))) : 0;
      const documented = docs.reduce((sum, d) => sum + d.amountGs, 0);
      if (st.receiptReview) return st.receiptReview === "cuenta_destino_distinta"
        ? "El comprobante recibido NO coincide con la cuenta o titular autorizados del vendedor. No pidas otra transferencia todavía: indicá amablemente que un asesor lo revisa, y pedile que confirme a qué cuenta transfirió."
        : "No se pudieron leer bien los datos del comprobante (monto, cuenta o titular). Pedí una captura completa y nítida del comprobante; no digas que vas a verificar después.";
      if (!accepted) return "No se pudo leer un comprobante válido en la imagen. Pedí una captura completa y nítida del comprobante (monto, cuenta o alias de destino y titular).";
      if (expected > 0 && documented < expected)
        return `Comprobante RECIBIDO y compatible por ${formatGs(documented)}, pero el total del pedido es ${formatGs(expected)}: falta ${formatGs(expected - documented)}. Pedí el comprobante de esa diferencia.`;
      const extra = expected > 0 && documented > expected ? ` Tiene un saldo a favor de ${formatGs(documented - expected)} (pendiente de acreditación bancaria).` : "";
      return `Comprobante RECIBIDO y compatible con la cuenta del vendedor (monto ${formatGs(documented)}${expected > 0 ? `, total ${formatGs(expected)}` : ""}).${extra} Agradecé sin decir que el pago está acreditado.` +
        (!isValidCustomerName(st.customerName) ? " Pedí ahora el nombre y apellido de quien va a recibir el pedido."
          : sellerRequiresEncomiendaCi(ctx.training) && !isValidRecipientCi(st.recipientCi)
            ? " Pedí la cédula del destinatario; NO confirmes el pedido todavía."
            : " Indicá que estamos registrando el pedido.");
    })();
    try {
      result = checkoutCompleteByRules
        ? { reply:"", sale_closed:false, order:null, product_id:saveStep?.productId ?? null } as Awaited<ReturnType<typeof generateAiReply>>
        : receiptTurnGoal
          ? { reply: await composeWithoutWaiting(aiAnswerContext, receiptTurnGoal), sale_closed:false, order:null,
              product_id: saveStep?.productId ?? previousSale.productId ?? null } as Awaited<ReturnType<typeof generateAiReply>>
          : await generateAiReplyWithRetry(aiAnswerContext);
      if (receiptTurnGoal) console.info("[BOT_SKY_RECEIPT_TURN_GOAL]", JSON.stringify({conversationId:conversation.id, goal:receiptTurnGoal.slice(0,120)}));
      // Comprobante aceptado y falta el nombre: la respuesta SIEMPRE debe pedirlo,
      // porque es el dato que destraba la confirmación del pedido.
      if (receiptTurnGoal && /Pedí ahora el nombre y apellido/.test(receiptTurnGoal) &&
          !/\b(?:nombre|apellido)\b/i.test(result.reply)) {
        const withName = await aiCompose(aiAnswerContext, `${receiptTurnGoal} Tu respuesta DEBE terminar preguntando el nombre y apellido de quien va a recibir el pedido.`);
        const retry = withName && /\b(?:nombre|apellido)\b/i.test(withName) ? withName
          : await aiCompose(aiAnswerContext, `${receiptTurnGoal} OBLIGATORIO: la última frase de tu mensaje es la pregunta por el nombre y apellido de quien va a recibir el pedido.`);
        result = {...result, reply: retry ?? withName ?? result.reply};
      }
      if (checkoutCompleteByRules) console.info("[BOT_SKY_CHECKOUT_READY_WITHOUT_AI]", JSON.stringify({
        conversationId:conversation.id,hasName:isValidCustomerName(saveStep?.state.customerName),
        hasDocument:Boolean(saveStep?.state.receiptDocuments?.length),paymentMethod:saveStep?.state.paymentMethod,
      }));
    } catch (aiError) {
      console.error("[BOT SKY IA] Mensaje pendiente, proveedor sin respuesta",{
        workspaceId,conversationId:conversation.id,error:aiError instanceof Error?aiError.message:String(aiError)});
      await supabaseAdmin.from("integration_logs").insert({workspace_id:workspaceId,user_id:ownerId,
        integration:"ai",level:"error",message:`IA sin respuesta en conversación ${conversation.id}; mensaje ${message.id}`});
      await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,
        phone,wamid:message.id,reason:`IA sin respuesta: ${aiError instanceof Error?aiError.message:String(aiError)}`});
      return;
    }
    // Una respuesta de espera no realiza trabajo futuro en Vercel. Si llegó un
    // comprobante legible, pedir a la IA una respuesta de acción en ESTE turno.
    // NO se construyen preguntas comerciales desde el código.
    if ((currentReceipt || advanceCheckoutMedia) && !conversation.sale_closed &&
        /\b(?:un momento|aguard[aá]|esper[aá] (?:un|unos)|proceder[eé]? a verificar|voy a verificar|verificaremos (?:los|tus|el)|te aviso|le avisaremos|cuando termine de revisar|ahora (?:revisar[eé]|revisaremos))\b/i.test(result.reply) &&
        !/[?¿]/.test(result.reply)) {
      const revised = await generateAiReplyWithRetry({
        ...aiAnswerContext,
        systemInstruction: aiAnswerContext.systemInstruction +
          "\nTU BORRADOR ES INCORRECTO: promete verificar después y deja al cliente esperando. " +
          "En esta solicitud YA tenés el estado documental arriba. Contestá en presente, " +
          "con la acción o el siguiente dato permitido por el entrenamiento. " +
          "No afirmes acreditación bancaria ni pedido confirmado sin registro real."
      });
      if (/\b(?:un momento|aguard[aá]|proceder[eé]? a verificar|voy a verificar|te aviso|le avisaremos)\b/i.test(revised.reply) &&
          !/[?¿]/.test(revised.reply)) {
        console.error("[BOT_SKY_RECEIPT_NO_PROGRESS] La IA insistió en una respuesta de espera", conversation.id);
        await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,
          adId:attributedAdId,phone,wamid:message.id,
          reason:"La IA reiteró una espera sin avanzar el comprobante", reply: currentReceipt
            ? "El comprobante ya fue recibido y revisado por el sistema. Agradecé y pedí el siguiente dato faltante del pedido (nombre y apellido de quien recibe, si falta)."
            : "No se pudo leer un comprobante en la imagen enviada. Pedí una captura completa y nítida del comprobante (monto, cuenta o alias de destino y titular)."});
        return;
      }
      result = {...result, reply: revised.reply};
    }
    // Paquete mínimo ya elegido por el sistema: la IA no debe volver a preguntar la opción.
    if (!bypassSale && saveStep?.state.packAdjustedFrom && !previousSale.packAdjustedFrom && saveStep.state.optionId &&
        /(?:cu[aá]l|qu[eé])[^?]{0,120}(?:prefer|opci[oó]n|promo|eleg|te interesa)[^?]*\?/i.test(result.reply)) {
      const packOpt = ctx.products.find(p => p.id === saveStep.state.productId)?.product_prices?.find(o => o.id === saveStep.state.optionId);
      if (packOpt) {
        const nextStep = saveStep.state.awaiting === "receipt"
          ? "Mostrá el total y los datos bancarios del entrenamiento y pedí el comprobante."
          : `Pedí el siguiente dato pendiente (${saveStep.state.awaiting ?? "ninguno"}).`;
        const adjusted = await aiCompose(aiAnswerContext, `El cliente pidió ${saveStep.state.packAdjustedFrom}, pero la opción mínima es «${packOpt.label}» por ${formatGs(Number(packOpt.price))} y YA quedó seleccionada. NO preguntes qué opción prefiere: explicalo en una frase y continuá. ${nextStep}`);
        if (adjusted) result = {...result, reply: adjusted};
      }
    }
    // DATOS QUE LA IA ENTENDIÓ DEL CLIENTE: el cliente puede escribir su nombre o
    // dirección de cualquier forma («david alcaraz me llamo», «a nombre de…»).
    // La IA los interpreta; el backend solo los acepta si CADA palabra aparece en
    // los mensajes del propio cliente (nunca inventados) y pasan la validación.
    if (saveStep && !bypassSale && !conversation.sale_closed && result.detected) {
      const customerText = normalizeIntentText([...chatHistory.filter(h => h.role === "user").slice(-12).map(h => h.content), body].join(" \n "));
      const customerTokens = new Set(customerText.split(/[^a-z0-9ñ]+/).filter(Boolean));
      const writtenByCustomer = (value: string) => {
        const words = normalizeIntentText(value).split(/[^a-z0-9ñ]+/).filter(w => w.length >= 2);
        return words.length > 0 && words.every(w => customerTokens.has(w));
      };
      // El dato debe venir de un mensaje del cliente que responde a esa pregunta
      // o que lo declara explícitamente; nunca de opiniones o consultas sueltas.
      const turns = chatHistory.slice(-14);
      const messageFor = (value: string) => {
        const target = normalizeIntentText(value);
        for (let i = turns.length - 1; i >= 0; i--) {
          if (turns[i].role !== "user") continue;
          const msg = normalizeIntentText(turns[i].content);
          if (!target || !msg.includes(target)) continue;
          const prevAsk = [...turns.slice(0, i)].reverse().find(t => t.role === "assistant")?.content ?? "";
          return { msg, prevAsk: normalizeIntentText(prevAsk) };
        }
        const current = normalizeIntentText(body);
        return target && current.includes(target) ? { msg: current, prevAsk: normalizeIntentText([...turns].reverse().find(t => t.role === "assistant")?.content ?? "") } : null;
      };
      const nameContextOk = (value: string) => {
        const found = messageFor(value); if (!found) return false;
        const target = normalizeIntentText(value);
        // «Cesar Samaniego 1351 c/ Presbítero León»: si al «nombre» le sigue el número de casa o un
        // cruce (c/, casi, esq.), es una CALLE con nombre de persona, no el nombre del cliente.
        const escapedTarget = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`${escapedTarget}\\s*(?:n[o°º.]*\\s*)?\\d|${escapedTarget}\\s+(?:c\\s*/|c\\s|casi\\b|esq|entre\\b)`).test(found.msg)) return false;
        const explicit = /\b(?:me llamo|mi nombre es|mi nombre|soy|a nombre de|nombre y apellido|nombre)\b/.test(found.msg) ||
          new RegExp(`${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+(?:me llamo|es mi nombre)`).test(found.msg);
        const answersAsk = /\b(?:nombre|apellido|como te llamas|quien (?:lo )?recibe)\b/.test(found.prevAsk) &&
          found.msg.replace(/[^a-z0-9ñ ]/g, "").trim().split(/\s+/).length <= target.split(/\s+/).length + 2;
        return explicit || answersAsk;
      };
      const streetContextOk = (value: string) => {
        const found = messageFor(value); if (!found) return false;
        return /\b(?:direccion|domicilio|ubicacion|calle|referencia|google maps|donde (?:te )?(?:lo )?entregamos)\b/.test(found.prevAsk) ||
          /\b(?:calle|avenida|avda|ruta|esquina|casi|barrio|frente|entre|km|nro|numero|casa|mi direccion|vivo en)\b/.test(found.msg);
      };
      const detectedName = result.detected.customer_name?.trim();
      const detectedStreet = result.detected.street?.trim();
      const filled: string[] = [];
      const prefilled: SaleState = { ...previousSale };
      if (!isValidCustomerName(saveStep.state.customerName) && detectedName &&
          isValidCustomerName(detectedName) && writtenByCustomer(detectedName) && nameContextOk(detectedName)) {
        prefilled.customerName = detectedName; filled.push(`nombre y apellido: ${detectedName}`);
      }
      if (!isValidDeliveryAddress(saveStep.state.street) && !saveStep.state.locationUrl && detectedStreet &&
          saveStep.state.paymentMethod !== "anticipado" && saveStep.state.cityVerified &&
          isValidDeliveryAddress(detectedStreet) && writtenByCustomer(detectedStreet) && !isValidCustomerName(detectedStreet) &&
          streetContextOk(detectedStreet)) {
        prefilled.street = detectedStreet; filled.push(`dirección: ${detectedStreet}`);
      }
      // Opción elegida en cualquier redacción («el de 2», «la promo de 99 mil»):
      // debe ser una opción REAL del producto y el cliente tiene que haber
      // mencionado en sus últimos mensajes su cantidad, su precio o su etiqueta.
      const detectedOptionId = result.detected.option_id?.trim();
      const optionProduct = ctx.products.find(p => p.id === saveStep.state.productId);
      const detectedOption = detectedOptionId ? optionProduct?.product_prices?.find(o => o.id === detectedOptionId) : undefined;
      if (detectedOption && !saveStep.state.optionId && !saveStep.state.cartLines?.length) {
        const recent = normalizeIntentText([...chatHistory.filter(h => h.role === "user").slice(-3).map(h => h.content), body].join(" "));
        const numberWords: Record<number, string> = {1:"un|uno|una",2:"dos",3:"tres",4:"cuatro",5:"cinco",6:"seis"};
        const qty = Number(detectedOption.quantity);
        const priceThousands = Math.round(Number(detectedOption.price) / 1000);
        const labelWords = normalizeIntentText(detectedOption.label).split(/[^a-z0-9ñ]+/).filter(w => w.length >= 4 && !/^(?:unidad|unidades|piezas?)$/.test(w));
        const evidence = new RegExp(`\\b(?:${qty}${numberWords[qty] ? `|${numberWords[qty]}` : ""})\\b`).test(recent) ||
          new RegExp(`\\b${priceThousands}(?:[.,]?\\d{3})?\\b`).test(recent) ||
          (labelWords.length > 0 && labelWords.every(w => recent.includes(w)));
        if (evidence) {
          prefilled.optionId = detectedOption.id;
          if (/\b(?:unidad(?:es)?|piezas?|caja(?:s)?|pack(?:s)?|combo(?:s)?)\b/.test(normalizeIntentText(detectedOption.label)))
            prefilled.quantity = qty;
          filled.push(`opción elegida: ${detectedOption.label} (${formatGs(Number(detectedOption.price))})`);
        }
      }
      if (filled.length) {
        // Recalcular el estado con el MISMO mensaje y los datos ya reconocidos.
        const rerun = advanceRuleSale(ctx, saleInput, prefilled,
          media && (media.type === "image" || media.type === "document") ? mediaPath : null, gpsUrl);
        if (rerun) {
          if (prefilled.customerName && !rerun.state.customerName) rerun.state.customerName = prefilled.customerName;
          if (prefilled.street && !rerun.state.street) rerun.state.street = prefilled.street;
          if (prefilled.optionId && !rerun.state.optionId) { rerun.state.optionId = prefilled.optionId; rerun.state.quantity = prefilled.quantity; }
          if (saveStep.state.cityVerified && !rerun.state.cityVerified) {
            rerun.state.city = saveStep.state.city; rerun.state.department = saveStep.state.department;
            rerun.state.cityVerified = true; rerun.state.coverageStatus = saveStep.state.coverageStatus;
          }
          rerun.state.receiptDocuments = saveStep.state.receiptDocuments;
          rerun.state.receiptReview = saveStep.state.receiptReview;
          if (saveStep.state.receiptPath && !rerun.state.receiptPath) rerun.state.receiptPath = saveStep.state.receiptPath;
          Object.assign(saveStep.state, rerun.state);
          saveStep.complete = rerun.complete;
        }
        console.info("[BOT_SKY_AI_DETECTED_FIELDS]", JSON.stringify({conversationId:conversation.id,
          fields:filled.map(f=>f.split(":")[0]), awaiting:saveStep.state.awaiting, complete:saveStep.complete}));
        // Si la respuesta todavía pide un dato que ya dio, la IA la rehace con los datos actualizados.
        if (!saveStep.complete && (prefilled.optionId || /\b(?:nombre|apellido|direcci[oó]n|domicilio|calle|referencia)\b/i.test(result.reply))) {
          const updated = await aiCompose({...aiAnswerContext, promptMode: "revision"}, `El cliente YA dio estos datos y quedaron guardados: ${filled.join("; ")}. NO los pidas de nuevo. Respondé su último mensaje y pedí solo el siguiente dato pendiente (${saveStep.state.awaiting ?? "ninguno"}).`);
          if (updated) result = {...result, reply: updated};
        }
      }
    }
    // GARANTÍA DE ORDEN COMERCIAL: la IA redacta, pero no puede saltarse ciudad.
    // Si propone pedir datos personales o una dirección sin ciudad verificada,
    // volver a consultar a LA MISMA IA con el entrenamiento del workspace.
    const cityMissingForCheckout = Boolean(
      !bypassSale && verifiedSaleState.productId && !verifiedSaleState.cityVerified
    );
    if (cityMissingForCheckout && /(?:\b(?:nombre|apellido|direcci[oó]n|domicilio|ubicaci[oó]n|google maps|transferencia|pago anticipado|m[eé]todo de pago)\b)/i.test(result.reply) &&
        /[¿?]|(?:pas[aá]me|indic[aá]me|confirm[aá]me|envi[aá]me|compart[ií]me|necesito|falta)/i.test(result.reply)) {
      try {
        const retried = await generateAiReply({
          ...aiAnswerContext,
          systemInstruction: aiAnswerContext.systemInstruction +
            "\nCONTROL DE SECUENCIA OBLIGATORIO: La ciudad de entrega NO está verificada. " +
            "Tu respuesta anterior intentó pedir nombre, apellido, dirección, GPS o método de pago antes de conocer la ciudad. " +
            "Eso contradice el entrenamiento del vendedor. Redactá de nuevo una respuesta natural, " +
            "sobre lo que acaba de decir el comprador y, cuando corresponda continuar el pedido, solicitá ÚNICAMENTE " +
            "la ciudad de entrega; no solicites datos posteriores. Nunca inventes cobertura ni modalidad."
        });
        if (/(?:\b(?:nombre|apellido|direcci[oó]n|domicilio|ubicaci[oó]n|google maps|transferencia|pago anticipado|m[eé]todo de pago)\b)/i.test(retried.reply) &&
            /[¿?]|(?:pas[aá]me|indic[aá]me|confirm[aá]me|envi[aá]me|compart[ií]me|necesito|falta)/i.test(retried.reply)) {
          console.error("[BOT SKY CITY GUARD] IA reiteró datos posteriores sin ciudad", conversation.id);
          // Nunca dejar al cliente sin respuesta: pedir solo la ciudad.
          result = {...result, reply:(await aiCompose(aiAnswerContext, "La ciudad de entrega todavía no está verificada: de los datos del pedido, pedí SOLO la ciudad donde quiere recibirlo (no nombre, dirección ni pago).")) ?? ""};
        } else {
          result = {...result, reply: retried.reply};
        }
      } catch (error) {
        console.error("[BOT SKY CITY GUARD] No se pudo revalidar respuesta", error);
        result = {...result, reply:(await aiCompose(aiAnswerContext, "La ciudad de entrega todavía no está verificada: de los datos del pedido, pedí SOLO la ciudad donde quiere recibirlo.")) ?? ""};
      }
    }
    // El cliente todavía NO indicó nombre completo: nunca saltar directo a GPS/dirección.
    // La IA redacta normalmente; esta barrera evita confirmar sin identidad verificable.
    if (!bypassSale && verifiedSaleState.productId && verifiedSaleState.cityVerified &&
        verifiedSaleState.quantity && !isValidCustomerName(verifiedSaleState.customerName) &&
        /(?:\b(?:direcci[oó]n|domicilio|ubicaci[oó]n|google maps|calle|referencia)\b)/i.test(result.reply) &&
        /[¿?]|(?:pas[aá]me|indic[aá]me|envi[aá]me|compart[ií]me)/i.test(result.reply)) {
      result = {...result, sale_closed:false, order:null,
        reply:(await aiCompose(aiAnswerContext, "Todavía falta el nombre y apellido de quien recibe: pedilo ahora, antes de pedir dirección o ubicación.")) ?? ""};
    }
    if (bypassSale && !result.order) result = {...result, sale_closed:false, order:null};
    // Respaldo de intención: el cliente eligió con palabras que el código no
    // reconoce («3 seria», «me quedo con la grande») y la IA lo entendió y lo
    // AFIRMÓ («llevás 3 unidades por Gs. 129.900»). Se guarda esa opción para
    // no perder la venta. Solo si la IA nombra UNA opción en una frase afirmativa.
    const intentState = saveStep?.state ?? (!bypassSale || conversation.sale_closed ? null : previousSale);
    if (intentState?.productId && !intentState.optionId && !intentState.cartLines?.length && !conversation.sale_closed &&
        /\d|\b(?:una?|uno|dos|tres|cuatro|cinco|quiero|llevo|dame|esa|ese|grande|chic[oa]|mediano|promo|oferta)\b/i.test(normalizeIntentText(body))) {
      const intentOptions = (ctx.products.find(p => p.id === intentState.productId)?.product_prices ?? []).filter(o => Number(o.price) > 0);
      const affirmed = String(result.reply ?? "").split(/(?<=[.!?\n])/).filter(part => !/[¿?]/.test(part));
      const named = intentOptions.filter(o => {
        const label = normalizeIntentText(o.label);
        return label.length >= 3 && affirmed.some(part => normalizeIntentText(part).includes(label));
      });
      if (intentOptions.length > 1 && named.length === 1) {
        intentState.optionId = named[0].id;
        if (/\b(?:unidad(?:es)?|piezas?|caja(?:s)?|pack(?:s)?)\b/.test(normalizeIntentText(named[0].label))) intentState.quantity = named[0].quantity;
        console.info("[BOT_SKY_AI_OPTION_INTENT]", JSON.stringify({conversationId:conversation.id,optionId:named[0].id,label:named[0].label}));
        if (!saveStep) {
          const { error: intentSaveError } = await supabaseAdmin.from("bot_sale_states").upsert({
            workspace_id:workspaceId,conversation_id:conversation.id,state:intentState,
            updated_at:new Date().toISOString()
          },{onConflict:"workspace_id,conversation_id"});
          if (intentSaveError) throw intentSaveError;
        }
      }
    }
    if (saveStep) {
      const {error: saveStateError} = await supabaseAdmin.from("bot_sale_states")
        .upsert({workspace_id:workspaceId,conversation_id:conversation.id,
          state:saveStep.state,updated_at:new Date().toISOString()},
          {onConflict:"workspace_id,conversation_id"});
      if(saveStateError) throw saveStateError;
      // Complete a documented advance checkout with verified technical state,
      // even when Gemini omits the order JSON. The receipt is documentary only:
      // the saved order's payment status remains pending bank accreditation.
      const documentedAdvance= /anticip|transfer|deposit|giro/i.test(String(saveStep.state.paymentMethod??"")) &&
        Boolean(saveStep.state.receiptPath && !saveStep.state.receiptReview &&
          saveStep.state.receiptDocuments?.some(doc=>doc.path===saveStep.state.receiptPath)) &&
        (!sellerRequiresEncomiendaCi(ctx.training) || isValidRecipientCi(saveStep.state.recipientCi));
      if(saveStep.complete && !conversation.sale_closed && !bypassSale && !result.order &&
        (!/anticip|transfer|deposit|giro/i.test(String(saveStep.state.paymentMethod??"")) || documentedAdvance)) {
        const st=saveStep.state;
        result = {reply:result.reply,product_id:saveStep.productId,sale_closed:true,
          order:{customer_name:st.customerName!,city:st.city!,departamento:st.department!,
            street:isValidDeliveryAddress(st.street) ? st.street : (isValidDeliveryAddress(result.order?.street) ? result.order?.street : undefined),quantity:(result.order?.promo_quantity ?? 1) > 1 ? result.order?.quantity : st.quantity!,
            promo_quantity:result.order?.promo_quantity,
            product_price_id:(result.order?.promo_quantity ?? 1) > 1 ? result.order?.product_price_id : st.optionId??undefined,
            recipient_ci:isValidRecipientCi(st.recipientCi) ? st.recipientCi!.replace(/\D/g,"") : undefined,
            payment_method:st.paymentMethod!,phone}};
      }
    }
    console.info("[BOT SKY híbrido] respuesta", {workspaceId, conversationId:conversation.id, origin:responseOrigin});

    // En el turno de un comprobante la IA no puede cambiar el producto de la venta.
    const keepSaleProduct = Boolean(mediaPath && currentReceipt && (saveStep?.state.productId ?? previousSale.productId));
    const currentSaleProduct = saveStep?.state.productId ?? previousSale.productId ?? conversation.product_id;
    // Product explicitly saved by the current checkout wins over a model guess
    // that may refer to an older product still present in chat history.
    const detectedProduct = currentSaleProduct && ctx.products.some(p => p.id === currentSaleProduct)
      ? currentSaleProduct
      : (!keepSaleProduct && result.product_id && ctx.products.some(p => p.id === result.product_id)
        ? result.product_id : null);

    // Segunda barrera anti-repetición:
    // si la IA intenta volver a mandar prácticamente el mismo copy largo del
    // catálogo, lo reemplazamos por una oferta breve con los precios reales.
    // Corregir una afirmación logística errónea con IA, no con un guion fijo.
    if (officialDelivery?.paymentMethod === "contraentrega" &&
        /(?:pago\s+anticipado|pag[oa]r?\s+por\s+transferencia|transferencia\s+obligatoria|solo\s+transferencia)/i.test(result.reply)) {
      try {
        const correction = await generateAiReply({...aiAnswerContext,
          systemInstruction:aiAnswerContext.systemInstruction +
            `\nCORRECCIÓN PRIORITARIA: la respuesta anterior contradecía el entrenamiento. El destino ${officialDelivery.city} admite ${officialDelivery.method} y método ${officialDelivery.paymentMethod}. Reformulá la respuesta al cliente respetando esa modalidad. No preguntes pago anticipado ni inventes condiciones.`});
        result = {...result, reply:correction.reply};
      } catch (error) {
        console.error("[BOT SKY cobertura] IA no pudo corregir respuesta",error);
        await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,phone,wamid:message.id,
          reason:"La IA no pudo corregir una respuesta de cobertura"});
        return;
      }
    }
    // Si el vendedor habilitó encomienda nacional, una ciudad fuera de
    // contraentrega NO justifica negar también la modalidad anticipada.
    // La IA redacta la corrección; jamás prometemos transportista ni tarifa.
    const nationalSellerPolicy = sellerAllowsNationwideAdvance(ctx.training);
    const explicitlyOffersAdvance = /(?:s[ií] (?:hacemos|enviamos|trabajamos|podemos|ofrecemos)|(?:trabajamos|ofrecemos|enviamos|podemos (?:enviar|gestionar))[^.!?]*encomienda|encomienda[^.!?]*pago anticipado)/i.test(result.reply);
    const falseNationalDenial = !explicitlyOffersAdvance &&
      /(?:no (?:hacemos|realizamos|podemos|tenemos|ofrecemos|enviamos|llegamos)|tampoco (?:hacemos|enviamos|tenemos|llegamos)|no es posible|no se puede|lamentablemente)/i.test(result.reply) &&
      /(?:env[ií]os?|entregas?|cobertura|encomienda|interior|anticipad[oa])/i.test(result.reply);
    const askingAboutNationalShipping = /(?:encomienda|env[ií]o|entrega|interior|capit[aá]n bado|pedro juan|pago|transferencia|cobertura)/i.test(body) ||
      verifiedSaleState.coverageStatus === "uncovered";
    if (nationalSellerPolicy && falseNationalDenial && askingAboutNationalShipping && !officialDelivery?.active) {
      try {
        const revised = await generateAiReply({...aiAnswerContext,
          systemInstruction:aiAnswerContext.systemInstruction +
            "\nCORRECCIÓN DE ENCOMIENDA AUTORIZADA: el vendedor ofrece encomienda nacional anticipada para ciudades sin CONTRAENTREGA. Tu respuesta anterior negó erróneamente TODO envío. Reformulá en español paraguayo la respuesta al último mensaje del cliente: sí se puede gestionar encomienda con pago anticipado, siempre sujeta a disponibilidad real de transporte y costo verificable. No afirmes fecha ni tarifa; si falta ciudad/departamento, pedí solamente ese dato. No prometas entrega asegurada, no inventes logística."});
        if (!/(?:no (?:hacemos|realizamos|podemos|tenemos|ofrecemos|enviamos|llegamos)|tampoco (?:hacemos|enviamos|llegamos))/i.test(revised.reply)) result={...result,reply:revised.reply};
        else {
          console.error("[BOT SKY encomienda] La IA reiteró rechazo contrario al entrenamiento");
          await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,phone,wamid:message.id,
            reason:"La IA negó la encomienda contra el entrenamiento", reply:"El vendedor SÍ hace envíos por encomienda a todo el país con pago anticipado. Confirmalo y pedí la ciudad donde quiere recibirlo."});
          return;
        }
      } catch(error) {
        console.error("[BOT SKY encomienda] No se pudo corregir rechazo",error);
        await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,phone,wamid:message.id,
          reason:"La IA no pudo corregir una respuesta de encomienda", reply:"El vendedor SÍ hace envíos por encomienda a todo el país con pago anticipado. Confirmalo y pedí la ciudad donde quiere recibirlo."});
        return;
      }
    }
    // Cierre completo por reglas: la respuesta queda vacía A PROPÓSITO porque el
    // mensaje al cliente se genera recién tras el INSERT. No tratarlo como fallo
    // de la IA (antes lanzaba error y el pedido nunca se registraba).
    const safeReply = bypassSale || (checkoutCompleteByRules && !result.reply.trim()) ? result.reply : buildSafeAiReply({
      reply: result.reply,
      history: chatHistory,
      products: ctx.products,
      productId: detectedProduct,
      lastCustomerMessage: body,
    });

    result.order=applySellerFirstOffer(result.order,detectedProduct,ctx.products,ctx.training,chatHistory);
    result.order = reconcileOrderWithSaleState(result.order, saveStep?.state ?? previousSale, ctx.training);
    // Ciudad con pago al recibir y el cliente eligió transferencia: el pedido lo dice.
    if (result.order && codTransferActive) result.order.payment_method = "transferencia";
    // Garantía final para la persistencia: ninguna salida del modelo ni un estado
    // antiguo puede imponer transferencia en una ciudad con contraentrega.
    if (result.order && verifiedSaleState.cityVerified) {
      const verifiedPolicy = deliveryPolicyForCity(result.order.city,result.order.departamento,ctx.training);
      if (verifiedPolicy?.paymentMethod) result.order.payment_method = verifiedPolicy.paymentMethod;
    }
    // Pago al recibir solo en ciudad explícitamente autorizada por ESTA tienda.
    // Una localidad ajena a la lista puede ser encomienda únicamente cuando
    // existe autorización nacional y destino declarado en este ciclo.
    if (result.order) {
      const resolved = verifiedCoverage(String(result.order.city??""), String(result.order.departamento??""), parseCoverage(ctx.training));
      const outside = !resolved?.active;
      if (outside && sellerAllowsNationwideAdvance(ctx.training) &&
          verifiedSaleState.cityVerified && verifiedSaleState.city && verifiedSaleState.department &&
          normalizeIntentText(String(result.order.city??""))===normalizeIntentText(verifiedSaleState.city) &&
          normalizeIntentText(String(result.order.departamento??""))===normalizeIntentText(verifiedSaleState.department)) {
        result.order.payment_method="anticipado";
      }
    }
    // No depender del indicador sale_closed del modelo: cuando nombre, ciudad,
    // producto y cantidad estén completos, usar la información técnica recuperada.
    if (result.order && previousSale.paymentMethod === "anticipado" && !deliveryPolicyForCity(result.order.city,result.order.departamento,ctx.training)?.paymentMethod)
      result.order.payment_method = "anticipado";
    // Con estado reconocido, nunca depender de un JSON completo de Gemini.
    // El backend continuará validando variante, dirección y pago antes del INSERT.
    const optionConfirmed = Boolean(saveStep?.state.cartLines?.length) || isUnambiguousPriceSelection(result.order, detectedProduct, ctx.products, chatHistory);
    const deliveryCoverage = verifiedSaleState.city && verifiedSaleState.department
      ? verifiedCoverage(verifiedSaleState.city,verifiedSaleState.department,parseCoverage(ctx.training)) : null;
    const needsNationalAdvance = Boolean(verifiedSaleState.cityVerified && verifiedSaleState.city &&
      verifiedSaleState.department && !deliveryCoverage?.active && sellerAllowsNationwideAdvance(ctx.training));
    // Barrera de salida: impedir una promesa de contraentrega no autorizada.
    // No reemplazar todo el mensaje salvo que realmente prometa pago al recibir.
    let finalReply = safeReply;
    if (needsNationalAdvance && !isNonCityPhrase(verifiedSaleState.city ?? "") && /(?:pago\s+al\s+recibir|pag[aá]s?\s+al\s+recibir|contra\s*entrega|pag[aá]s?\s+cuando\s+recib)/i.test(safeReply)) {
      const revised = await generateAiReplyWithRetry({...aiAnswerContext,
        systemInstruction:aiAnswerContext.systemInstruction +
          `\nLa modalidad verificada para ${verifiedSaleState.city} es encomienda anticipada (sujeta a disponibilidad y costo). Tu borrador decía contraentrega. Reformulalo sin inventar modalidad, preguntas o precios.`});
      // Nunca quedar en silencio: si la IA insiste, usar un texto fijo correcto.
      finalReply = /(?:pago\s+al\s+recibir|contra\s*entrega)/i.test(revised.reply)
        ? ((await aiCompose(aiAnswerContext, `Para ${verifiedSaleState.city} el envío es por encomienda con pago anticipado (NO contraentrega); el costo del envío depende de la transportadora. Ofrecé seguir con el pedido.`)) ?? "")
        : revised.reply;
    }
    // Una ciudad declarada por el comprador nunca se sustituye por una ciudad
    // distinta tomada de respuestas anteriores o ejemplos del entrenamiento.
    const cityDeclared = verifiedSaleState.city;
    if (cityDeclared && /(?:\bpara\s+asunci[oó]n\b|\ben\s+asunci[oó]n\b|\ba\s+asunci[oó]n\b)/i.test(finalReply) &&
        !/asunci[oó]n/i.test(cityDeclared) &&
        /(?:env[ií]o|entrega|contra\s*entrega|pago\s+al\s+recibir)/i.test(finalReply)) {
      const rewritten=await generateAiReplyWithRetry({...aiAnswerContext,
        systemInstruction:aiAnswerContext.systemInstruction +
          `\nEl cliente indicó como destino ${cityDeclared}. Tu respuesta anterior sustituyó esa ciudad por Asunción sin autorización. Redactá de nuevo usando SOLO el destino realmente proporcionado. Si falta departamento o verificación logística, no los inventes.`});
      finalReply = /(?:\bpara\s+asunci[oó]n\b|\ben\s+asunci[oó]n\b)/i.test(rewritten.reply)
        ? ((await aiCompose(aiAnswerContext, `El destino del cliente es ${cityDeclared} (no Asunción). Confirmá ese destino y seguí con el siguiente dato del pedido.`)) ?? "")
        : rewritten.reply;
    }
    // Ciudad con pago al recibir: nunca enviar datos bancarios ni pedir comprobante.
    const codPolicy = verifiedSaleState.cityVerified
      ? deliveryPolicyForCity(verifiedSaleState.city, verifiedSaleState.department, ctx.training) : null;
    // A purchase receipt in a complaint is not a request for bank-transfer proof.
    const BANK_RE = /(?:\bbanco\b|\btitular\b|cuenta desde|alias\s+eko|comprobante(?!\s+de\s+compra\b)|realices el pago)/i;
    /**
     * CONTROL FINAL antes de WhatsApp: se aplica a TODO texto automático,
     * incluidas las reescrituras de la IA. Ninguna respuesta puede contradecir
     * la modalidad verificada de la ciudad ni llevar marcadores como [PRECIO].
     */
    // Memoria de la compra: nunca volver a pedir un dato que el cliente ya dio.
    const knownName = isValidCustomerName(verifiedSaleState.customerName) ? String(verifiedSaleState.customerName) : null;
    const knownAddress = isValidDeliveryAddress(verifiedSaleState.street) || Boolean(verifiedSaleState.locationUrl);
    const asksKnownData = (text: string): string | null => {
      const t = text.toLowerCase();
      const asking = /[?¿]|\b(?:necesito|pas[aá]me|pas[aá]s|indic[aá]|confirm[aá]|dec[ií]me|envi[aá]me|mand[aá]me)/i.test(text);
      if (!asking) return null;
      if (knownName && /\b(?:tu|su)\s+nombre\b|\bnombre\s+(?:y|completo)\s*(?:apellido)?|\ba\s+nombre\s+de\s+qui[eé]n\b/i.test(text) &&
          !t.includes(knownName.split(/\s+/)[0].toLowerCase())) return `el nombre (${knownName})`;
      if (verifiedSaleState.cityVerified && verifiedSaleState.city && /\b(?:en\s+)?qu[eé]\s+ciudad\b|\bciudad\s+de\s+entrega\b|\bconfirm\w*\s+(?:tu|la)\s+ciudad\b/i.test(text) &&
          !t.includes(String(verifiedSaleState.city).toLowerCase().slice(0, 5))) return `la ciudad (${verifiedSaleState.city})`;
      if (knownAddress && /\b(?:tu|la|su)\s+direcci[oó]n\b|\bubicaci[oó]n\s+(?:por|de|en)\s+google|\b(?:tu|la)\s+ubicaci[oó]n\b/i.test(text) &&
          !(verifiedSaleState.street && t.includes(String(verifiedSaleState.street).toLowerCase().slice(0, 12)))) return "la dirección o ubicación";
      return null;
    };
    // No repetir el mismo mensaje: el cliente ya lo leyó.
    const previousBotReplies = chatHistory.filter(h => h.role === "assistant").slice(-4).map(h => h.content);
    const repeatsPreviousReply = (text: string) => {
      const words = (v: string) => new Set(v.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").match(/[a-z0-9]{4,}/g) ?? []);
      const a = words(text);
      if (a.size < 6) return false;
      return previousBotReplies.some(prev => {
        const b = words(prev);
        const inter = [...a].filter(w => b.has(w)).length;
        return inter / Math.max(a.size, b.size) >= 0.8;
      });
    };
    // La cédula del destinatario se pide DESPUÉS de registrar el pedido (nunca antes).
    const asksCiEarly = (text: string) => !conversation.sale_closed &&
      (/\b(?:tu|su|la|el)\s+(?:n[uú]mero\s+de\s+)?c[eé]dula\b|(?:pas[aá]|pasame|pases|env[ií]a|env[ií]es|mand[aá]|mandes|necesito|necesitamos|falta|indic[aá]|indiques|confirm[aá]|confirmes|confirme|dec[ií]me|compart[ií]|compartas|proporcion\w*|facilit\w*|brind\w*|escrib\w*)[^.?!\n]{0,60}\b(?:c[eé]dula|c\.\s?i\.)/i.test(text) ||
       /\bc[eé]dula\b[^.?!\n]{0,40}\?/i.test(text) || /\bes\s+necesari[oa]\b[^.?!\n]{0,40}\b(?:registro|pedido)\b/i.test(text));
    // HORA DE CORTE («Mi negocio»): después del corte (o un día sin entregas) nunca prometer
    // entrega para hoy. Con pedido ya registrado se usa la hora en que se confirmó.
    const deliveryProfile = ctx.deliveryProfile ?? null;
    let sameDayAllowed = true;
    let nextDeliveryNow: string | null = null;
    const { data: lastOrder } = conversation.sale_closed
      ? await supabaseAdmin.from("orders").select("created_at,total,quantity,product_title")
          .eq("workspace_id", workspaceId).eq("conversation_id", conversation.id)
          .order("created_at", { ascending: false }).limit(1).maybeSingle()
      : { data: null };
    if (deliveryProfile) {
      const confirmedAt = lastOrder?.created_at ? new Date(lastOrder.created_at) : new Date();
      sameDayAllowed = deliveryIsToday(deliveryProfile, confirmedAt);
      nextDeliveryNow = nextDeliveryText(deliveryProfile, confirmedAt);
    }
    const wrongSameDay = (text: string) => !sameDayAllowed && promisesSameDayDelivery(text);
    // PEDIDO YA REGISTRADO: la IA no puede inventar un precio ni «confirmar» un cambio
    // (decía «1 unidad por ₲ 59.900, entrega hoy 17:00» con un pedido de 3 por ₲ 120.000).
    const knownAmounts = new Set<number>([
      Number(lastOrder?.total ?? 0),
      ...ctx.products.flatMap(p => (p.product_prices ?? []).map(o => Math.round(Number(o.price)))),
      ...ctx.products.map(p => Math.round(Number(p.price ?? 0))),
    ].filter(n => n > 0));
    const inventsPostSaleAmount = (text: string) => Boolean(lastOrder) &&
      (text.match(/\d{1,3}(?:[.,]\d{3})+/g) ?? []).some(raw => !knownAmounts.has(Number(raw.replace(/[.,]/g, ""))));
    // ANTES de la venta tampoco se inventa un precio (caso real MEGA TODO: «el cuchillo cuesta
    // Gs. 25.000» con el producto a 129.000). Se aceptan: precios del catálogo, precio + envío
    // (múltiplos de 5.000 hasta 60.000), sumas de dos opciones y montos chicos de envío/delivery.
    const knownList = [...knownAmounts];
    const priceIsKnown = (n: number) => knownAmounts.has(n) ||
      knownList.some(k => n > k && n - k <= 60000 && (n - k) % 5000 === 0) ||
      knownList.some(a => knownList.some(b => a + b === n));
    const inventsPrice = (text: string) => !lastOrder && knownAmounts.size > 0 &&
      text.split(/(?<=[.!?\n])\s*/).some(sentence => {
        if (/\b(?:c\.?\s*i\.?|c[eé]dula|ruc|cuenta|alias|tel[eé]fono|celular|operaci[oó]n)\b/i.test(sentence)) return false;
        const shipping = /\b(?:env[ií]o|delivery|flete|encomienda|transportadora|agencia|costo de env)\w*/i.test(sentence);
        return (sentence.match(/\d{1,3}(?:[.,]\d{3})+/g) ?? []).some(raw => {
          const n = Number(raw.replace(/[.,]/g, ""));
          if (n < 1000 || priceIsKnown(n)) return false;
          return !(shipping && n <= 60000);
        });
      });
    // «Soy del interior» / «¿envían al interior?» sin ciudad: no se responde «nuestro delivery no
    // llega hasta esa ciudad» ni se niega el envío; primero se pregunta la ciudad (caso real Qbic PY).
    // Producto ya elegido (catálogo enviado): «¿Qué producto te gustaría pedir?» o «¿En qué puedo
    // ayudarte?» suena a bot que no escuchó (caso real Mellystore: «Quiero.» tras el anuncio).
    const knownProduct = !conversation.sale_closed && detectedProduct ? ctx.products.find(p => p.id === detectedProduct) ?? null : null;
    const knownOptions = knownProduct ? (knownProduct.product_prices ?? []).slice().sort((a: any, b: any) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
      .map((o: any) => `${o.label} a ${formatGs(Number(o.price))}`).join(", ") : "";
    const ignoresKnownProduct = (text: string) => Boolean(knownProduct) &&
      /(?:qu[eé]|cu[aá]l)\s+(?:producto|art[ií]culo)\s+(?:te\s+)?(?:gustar[ií]a|quer[eé]s|quisieras|te\s+interesa|busc[aá]s|necesit[aá]s)|\b(?:en\s+)?qu[eé]\s+(?:te\s+)?puedo\s+ayudar(?:te)?(?:\s+hoy)?\s*\?/i.test(text);
    // «No estoy en Asunción», «no soy de acá»: nombrar una ciudad para NEGARLA no es dar la ciudad.
    const bodyWithoutNegatedPlace = body.replace(/\b(?:no|ni)\s+(?:estoy|soy|vivo|es|queda|resido|trabajo)\s+(?:en|de|por)\s+[\p{L} .'-]{2,40}/giu, " ");
    const cityStillUnknown = !conversation.sale_closed && !verifiedSaleState.city && !findParaguayPlace(bodyWithoutNegatedPlace);
    const verdictWithoutCity = (text: string) => cityStillUnknown &&
      deniesCityNotGiven(text);
    const violatesVerifiedFacts = (text: string) => {
      const policy = verifiedSaleState.cityVerified
        ? deliveryPolicyForCity(verifiedSaleState.city, verifiedSaleState.department, ctx.training) : null;
      const prematureBank = verifiedSaleState.awaiting === "variant" && BANK_RE.test(text);
      return enforceVerifiedPaymentReply({reply:text, city:verifiedSaleState.city, department:verifiedSaleState.department,
          cityVerified:verifiedSaleState.cityVerified, training:ctx.training, saleState:verifiedSaleState}).corrected ||
        (policy?.paymentMethod === "contraentrega" && (codTransferActive ? /\bencomienda\b/i.test(text)
          : (BANK_RE.test(text) || /\bencomienda\b|pago anticipado|total a transferir/i.test(text)))) ||
        hasTemplatePlaceholder(text) || prematureBank || claimsRegisteredOrder(text) ||
        // Sin ciudad confirmada no se pide comprobante, transferencia ni cuenta.
        (!verifiedSaleState.cityVerified && !conversation.sale_closed && /(?:comprobante|transfer|total a transferir|datos de la cuenta|\bbanco\b|\balias\b)/i.test(text)) ||
        (WAITING_REPLY_RE.test(text) && !/[?¿]/.test(text)) ||
        // «No realizamos envíos a Reducto»: solo la pestaña de cobertura puede negar un envío.
        (deniesShipping(text) && verifiedSaleState.coverageStatus !== "none") ||
        verdictWithoutCity(text) ||
        ignoresKnownProduct(text) ||
        // «Te avisaremos cuando el pedido esté en camino» sin pedido registrado = venta perdida.
        (!conversation.sale_closed && promisesShipment(text)) ||
        (!conversation.sale_closed && Boolean(asksKnownData(text))) ||
        asksCiEarly(text) ||
        wrongSameDay(text) ||
        inventsPostSaleAmount(text) ||
        inventsPrice(text) ||
        repeatsPreviousReply(text);
    };
    // Solo el bloque posterior al INSERT puede confirmar; el resto nunca.
    function claimsRegisteredOrder(text: string) {
      return /(?:pedido\s+(?:confirmado|registrado)|pedido\s+n\.?\s*[º°o]|n[uú]mero\s+de\s+pedido|\bBS-[A-F0-9]{6,}|gracias\s+por\s+tu\s+compra|tu\s+pedido\s+(?:ya\s+)?(?:qued[oó]|est[aá])\s+(?:confirmado|registrado|listo))/i.test(text) ||
        // «Tu pedido del Guante … está registrado»: con palabras en el medio.
        /(?:pedido|compra)[^.!?\n]{0,80}\b(?:est[aá]|qued[oó]|fue|ya\s+est[aá])\s+(?:confirmad|registrad|agendad)/i.test(text);
    }
    const finalPolicyGate = async (text: string): Promise<string> => {
      if (!text.trim() || !violatesVerifiedFacts(text)) return text;
      const policy = verifiedSaleState.cityVerified
        ? deliveryPolicyForCity(verifiedSaleState.city, verifiedSaleState.department, ctx.training) : null;
      console.warn("[BOT_SKY_FINAL_POLICY_GATE]", JSON.stringify({conversationId:conversation.id,
        city:verifiedSaleState.city, paymentMethod:policy?.paymentMethod ?? null, awaiting:verifiedSaleState.awaiting}));
      const facts = [
        policy?.paymentMethod === "contraentrega" && codTransferActive
          ? `Para ${verifiedSaleState.city} el envío es a domicilio y el cliente eligió pagar por TRANSFERENCIA: podés pasar los datos bancarios oficiales y el total. PROHIBIDO decir encomienda.`
          : policy?.paymentMethod === "contraentrega"
          ? `Para ${verifiedSaleState.city} la modalidad VERIFICADA es CONTRAENTREGA (${policy.method}): el cliente paga al recibir. PROHIBIDO decir encomienda o pago anticipado, mostrar datos bancarios o pedir comprobante.`
          : policy?.paymentMethod === "anticipado"
            ? `Para ${verifiedSaleState.city} la modalidad VERIFICADA es pago anticipado; no prometas pago al recibir.` : "",
        !verifiedSaleState.cityVerified ? "Todavía NO sabemos la ciudad de entrega: NO pidas comprobante, transferencia ni datos bancarios. Respondé lo que dijo el cliente y preguntá en qué ciudad quiere recibir el pedido." : "",
        verifiedSaleState.awaiting === "variant" ? "El cliente todavía no eligió una opción válida: mostrá las opciones reales con sus precios y preguntá cuál prefiere; no pidas pago." : "",
        "Nunca uses marcadores como [PRECIO] o [TOTAL]: usá los precios reales del catálogo.",
        WAITING_REPLY_RE.test(text) ? "No digas «un momento», «voy a verificar» ni «te aviso»: el sistema ya revisó todo en este turno; respondé con el resultado y el siguiente paso." : "",
        deniesShipping(text) && verifiedSaleState.coverageStatus !== "none"
          ? `No está verificado que no haya envío${verifiedSaleState.city ? ` a ${verifiedSaleState.city}` : ""}: NO digas que no enviamos. Si el cliente nombró un barrio, zona o compañía, preguntale con amabilidad a qué ciudad pertenece; si no dio lugar, preguntá en qué ciudad quiere recibir el pedido.` : "",
        ignoresKnownProduct(text) && knownProduct
          ? `El cliente YA eligió el producto «${knownProduct.name}» (se le mandó el anuncio). NO preguntes qué producto quiere ni «en qué puedo ayudarte». Si saluda, saludá corto y seguí la venta: ofrecé las opciones (${knownOptions || "las del catálogo"}) y preguntá cuál prefiere, o pedí el siguiente dato que falta.` : "",
        verdictWithoutCity(text)
          ? "El cliente todavía NO dijo su ciudad (solo dijo «interior» o nada): NO digas que no llegamos, que su ciudad está fuera de cobertura ni des el texto de encomienda todavía. Preguntale con amabilidad en qué ciudad quiere recibirlo para decirle cómo es el envío ahí." : "",
        !conversation.sale_closed && asksKnownData(text)
          ? `El cliente YA te dio ${asksKnownData(text)}: no se lo vuelvas a pedir. Pedí solo lo que de verdad falta${verifiedSaleState.awaiting ? ` (${verifiedSaleState.awaiting})` : ""}, o respondé lo que preguntó.` : "",
        asksCiEarly(text)
          ? "Todavía NO pidas la cédula: se pide recién después de que el sistema confirme el pedido. Pedí solo lo que falta para registrarlo (por ejemplo, nombre y apellido de quien recibe)." : "",
        repeatsPreviousReply(text)
          ? "Tu borrador repite casi igual un mensaje que ya le mandaste (por ejemplo el anuncio completo). No lo repitas: si volvió a preguntar algo que ya respondiste (como el precio), contestá en 1 o 2 líneas (ej.: «Sí 😊 1 a Gs. X, 2 a Gs. Y. ¿Cuántos te preparo?»); si no, respondé lo NUEVO que dijo y pedí el dato que falta de otra forma." : "",
        !conversation.sale_closed && promisesShipment(text)
          ? "Todavía NO hay pedido registrado: no digas que se envía, que está en camino ni que le avisarán. Pedí el dato que falta para registrarlo (por ejemplo la ciudad de entrega)." : "",
        claimsRegisteredOrder(text) ? "El pedido TODAVÍA NO está registrado en el sistema: no digas que está confirmado, no muestres número de pedido ni agradezcas la compra; pedí el dato que falte." : "",
        inventsPostSaleAmount(text) && lastOrder
          ? `El pedido YA registrado es: ${lastOrder.product_title ?? "producto"}, cantidad ${lastOrder.quantity}, total ${formatGs(Number(lastOrder.total))}. NO inventes precios ni confirmes cambios de cantidad o precio: usá solo precios del catálogo y decile al cliente que su pedido de cambio se lo pasás a la tienda para que lo modifique.` : "",
        inventsPrice(text)
          ? `Tu borrador tiene un precio que NO está en el catálogo. Usá SOLO los precios reales${knownOptions ? ` de ${knownProduct?.name}: ${knownOptions}` : " del catálogo"}. Nunca inventes ni redondees precios.` : "",
        wrongSameDay(text)
          ? `HOY YA NO HAY ENTREGAS (pasó la hora de corte${deliveryProfile?.cutoff_time ? ` de las ${deliveryProfile.cutoff_time}` : ""} o hoy no se entrega). La entrega es ${nextDeliveryNow ?? "en el próximo día de entrega"}. NO digas que sale, llega o se entrega hoy, ni «si confirmás antes de las…». Si el cliente lo quiere para hoy, decile con amabilidad que hoy ya no llegamos y ofrecé esa fecha.` : "",
      ].filter(Boolean).join(" ");
      const again = await aiCompose({...aiAnswerContext, promptMode: "revision"}, `${facts} Tu borrador anterior violaba estas reglas: «${text.slice(0, 1200)}». Reescribí la respuesta correcta.`);
      if (again && !violatesVerifiedFacts(again)) return again;
      // Último recurso SIN texto fijo: depurar el borrador de la IA quitando
      // solo las líneas que contradicen los hechos verificados.
      const scrub = (draft: string) => {
        let out = draft;
        // Contraentrega: quitar datos bancarios y modalidad contraria, conservando
        // las líneas que confirman el pago al recibir. Sin opción elegida (y sin
        // contraentrega) solo se quitan los datos bancarios: decir que una ciudad
        // es por encomienda es correcto y no debe borrar toda la respuesta.
        if (policy?.paymentMethod === "contraentrega" && !codTransferActive) out = cleanReplyForPolicy(stripBankDetailsForCod(out), "contraentrega");
        else if (verifiedSaleState.awaiting === "variant") out = stripBankDetailsForCod(out);
        out = stripWaitingSentences(out);
        return out.split("\n").filter(line => !hasTemplatePlaceholder(line) && !claimsRegisteredOrder(line) && !wrongSameDay(line) && !inventsPostSaleAmount(line) && !inventsPrice(line) &&
          !(deniesShipping(line) && verifiedSaleState.coverageStatus !== "none") &&
          !verdictWithoutCity(line) &&
          !ignoresKnownProduct(line) &&
          !(!conversation.sale_closed && promisesShipment(line))).join("\n").replace(/\n{3,}/g, "\n\n").trim();
      };
      let cleaned = scrub(again ?? text);
      // Nunca quedar en silencio por la depuración: pedir a la IA una respuesta
      // breve que conteste al cliente sin los puntos prohibidos.
      if (!cleaned) {
        const brief = await aiCompose(aiAnswerContext, `${facts} Respondé en 1 o 2 frases el último mensaje del cliente y pedí solo el siguiente dato pendiente${verifiedSaleState.awaiting ? ` (${verifiedSaleState.awaiting})` : ""}. No incluyas datos bancarios ni números de cuenta.`);
        if (brief) cleaned = violatesVerifiedFacts(brief) ? scrub(brief) : brief;
      }
      if (!cleaned) console.warn("[BOT_SKY_FINAL_POLICY_GATE_EMPTY]", JSON.stringify({conversationId:conversation.id, draft:(again ?? text).slice(0, 300)}));
      return cleaned;
    };
    if (codPolicy?.paymentMethod === "contraentrega" && !codTransferActive && BANK_RE.test(finalReply)) {
      const rewritten = await generateAiReplyWithRetry({...aiAnswerContext,
        systemInstruction: aiAnswerContext.systemInstruction +
          `\nPara ${verifiedSaleState.city} el pago es AL RECIBIR (contraentrega). NO envíes datos bancarios, cuentas, alias ni pidas comprobante. Pedí solo el siguiente dato faltante (nombre y apellido, dirección).`});
      finalReply = BANK_RE.test(rewritten.reply) ? stripBankDetailsForCod(rewritten.reply) : rewritten.reply;
    }
    // Nunca enviar marcadores de plantilla como [PRECIO REAL] o URL_DE_LA_IMAGEN.
    if (hasTemplatePlaceholder(finalReply)) {
      const rewritten = await generateAiReplyWithRetry({...aiAnswerContext,
        systemInstruction: aiAnswerContext.systemInstruction +
          `\nTu borrador contenía marcadores como [PRECIO REAL] o URL_DE_LA_IMAGEN. Usá SOLO el precio real del catálogo; si no hay foto disponible, decí que se la envías enseguida. Jamás escribas corchetes ni marcadores.`});
      finalReply = rewritten.reply.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[[A-ZÁÉÍÓÚ _]+\]/g, "").trim();
    }
    // No prometer que el pedido quedó registrado ANTES del INSERT.
    // No permitir confirmaciones comerciales falsas, incluso si la IA no entrega
    // result.order o sale_closed. Sólo el bloque posterior al INSERT confirmado
    // puede anunciar "PEDIDO REGISTRADO" con número real.
    const safeBeforeInsert = finalReply
      .replace(/\bya\s+(?:tenemos|tengo)\s+tu\s+pedido\b/gi, "Estamos preparando los datos de tu pedido")
      .replace(/\b(?:pedido|compra)\s+(?:qued[oó]|est[aá])\s+(?:listo|confirmado|registrado)\b/gi, "pedido pendiente de registro")
      .replace(/(?:✅\s*)?PEDIDO\s+(?:CONFIRMADO|REGISTRADO)/gi, "Pedido pendiente de verificación")
      .replace(/\b(?:ya\s+)?(?:registre|registramos|tome|tomamos|agende|agendamos)\s+(?:tu|su|el)\s+pedido\b/gi,
        "Estoy verificando los datos de tu pedido")
      .replace(/\b(?:tu|su)\s+pedido\s+(?:ya\s+)?(?:quedo|esta)\s+(?:confirmado|registrado|agendado)\b/gi,
        "Tu pedido está pendiente de verificación");
    const deferGpsReply = Boolean(saveStep?.complete && result.order && !conversation.sale_closed);
    // Primero validar e insertar. Nunca enviar la respuesta libre del modelo antes del INSERT.
    // Pago anticipado: no registrar si todavía no hay archivo de comprobante.
    // La recepción del archivo NO equivale a dinero acreditado.
    // Transferencia en ciudad con pago al recibir: el pedido se registra con la dirección,
    // sin esperar el comprobante (que puede llegar después).
    const isAdvance = /anticip|transfer|deposit|giro/i.test(result.order?.payment_method ?? "") && !codTransferActive;
    // El archivo debe pertenecer al pago pendiente del ciclo actual.
    // Nunca tomar una imagen antigua de producto como comprobante.
    const hasReceiptForOrder = Boolean((saveStep?.state.receiptDocuments?.length ?? 0)>0 || (previousSale.receiptDocuments?.length ?? 0)>0);
    if (result.order && isEncomiendaAdvanceOrder(ctx.training,result.order.city,result.order.departamento,result.order.payment_method)) {
      // El destino de encomienda es la ciudad; no heredar GPS o dirección de otros turnos.
      delete result.order.street;
    }
    if (result.order && !isEncomiendaAdvanceOrder(ctx.training,result.order.city,result.order.departamento,result.order.payment_method) &&
        !result.order.street?.trim() && (saveStep?.state.locationUrl || previousSale.locationUrl)) {
      result.order.street = saveStep?.state.locationUrl || previousSale.locationUrl || undefined;
    }
    // Barrera de monto: para anticipado no confirmar por un archivo cualquiera.
    // Se calcula con product_prices; si no existe selección inequívoca, no se infiere importe.
    const selectedCatalogProduct = ctx.products.find(p=>p.id===detectedProduct);
    const paymentSaleState = saveStep?.state ?? previousSale;
    const selectedCatalogOption = selectedCatalogProduct?.product_prices?.find(o=>o.id===result.order?.product_price_id);
    // Total OFICIAL calculado desde la selección guardada en el estado de venta
    // (opción + cantidad), no desde el JSON de la IA. La IA a veces devuelve
    // promo_quantity=4 para "1 caja (4 unidades)" y el total se multiplicaba x4,
    // por eso un pago correcto o de más nunca alcanzaba y el pedido no se registraba.
    const stateOptions = selectedCatalogProduct?.product_prices ?? [];
    let stateExpectedTotal: number | null = null;
    const multiCartForPayment = paymentSaleState.multiProductLines?.length
      ? resolveCartPricing(paymentSaleState.multiProductLines,ctx.products) : null;
    if (multiCartForPayment?.length) {
      stateExpectedTotal = multiCartForPayment.reduce((sum,line)=>sum+line.total,0);
      if(result.order) {
        result.order.quantity=multiCartForPayment.reduce((sum,line)=>sum+line.quantity,0);
        result.order.product_price_id=multiCartForPayment[0].optionId;
        result.order.promo_quantity=1;
      }
    } else if (paymentSaleState.cartLines?.length) {
      let sum = 0; let ok = true;
      for (const line of paymentSaleState.cartLines) {
        const opt = stateOptions.find(o => o.id === line.optionId);
        if (!opt || !(Number(opt.price) > 0) || !(line.quantity > 0)) { ok = false; break; }
        sum += Number(opt.price) * line.quantity;
      }
      if (ok && sum > 0) stateExpectedTotal = sum;
    } else if (paymentSaleState.optionId) {
      const opt = stateOptions.find(o => o.id === paymentSaleState.optionId);
      const q = Number(paymentSaleState.quantity ?? opt?.quantity ?? 1);
      if (opt && Number(opt.price) > 0) {
        const optQty = Number(opt.quantity ?? 1);
        if (q === optQty || !q) stateExpectedTotal = Number(opt.price);
        else if (optQty === 1 && q > 0) stateExpectedTotal = Number(opt.price) * q;
        else if (optQty > 1 && q % optQty === 0) stateExpectedTotal = Number(opt.price) * (q / optQty);
      }
      // Alinear el pedido con la selección real para que el total guardado coincida.
      if (opt && result.order && stateExpectedTotal !== null) {
        const optQty = Number(opt.quantity ?? 1);
        result.order.product_price_id = opt.id;
        result.order.quantity = q || optQty;
        result.order.promo_quantity = optQty > 1 && q > optQty ? q / optQty : 1;
      }
    }
    const explicitPromos = Number(result.order?.promo_quantity ?? 1);
    const aiExpectedTotal = selectedCatalogOption && Number.isSafeInteger(explicitPromos) && explicitPromos>0
      ? Number(selectedCatalogOption.price)*explicitPromos : null;
    const baseExpectedTotal = stateExpectedTotal ?? aiExpectedTotal;
    // El comprobante tiene que cubrir también el costo de envío fijo de la ciudad.
    const expectedTotal = baseExpectedTotal === null ? null
      : baseExpectedTotal + cycleCharges.shippingFee - (codTransferActive ? Math.round(baseExpectedTotal * productDiscountPct / 100) : 0);
    const receivedTotal = (paymentSaleState.receiptDocuments ?? []).reduce((n,r)=>n+r.amountGs,0);
    const financiallyReady = !isAdvance || Boolean(paymentSaleState.receiptPath &&
      !paymentSaleState.receiptReview && expectedTotal !== null && Number.isFinite(expectedTotal) &&
      receivedTotal >= expectedTotal);
    if (isAdvance && paymentSaleState.receiptDocuments?.length && expectedTotal !== null && receivedTotal < expectedTotal) {
      console.info("[BOT_SKY_RECEIPT_SHORTFALL]",JSON.stringify({conversationId:conversation.id,expectedTotal,receivedTotal,missing:expectedTotal-receivedTotal}));
    }
    const orderReady = financiallyReady && isOrderReady(result.order, detectedProduct) &&
      // Nombre verificado desde el mensaje del cliente, no solamente del JSON de IA.
      isValidCustomerName(verifiedSaleState.customerName) &&
      (!isEncomiendaAdvanceOrder(ctx.training, result.order?.city, result.order?.departamento, result.order?.payment_method)
        || !sellerRequiresEncomiendaCi(ctx.training) || isValidRecipientCi(verifiedSaleState.recipientCi)) &&
      (Boolean(saveStep?.state.cartLines?.length) || Boolean(multiCartForPayment?.length) || stateExpectedTotal !== null || isUnambiguousPriceSelection(result.order, detectedProduct, ctx.products, chatHistory)) &&
      (!isAdvance || hasReceiptForOrder);
    // La cédula exigida por el vendedor forma parte del checkout antes del INSERT.
    // No confirmar una orden con cédula requerida ausente.

    /*
     * No dependemos solamente de sale_closed.
     * Si Gemini entregó todos los datos obligatorios, el backend crea el
     * pedido aunque el modelo haya olvidado marcar sale_closed=true.
     */
    /*
     * Si la conversación ya tiene una venta cerrada, la IA puede seguir
     * devolviendo el pedido anterior por el historial. En ese caso no se crea
     * otra orden. Una compra nueva primero reinicia sale_closed=false mediante
     * isNewPurchaseIntent() y recién entonces puede registrar otro pedido.
     */
    const verifiedOrderCoverage = result.order ? verifiedCoverage(
      String(result.order.city??""),String(result.order.departamento??""),parseCoverage(ctx.training)) : null;
    // La política nacional se obtiene del entrenamiento activo, NO de ciudades fijas.
    // Para pedidos fuera de la lista, exigir ciudad/departamento conservados en el
    // ciclo actual; no aceptar el destino inventado solo en el JSON de Gemini.
    const nationwideAdvanceApproved = isAdvance &&
      sellerAllowsNationwideAdvance(ctx.training) &&
      Boolean(verifiedSaleState.cityVerified && verifiedSaleState.city && verifiedSaleState.department &&
        verifiedSaleState.coverageStatus === "uncovered" &&
        result.order && normalizeIntentText(String(result.order.city??"")) === normalizeIntentText(verifiedSaleState.city) &&
        normalizeIntentText(String(result.order.departamento??"")) === normalizeIntentText(verifiedSaleState.department)) &&
      !verifiedOrderCoverage?.active;
    let orderWasCreated = false;
    if (saveStep?.complete && !conversation.sale_closed && !orderReady) {
      console.warn("[BOT_SKY_ORDER_NOT_READY]", JSON.stringify({
        conversationId: conversation.id,
        financiallyReady, isAdvance, hasReceiptForOrder,
        structurallyReady: isOrderReady(result.order, detectedProduct),
        expectedTotal, stateExpectedTotal, aiExpectedTotal, receivedTotal,
        receiptReview: paymentSaleState.receiptReview ?? null,
        hasName: Boolean(result.order?.customer_name),
        paymentMethod: result.order?.payment_method ?? null,
        city: result.order?.city ?? null,
      }));
    }
    if (!conversation.sale_closed && result.order && orderReady && (verifiedOrderCoverage?.active || (isAdvance && /ENCOMIENDA|ANTICIPADO|TRANSFERENCIA/i.test(verifiedOrderCoverage?.method ?? "")) || nationwideAdvanceApproved) &&
      // La dirección de domicilio se exige solo a entregas domiciliarias con esa obligación.
      // Encomienda anticipada nacional autorizada: ciudad y departamento bastan como destino.
      (isEncomiendaAdvanceOrder(ctx.training,result.order.city,result.order.departamento,result.order.payment_method) ||
       !verifiedOrderCoverage?.addressRequired ||
       Boolean(isValidDeliveryAddress(saveStep?.state.street) || isValidDeliveryAddress(previousSale.street) ||
         isValidDeliveryAddress(saveStep?.state.locationUrl) || isValidDeliveryAddress(previousSale.locationUrl)))) {
      // La dirección debe venir de un estado de venta validado, nunca del JSON
      // libre de la IA (que podría contener una transcripción completa).
      if (!isEncomiendaAdvanceOrder(ctx.training,result.order.city,result.order.departamento,result.order.payment_method)) {
        const verifiedAddress = [saveStep?.state.street,previousSale.street,saveStep?.state.locationUrl,previousSale.locationUrl]
          .find(address=>isValidDeliveryAddress(address));
        if (verifiedAddress) result.order.street=verifiedAddress;
      }
      const completedOrder = {
        ...result.order,
        phone,
      };

      const createdOrder = await createOrderFromAi({
        workspaceId,
        ownerId,
        conversationId: conversation.id,
        contactId: contact.id,
        phone,
        adId: attributedAdId,
        productId: detectedProduct,
        sourceMessageId: message.id,
        order: completedOrder,
        products: ctx.products,
        cartLines: saveStep?.state.cartLines,
        multiProductLines: paymentSaleState.multiProductLines,
        training: ctx.training,
        // Excedente del comprobante documentado; NO equivale a crédito acreditado.
        documentedReceiptTotal: isAdvance && financiallyReady ? receivedTotal : null,
        deliveryNotes: saveStep?.state.deliveryNotes ?? paymentSaleState.deliveryNotes ?? null,
      });
      if (createdOrder.already_registered) {
        // Another webhook already inserted and confirmed the same checkout.
        // Do not emit a second "PEDIDO CONFIRMADO" or duplicate side effects.
        console.warn("[BOT_SKY_ORDER_DUPLICATE_TURN]", JSON.stringify({conversationId:conversation.id}));
        if ((createdOrder as any).duplicate_recent) {
          // Ya había un pedido igual en las últimas 72 h: cerrar la venta y avisar, sin otro pedido.
          await supabaseAdmin.from("conversations").update({sale_closed:true,status:"vendida"}).eq("workspace_id",workspaceId).eq("id",conversation.id);
          await (supabaseAdmin as any).from("bot_sale_states").delete().eq("workspace_id",workspaceId).eq("conversation_id",conversation.id);
          const dupText = `Tu pedido ya está registrado 😊 (N.º ${(createdOrder as any).order_number}). No hace falta volver a pedirlo; la tienda te avisa la entrega.`;
          const dw = await sendWhatsAppText(conn, phone, dupText);
          await supabaseAdmin.from("messages").insert({workspace_id:workspaceId,user_id:ownerId,conversation_id:conversation.id,ad_id:attributedAdId,
            direction:"outbound",sender:"ai",response_origin:"code",body:dupText,wamid:dw,status:"sent"} as any);
        }
        return;
      }
      orderWasCreated = true;

      /*
       * CASO 1:
       * Si el mismo mensaje que terminó de confirmar el pedido contenía el
       * comprobante, en el primer intento todavía no existía la orden.
       * Reintentamos ahora que createOrderFromAi() ya la creó.
       */
      // El INSERT ya tuvo éxito: fallos secundarios de vinculación del archivo
      // o limpieza del estado NO deben ocultar el pedido ni impedir la respuesta.
      // Cuando el comprador envió el comprobante antes del nombre, usamos el
      // PATH DOCUMENTAL VALIDADO del ciclo actual, incluso si pasaron horas.
      try {
        if (isAdvance && paymentSaleState.receiptPath && !paymentSaleState.receiptReview &&
            paymentSaleState.receiptDocuments?.some(r => r.path === paymentSaleState.receiptPath)) {
          const linked = await linkVerifiedReceiptToOrder({
            workspaceId, ownerId, conversationId: conversation.id,
            orderId: createdOrder.id, verifiedReceiptPath: paymentSaleState.receiptPath,
          });
          if (!linked) console.error("[BOT_SKY_ORDER_RECEIPT_LINK_PENDING]", JSON.stringify({
            workspaceId,conversationId:conversation.id,orderId:createdOrder.id,
          }));
        } else if (mediaPath && media) {
          await attachPaymentReceiptToLatestOrder({
            workspaceId, ownerId, conversationId: conversation.id,
            mediaPath, mediaType: media.type, transcript,
          });
        } else {
          await recoverRecentPaymentReceiptForOrder({
            workspaceId, ownerId, conversationId: conversation.id,
            orderId: createdOrder.id,
          });
        }
      } catch (receiptLinkError) {
        console.error("[BOT_SKY_ORDER_RECEIPT_LINK_ERROR]", {
          orderId: createdOrder.id,
          error: receiptLinkError instanceof Error ? receiptLinkError.message : String(receiptLinkError),
        });
      }
      try {
        const {error: clearStateError}=await supabaseAdmin.from("bot_sale_states").delete()
          .eq("workspace_id", workspaceId).eq("conversation_id", conversation.id);
        if (clearStateError) console.error("[BOT_SKY_CHECKOUT_STATE_CLEANUP_ERROR]",{
          orderId: createdOrder.id, error: clearStateError.message,
        });
      } catch (cleanupError) {
        console.error("[BOT_SKY_CHECKOUT_STATE_CLEANUP_ERROR]", {
          orderId: createdOrder.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      // Confirmar SOLO después de que Supabase haya insertado el pedido.
      // No afirmar que una transferencia quedó acreditada sin validarla.
      const createdProduct = ctx.products.find(p => p.id === detectedProduct);
      const confirmedOption = createdProduct?.product_prices?.find(
        opt => opt.id === completedOrder.product_price_id,
      );
      // Leer el registro guardado: quantity/street/método no se infieren de la IA.
      const { data: savedConfirmationOrder, error: confirmationReadError } = await supabaseAdmin
        .from("orders")
        .select("id,order_number,customer_name,phone,total,quantity,street,payment_method,payment_status,observations")
        .eq("workspace_id", workspaceId).eq("id", createdOrder.id).single();
      if (confirmationReadError || !savedConfirmationOrder) throw confirmationReadError || new Error("Pedido no encontrado tras el INSERT");
      const confirmedMessage = buildRegisteredOrderConfirmation({
        created: savedConfirmationOrder,
        requestRecipientCi: shouldAskPostSaleCi(ctx.training,completedOrder,savedConfirmationOrder.observations),
        order: { ...completedOrder, payment_method: savedConfirmationOrder.payment_method },
        productName: createdProduct?.name ?? "Producto del pedido",
        shippingFee: shippingFeeForCity(completedOrder.city, completedOrder.departamento, ctx.training),
        items: (await supabaseAdmin.from("order_items").select("title,sku,quantity,price").eq("order_id",createdOrder.id)).data ?? [],
        productOption: confirmedOption?.label ?? completedOrder.price_option_label,
        packageCopy: createdProduct?.sales_copy ?? createdProduct?.description ?? null,
        savedQuantity: Number(savedConfirmationOrder.quantity),
        recipientCi: isValidRecipientCi(completedOrder.recipient_ci) ? completedOrder.recipient_ci : null,
        address: savedConfirmationOrder.street,
        paymentStatus: savedConfirmationOrder.payment_status,
        // Informar la diferencia positiva solo después del INSERT y con base
        // en el total REAL persistido de orders, no en el estimado por la IA.
        pendingCreditGs: isAdvance && financiallyReady && Number.isSafeInteger(receivedTotal)
          ? Math.max(0, receivedTotal - Number(savedConfirmationOrder.total)) : 0,
        deliveryMethod: isEncomiendaAdvanceOrder(ctx.training,completedOrder.city,completedOrder.departamento,completedOrder.payment_method)
          ? "Encomienda con pago anticipado" : verifiedOrderCoverage?.method,
      });
      // Formato de cierre oficial (datos tal como quedaron registrados).
      // Receipt recognition is NOT proof of bank accreditation; an advance
      // order is recorded with pending payment until an authorised reviewer
      // verifies bank funds. Avoid a "paid/confirmed" claim in WhatsApp.
      const confirmationText = isAdvance && savedConfirmationOrder.payment_status!=="pagado"
        ? confirmedMessage.replace(/^✅ PEDIDO CONFIRMADO 🎉/, "🧾 PEDIDO REGISTRADO — PAGO EN REVISIÓN")
          .replace(/¡Muchas gracias por tu compra! 😊/,"Recibimos tu pedido y comprobante. El pago debe verificarse antes de despachar. 😊")
        : confirmedMessage;
      // La numeración es opcional y se solicita DESPUÉS de registrar el pedido:
      // nunca frena la venta ni convierte un GPS correcto en dirección inválida.
      const needsHouseNumber = !isAdvance &&
        !/\b(?:numero|número|nro|n[°º]|casa)\s*[:#-]?\s*\d{1,6}\b/i.test(String(savedConfirmationOrder.street??""));
      const finalConfirmationText = needsHouseNumber
        ? confirmationText + "\n\n🏠 ¿Tu casa tiene número? Pasame el número; si no tiene, decime «sin número» y una referencia (portón, esquina o negocio cercano), así llega directo el delivery."
        : confirmationText;
      try {
        const confirmationWamid = await sendWhatsAppText(conn, phone, finalConfirmationText);
        await supabaseAdmin.from("messages").insert({
          workspace_id: workspaceId, user_id: ownerId,
          conversation_id: conversation.id, ad_id: attributedAdId,
          direction: "outbound", sender: "ai", body: finalConfirmationText,
          wamid: confirmationWamid, status: "sent", response_origin: "code",
        } as any);
        await supabaseAdmin.from("conversations").update({
          last_message: finalConfirmationText,
          last_message_at: new Date().toISOString(),
        }).eq("id", conversation.id).eq("workspace_id", workspaceId);
      } catch (confirmationError) {
        console.error("[Pedidos] Pedido creado, pero falló el aviso de registro", {
          orderId: createdOrder.id,
          error: confirmationError instanceof Error ? confirmationError.message : String(confirmationError),
        });
      }
    } else if (deferGpsReply) {
      // Si la validación final impidió guardar, no dejar el GPS sin respuesta.
      // No formular preguntas fijas cuando el INSERT no procedió. La IA es la autora de la conversación.
      // No decir "estoy registrando tu pedido" si el registro NO se hizo.
      // Contra entrega sin calle válida: pedir la dirección en vez de "un asesor verifica".
      const pendingIsEncomienda = Boolean(result.order && isEncomiendaAdvanceOrder(ctx.training, result.order.city, result.order.departamento, result.order.payment_method));
      const pendingHasAddress = Boolean(isValidDeliveryAddress(result.order?.street) || isValidDeliveryAddress(verifiedSaleState.street) || saveStep?.state.locationUrl || previousSale.locationUrl || verifiedSaleState.locationUrl);
      const pendingFirstName = String(verifiedSaleState.customerName || result.order?.customer_name || "").trim().split(/\s+/)[0] || "";
      const pendingNeedsName = !isValidCustomerName(verifiedSaleState.customerName) &&
        !isValidCustomerName(result.order?.customer_name);
      const pendingProposal = pendingNeedsName
        ? ((await aiCompose(aiAnswerContext, "Para registrar el pedido falta el nombre y apellido de quien recibe: pedilo.")) ?? "")
        : (!pendingIsEncomienda && !pendingHasAddress)
        ? ((await aiCompose(aiAnswerContext, `Para registrar el pedido falta una dirección concreta (calle y referencia) o la ubicación de Google Maps${pendingFirstName ? `; el cliente se llama ${pendingFirstName}` : ""}: pedila.`)) ?? "")
        : (!safeBeforeInsert || /registrand|registrar[eé]?\s+tu\s+pedido|confirmand/i.test(safeBeforeInsert))
        ? await pendingCheckoutAiReply({
            ctx: aiAnswerContext,
            facts: {
              paymentMethod: result.order?.payment_method ?? null,
              isAdvance, hasReceiptForOrder, financiallyReady,
              expectedTotal, receivedTotal,
              receiptReview: paymentSaleState.receiptReview ?? null,
              priceSelected: Boolean(saveStep?.state.cartLines?.length) || stateExpectedTotal !== null,
              coverageMethod: verifiedOrderCoverage?.method ?? null,
            },
          })
        : safeBeforeInsert;
      const pendingChecked = enforceVerifiedPaymentReply({
        reply: pendingProposal, city:verifiedSaleState.city, department:verifiedSaleState.department,
        cityVerified:verifiedSaleState.cityVerified, training:ctx.training,
        saleState:verifiedSaleState, productId:detectedProduct, products:ctx.products,
      });
      if (pendingChecked.corrected) console.warn("[BOT_SKY_COVERAGE_OUTPUT_GUARD]", JSON.stringify({
        conversationId:conversation.id, paymentMethod:pendingChecked.paymentMethod, channel:"whatsapp_gps"
      }));
      const pendingText = await finalPolicyGate(pendingChecked.reply);
      if (!pendingText.trim()) {
        await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,phone,wamid:message.id,
          reason:"La IA no pudo redactar la respuesta del cierre pendiente", queue:false});
        return;
      }
      if (await newerInboundExists(workspaceId, conversation.id, message.id)) {
        console.info("[BOT_SKY_BURST_SKIP]", JSON.stringify({conversationId:conversation.id, wamid:message.id}));
        return;
      }
      const pendingWamid = await sendWhatsAppText(conn, phone, pendingText);
      await supabaseAdmin.from("messages").insert({workspace_id:workspaceId,user_id:ownerId,
        conversation_id:conversation.id,ad_id:attributedAdId,direction:"outbound",sender:"ai",
        response_origin:"ai",body:pendingText,wamid:pendingWamid,status:"sent"} as any);
      await supabaseAdmin.from("conversations").update({last_message:pendingText,
        last_message_at:new Date().toISOString(),unread_count:0}).eq("workspace_id",workspaceId).eq("id",conversation.id);
    } else if (result.sale_closed && !result.order) {
      await logOrderIssue({
        workspaceId,
        ownerId,
        message:
          `La IA marcó sale_closed=true pero devolvió order=null. ` +
          `Conversación: ${conversation.id}. Producto: ${detectedProduct ?? "sin producto"}.`,
      });
    } else if (result.sale_closed && result.order && !orderReady) {
      await logOrderIssue({
        workspaceId,
        ownerId,
        message:
          `La IA marcó la venta como cerrada, pero faltan datos obligatorios. ` +
          `Conversación: ${conversation.id}. ` +
          `Producto: ${detectedProduct ?? "sin producto"}. ` +
          `Causas: ${JSON.stringify({
            structurallyReady:isOrderReady(result.order,detectedProduct),
            financiallyReady,
            hasReceiptForOrder,
            receiptPaths:(paymentSaleState.receiptDocuments??[]).map(r=>r.path),
            receiptReview:paymentSaleState.receiptReview??null,
            expectedTotal,receivedTotal,
            priceSelected:isUnambiguousPriceSelection(result.order,detectedProduct,ctx.products,chatHistory),
            coverageApproved:Boolean(verifiedOrderCoverage?.active || (isAdvance && /ENCOMIENDA|ANTICIPADO|TRANSFERENCIA/i.test(verifiedOrderCoverage?.method??"")) || nationwideAdvanceApproved),
            nationwideAdvanceApproved,
          })}. Pedido recibido: ${JSON.stringify(result.order)}`,
      });
    }
    // Respuesta normal SOLO si no se registró pedido. Nunca anunciar un cierre ficticio.
    if (!orderWasCreated && !deferGpsReply) {
      const claimsClosed = /(?:ya\s+(?:qued[oó]|est[aá])\s+(?:registrad[oa]|confirmad[oa])|(?:pedido|compra)\s+(?:ya\s+)?(?:qued[oó]|est[aá])\s+(?:registrad[oa]|confirmad[oa])|gracias\s+por\s+tu\s+compra|(?:tu|su)\s+pedido[\s\S]{0,35}(?:registrad[oa]|confirmad[oa])|te\s+llegar[aá]\s+en\s+breve)/i.test(safeBeforeInsert);
      // La IA controla TODAS las preguntas; el servidor solo bloquea confirmaciones falsas.
      // Los estados documentales son técnicos; su explicación al cliente
      // pertenece a la IA con entrenamiento. Nunca imponer preguntas aquí.
      let outgoingProposal = safeBeforeInsert;
      const paidEnoughOrMore=isAdvance && expectedTotal!==null && receivedTotal>=expectedTotal && receivedTotal>0;
      const resendRe=RECEIPT_RESEND_RE;
      // Dudas sobre un pago MAYOR al total ("¿realizaste un pago adicional o hay algún error?").
      const overpayDoubtRe=/(pero\s+el\s+monto|monto\s+exacto|comprobante\s+(?:correcto|v[aá]lido)|pago\s+adicional|alg[uú]n\s+error|hay\s+un\s+error|un\s+error|no\s+coincide|diferencia|monto\s+(?:distinto|diferente|mayor)|pero\s+el\s+comprobante\s+muestra|verificar\s+(?:los\s+datos\s+y\s+)?el\s+monto|confirm(?:ar|á|ame|arme|es)[\s\S]{0,60}(?:monto|pago|transferencia|error))/i;
      const overpaid=paidEnoughOrMore && expectedTotal!==null && receivedTotal>expectedTotal;
      const overpayWordsRe=/(excedente|sobrante|provisional|verificaci[oó]n\s+bancaria|pagaste\s+(?:de\s+)?m[aá]s|monto\s+transferido)/i;
      if (overpaid && (!paymentSaleState.customerName || resendRe.test(outgoingProposal) ||
          overpayDoubtRe.test(outgoingProposal) || overpayWordsRe.test(outgoingProposal))) {
        // Respuesta fija: comprobante aceptado + saldo a favor + pedir nombre y apellido.
        const fav=receivedTotal-(expectedTotal as number);
        outgoingProposal=(await aiCompose(aiAnswerContext, `El comprobante fue recibido y cubre el total; el cliente tiene un saldo a favor de Gs. ${fav.toLocaleString("es-PY")} (pendiente de acreditación). No pidas otro comprobante.`+
          (paymentSaleState.customerName?"":" Pedí el nombre y apellido de quien va a recibir el pedido."))) ?? "";
        console.warn("[BOT_SKY_OVERPAY_GUARD]",JSON.stringify({conversationId:conversation.id,expectedTotal,receivedTotal,fav}));
      }
      const asksForComplement=resendRe.test(outgoingProposal);
      const wrongReceiptMessage=Boolean(
        (paidEnoughOrMore && asksForComplement) ||
        (isAdvance && paymentSaleState.receiptReview &&
          /(?:pedido\s+confirmado|pago\s+acreditado|transferencia\s+verificada)/i.test(outgoingProposal)));
      if (wrongReceiptMessage) {
        const corrected=await generateAiReplyWithRetry({...aiAnswerContext,
          systemInstruction:aiAnswerContext.systemInstruction+`\nHECHOS DOCUMENTALES DEL SERVIDOR: revisión ${paymentSaleState.receiptReview??"ninguna"}; total oficial ${expectedTotal??"no verificado"}; montos documentados únicos ${receivedTotal}. Nunca pidas diferencia ni otro comprobante si alcanza o supera el total; si lo supera, informá el saldo a favor y pedí nombre y apellido. No afirmes acreditación. Contestá al comprador con el entrenamiento de la tienda, sin inventar una confirmación.`});
        outgoingProposal=corrected.reply;
        if (paidEnoughOrMore && expectedTotal!==null && resendRe.test(outgoingProposal)) {
          const fav=receivedTotal-expectedTotal;
          outgoingProposal=(await aiCompose(aiAnswerContext, `El comprobante fue recibido y cubre el total; NO pidas otro comprobante ni diferencia.`+
            (fav>0?` Saldo a favor: Gs. ${fav.toLocaleString("es-PY")}.`:"")+
            (paymentSaleState.customerName?"":" Pedí el nombre y apellido de quien va a recibir el pedido."))) ?? "";
        } else if ((paidEnoughOrMore && resendRe.test(outgoingProposal)) ||
            (paymentSaleState.receiptReview && /(?:pago\s+acreditado|transferencia\s+verificada)/i.test(outgoingProposal)))
          throw new Error("La IA repitió información documental no válida");
      }
      if (claimsClosed || result.sale_closed) {
        console.warn("[BOT_SKY_CLOSE_BLOCKED]",JSON.stringify({conversationId:conversation.id,
          financiallyReady,hasReceiptForOrder,cityVerified:verifiedSaleState.cityVerified,
          hasProduct:Boolean(detectedProduct)}));
        // Si la IA intentó cerrar ANTES de recoger datos obligatorios,
        // continuar el checkout (sin afirmar una venta registrada). La espera
        // de un asesor se reserva para bloqueos no recuperables por el cliente.
        if (!orderWasCreated) {
          const nextRequired = !bypassSale
            ? requiredCheckoutPrompt(verifiedSaleState, isValidCustomerName(verifiedSaleState.customerName))
            : null;
          // Cuando no falta una respuesta del comprador, no decir vagamente
          // «faltan datos» ni prometer que el pedido se registrará solo.
          const receiptNeedsReview = Boolean(paymentSaleState.receiptReview);
          const coverageReady = Boolean(verifiedSaleState.cityVerified &&
            (deliveryPolicyForCity(verifiedSaleState.city, verifiedSaleState.department, ctx.training)?.paymentMethod ||
             (sellerAllowsNationwideAdvance(ctx.training) && verifiedSaleState.coverageStatus === "uncovered")));
          const technicalReason = receiptNeedsReview
            ? "El comprobante necesita revisión de cuenta o titular destinatario; no hace falta transferir de nuevo por ahora."
            : isAdvance && !hasReceiptForOrder
              ? "Todavía no hay un comprobante compatible registrado para este pedido. Si ya lo enviaste, un asesor debe revisar el archivo."
              : isAdvance && expectedTotal === null
                ? "No pude verificar el importe oficial de la presentación seleccionada."
                : isAdvance && expectedTotal !== null && receivedTotal < expectedTotal
                  ? `El importe documentado es inferior al total oficial. Falta revisar la diferencia de Gs. ${(expectedTotal-receivedTotal).toLocaleString("es-PY")}.`
                  : !coverageReady
                    ? "La modalidad de entrega de esa ciudad necesita revisión en la cobertura de esta tienda."
                    : "Ya tengo los datos que compartiste, pero el pedido no aparece registrado. Necesitamos revisión del sistema antes de confirmarlo.";
          outgoingProposal = (await aiCompose(aiAnswerContext, nextRequired
            ? `El pedido todavía no está registrado porque falta un dato. Pedilo: ${nextRequired.question}`
            : `El pedido todavía no está confirmado. Motivo técnico: ${technicalReason}`)) ?? "";
        }
      }
      // Si pregunta «¿A la cuenta de quién transfiero?» en una zona verificada
      // como contraentrega, la respuesta debe despejar ESA duda, no repetir el total.
      // La modalidad proviene exclusivamente de la cobertura de este vendedor.
      const paymentQuestionPolicy = verifiedSaleState.cityVerified
        ? deliveryPolicyForCity(verifiedSaleState.city, verifiedSaleState.department, ctx.training) : null;
      if (!conversation.sale_closed && verifiedSaleState.productId && paymentQuestionPolicy?.paymentMethod === "contraentrega" && !codTransferActive &&
          /(?:\b(?:cuenta|cta|alias|titular|transferencia|transferir|depositar)\b)/i.test(body) &&
          /(?:\?|\b(?:quien|quién|donde|dónde|cual|cuál|pas[aá]me|a la|a qu[eé])\b)/i.test(body)) {
        const next = requiredCheckoutPrompt(verifiedSaleState, isValidCustomerName(verifiedSaleState.customerName));
        const missingName = !isValidCustomerName(verifiedSaleState.customerName) && verifiedSaleState.quantity;
        const followQuestion = next?.question ?? (missingName
          ? "😊 Para completar tu pedido, ¿me pasás tu nombre y apellido?"
          : !isValidDeliveryAddress(verifiedSaleState.street) && !isValidDeliveryAddress(verifiedSaleState.locationUrl)
            ? "📍 ¿Me pasás tu dirección o ubicación para coordinar la entrega?"
            : "");
        outgoingProposal = (await aiCompose(aiAnswerContext, `Para ${paymentQuestionPolicy.city} el pago es AL RECIBIR (contraentrega): no hace falta transferencia ni datos bancarios.${followQuestion ? ` Después pedí: ${followQuestion}` : ""}`)) ?? "";
      }
      // Comparación aritmética independiente de la verificación documental:
      // un comprobante con 130.000 Gs nunca significa que falten 100 Gs
      // frente a un pedido de 129.900 Gs. No equivale a pago acreditado.
      const parsedCurrentReceipt = mediaPath && media &&
        (media.type === "image" || media.type === "document")
          ? parseReceiptFields(transcript) : null;
      const amountFixedProposal = correctReceiptAmountReply({
        reply: outgoingProposal,
        expectedTotal,
        parsedAmount: parsedCurrentReceipt?.amountGs ?? null,
        documentAccepted: Boolean(!paymentSaleState.receiptReview &&
          paymentSaleState.receiptDocuments?.some(doc => doc.path === mediaPath)),
        customerNameValid: isValidCustomerName(verifiedSaleState.customerName),
      });
      if (amountFixedProposal !== outgoingProposal)
        outgoingProposal = (await aiCompose(aiAnswerContext, `Corregí el cálculo del pago: ${amountFixedProposal}`)) ?? "";
      // Segunda verificación determinista DESPUÉS de generar/corregir el texto
      // y ANTES de WhatsApp: una IA que insiste no vuelve a imponer encomienda
      // sobre una ciudad cubierta por contraentrega (ni el caso inverso).
      const outgoingChecked = enforceVerifiedPaymentReply({
        reply: outgoingProposal, city:verifiedSaleState.city, department:verifiedSaleState.department,
        cityVerified:verifiedSaleState.cityVerified, training:ctx.training,
        saleState:verifiedSaleState, productId:detectedProduct, products:ctx.products,
      });
      if (outgoingChecked.corrected) console.warn("[BOT_SKY_COVERAGE_OUTPUT_GUARD]", JSON.stringify({
        conversationId:conversation.id, paymentMethod:outgoingChecked.paymentMethod, channel:"whatsapp"
      }));
      let outgoingText = outgoingChecked.reply;
      if (outgoingChecked.corrected) {
        const revised=await generateAiReplyWithRetry({...aiAnswerContext,
          systemInstruction:aiAnswerContext.systemInstruction +
            `\nReformulá tu respuesta anterior porque contradice la modalidad del vendedor. Ciudad: ${verifiedSaleState.city??"no confirmada"}; método autorizado: ${outgoingChecked.paymentMethod??"pendiente de verificar"}. Usá el entrenamiento activo sin preguntas programadas.`});
        const second=enforceVerifiedPaymentReply({...{reply:revised.reply,city:verifiedSaleState.city,department:verifiedSaleState.department,cityVerified:verifiedSaleState.cityVerified,training:ctx.training},saleState:verifiedSaleState});
        // Si la IA vuelve a imponer una modalidad prohibida, NO enviar el
        // borrador original (que contenía «Total a transferir» en contraentrega).
        if (second.corrected) {
          const next = requiredCheckoutPrompt(verifiedSaleState, isValidCustomerName(verifiedSaleState.customerName));
          const mode = outgoingChecked.paymentMethod === "contraentrega"
            ? `Para ${verifiedSaleState.city} el pago es AL RECIBIR (contraentrega); no menciones transferencia ni datos bancarios.`
            : outgoingChecked.paymentMethod === "anticipado"
              ? `Para ${verifiedSaleState.city} la modalidad es pago anticipado (encomienda); no prometas pago al recibir.`
              : "La modalidad de entrega de su ciudad todavía no está confirmada.";
          outgoingText = (await aiCompose(aiAnswerContext, `${mode}${next ? ` Después pedí: ${next.question}` : ""}`)) ?? "";
        } else outgoingText = second.reply;
      }
      // Garantía de continuidad: no esperar a que el comprador escriba
      // «Excelente» luego del resumen de producto, precio y cobertura.
      // Las preguntas técnicas son universales; los textos comerciales y las
      // políticas de cada vendedor siguen viniendo de su entrenamiento + IA.
      const progressed = ensureCheckoutProgressReply({
        reply: outgoingText,
        state: verifiedSaleState,
        customerNameValid: isValidCustomerName(verifiedSaleState.customerName),
        checkoutActive: !bypassSale && !conversation.sale_closed,
      });
      // Si falta pedir el siguiente dato, la IA reescribe su respuesta incluyéndolo.
      if (progressed !== outgoingText.trim()) {
        const pendingAsk = requiredCheckoutPrompt(verifiedSaleState, isValidCustomerName(verifiedSaleState.customerName));
        outgoingText = (await aiCompose(aiAnswerContext,
          `Tu borrador fue: «${outgoingText.trim()}». Mantené su contenido y terminá pidiendo el siguiente dato obligatorio: ${pendingAsk?.question ?? ""}`)) ?? outgoingText;
      }
      // Regla declarativa del vendedor: si entrenó explícitamente un catálogo
      // para saludos sin producto, respetar la URL del entrenamiento aun cuando
      // el modelo la haya omitido. NO intervenir en checkout ni postventa.
      outgoingText = applyDynamicSellerTrainingReply({
        reply: outgoingText,
        customerText: body,
        history: chatHistory,
        training: ctx.training,
        products: ctx.products,
        activeProductId: verifiedSaleState.productId ?? conversation.product_id,
        checkoutActive: Boolean(verifiedSaleState.productId &&
          (verifiedSaleState.quantity || verifiedSaleState.customerName || verifiedSaleState.cityVerified)),
      });
      // ÚLTIMA barrera de precio, luego de todos los ajustes de IA y
      // entrenamiento. El catálogo sigue siendo la fuente de importes reales.
      const isMediaTurn = Boolean(media && (media.type === "image" || media.type === "document"));
      const priceCheck = (reply: string) => isMediaTurn || enforceVerifiedCatalogPriceReply({
        reply, customerText: body, productId: detectedProduct,
        products: ctx.products, selectedOptionId: verifiedSaleState.optionId,
      }) === reply;
      if (!priceCheck(outgoingText)) {
        // El precio lo redacta la IA con los importes REALES del catálogo; el código no responde.
        const realOptions = (ctx.products.find(p => p.id === detectedProduct)?.product_prices ?? [])
          .filter(o => Number(o.price) > 0).map(o => `${o.label} = ${formatGs(Number(o.price))}`).join("; ");
        for (let attempt = 0; attempt < 2; attempt++) {
          const fixed = await aiCompose({...aiAnswerContext, promptMode: "revision"}, `Tu borrador fue: «${outgoingText.trim()}». Los precios no coinciden con el catálogo o faltan. Precios REALES: ${realOptions}. Respondé la consulta del cliente usando exactamente esos precios y seguí con el siguiente dato del pedido.`);
          if (fixed) { outgoingText = fixed; if (priceCheck(fixed)) break; }
        }
      }
      // Control de precios en TODA respuesta (no solo cuando preguntan «precio»):
      // un importe que no sale del catálogo ni del entrenamiento es inventado.
      if (!isMediaTurn && !(verifiedSaleState.receiptDocuments?.length)) {
        const { allowedAmounts, inventedAmounts, realPriceList, dropInventedSentences } = await import("@/lib/price-guard.server");
        const allowed = allowedAmounts({ products: ctx.products as any, training: ctx.training,
          customerTexts: chatHistory.filter(h => h.role === "user").slice(-8).map(h => h.content) });
        let invented = inventedAmounts(outgoingText, allowed);
        if (invented.length) {
          console.warn("[BOT_SKY_INVENTED_PRICE]", JSON.stringify({conversationId:conversation.id, invented}));
          const real = realPriceList(ctx.products as any, detectedProduct);
          for (let attempt = 0; attempt < 2 && invented.length; attempt++) {
            const fixed = await aiCompose({...aiAnswerContext, promptMode: "revision"}, `Tu borrador fue: «${outgoingText.trim()}». Usó importes que NO existen en el catálogo ni en el entrenamiento (${invented.map(formatGs).join(", ")}). Precios REALES: ${real}. Reescribí la respuesta usando SOLO esos precios y los costos que figuran en el entrenamiento; no calcules precios nuevos ni inventes descuentos.`);
            if (fixed) { outgoingText = fixed; invented = inventedAmounts(fixed, allowed); }
          }
          if (invented.length) {
            const cleaned = dropInventedSentences(outgoingText, allowed);
            // Nunca mandar un fragmento suelto (ej. solo «🔢 Cuenta: …»).
            if (cleaned && cleaned.replace(/[^\p{L}]/gu, "").length >= 25) outgoingText = cleaned;
            else {
              const safe = await aiCompose(aiAnswerContext, `Respondé el último mensaje del cliente en 1 o 2 frases. Si hablás de precios usá SOLO estos: ${real}. No calcules totales nuevos.`);
              if (safe && !inventedAmounts(safe, allowed).length) outgoingText = safe;
            }
          }
        }
      }
      // Un mismo total no se repite dos veces en el resumen automático.
      // Aplica solo a líneas de total idénticas; no borra otros detalles.
      const sentTotalLines = new Set<string>();
      outgoingText = outgoingText.split("\n").filter(line => {
        const normalizedLine = line.toLowerCase().replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
        if (!/(?:total a transferir|total a pagar|total del pedido)\s*:/i.test(normalizedLine)) return true;
        if (sentTotalLines.has(normalizedLine)) return false;
        sentTotalLines.add(normalizedLine); return true;
      }).join("\n").replace(/\n{3,}/g,"\n\n").trim();
      outgoingText = await finalPolicyGate(outgoingText);
      // Falta el nombre y apellido (p. ej. solo dijo «Cynthia»): el mensaje SIEMPRE lo pide.
      // Nunca quedar en silencio si los controles depuraron toda la respuesta.
      if (!bypassSale && !conversation.sale_closed && verifiedSaleState.awaiting === "name" &&
          !isValidCustomerName(verifiedSaleState.customerName) && !/\b(?:nombre|apellido)\b/i.test(outgoingText)) {
        const said = String(body ?? "").trim();
        const firstOnly = /^[\p{L}]{2,20}$/u.test(said) && !/^(?:si|sí|no|ok|dale|hola|gracias|listo|bueno|perfecto)$/i.test(said);
        const ask = firstOnly
          ? `Gracias, ${said.charAt(0).toUpperCase()}${said.slice(1).toLowerCase()} 😊 ¿Me pasás también tu apellido para registrar el pedido?`
          : "😊 Para registrar tu pedido, ¿me pasás tu nombre y apellido?";
        outgoingText = outgoingText.trim() ? `${outgoingText.trim()}\n\n${ask}` : ask;
        console.warn("[BOT_SKY_NAME_REQUIRED]", JSON.stringify({conversationId:conversation.id, firstOnly}));
      }
      // Ciudad con pago al recibir confirmada: el cliente tiene que saber que paga al recibir y
      // cuánto, y si el producto tiene descuento por pago anticipado, se le ofrece UNA vez.
      if (!bypassSale && !conversation.sale_closed && codCity && verifiedSaleState.cityVerified && chargeListTotal > 0 && !codTransferActive) {
        const earlier = chatHistory.filter(h => h.role === "assistant").map(h => normalizeIntentText(h.content)).join(" ");
        const now = normalizeIntentText(outgoingText);
        const codTotal = chargeListTotal + cityShippingFee;
        const extra: string[] = [];
        if (!/\b(?:al recibir|contra ?entrega)\b/.test(earlier) && !/\b(?:al recibir|contra ?entrega)\b/.test(now))
          extra.push(`🚚 A ${verifiedSaleState.city} te lo llevamos y pagás al recibir: *${formatGs(codTotal)}*${cityShippingFee > 0 ? ` (incluye envío ${formatGs(cityShippingFee)})` : ""}.`);
        if (productDiscountPct > 0 && !/\bdescuento\b/.test(earlier) && !/\bdescuento\b/.test(now)) {
          const discounted = codTotal - Math.round(chargeListTotal * productDiscountPct / 100);
          extra.push(`💸 Si preferís pagar antes por transferencia, tenés ${productDiscountPct}% de descuento: *${formatGs(discounted)}*.`);
        }
        if (extra.length) {
          outgoingText = `${extra.join("\n")}\n\n${outgoingText.trim()}`.trim();
          console.info("[BOT_SKY_COD_SUMMARY_ADDED]", JSON.stringify({conversationId:conversation.id, discount: productDiscountPct > 0}));
        }
      }
      // Tono «con emojis» en «Mi negocio»: ningún mensaje sale sin al menos un emoji.
      if (ctx.tone === "emojis" && outgoingText.trim() && !/\p{Extended_Pictographic}/u.test(outgoingText)) {
        outgoingText = outgoingText.replace(/([.!?])(\s|$)/, "$1 😊$2");
        if (!/\p{Extended_Pictographic}/u.test(outgoingText)) outgoingText = `${outgoingText.trim()} 😊`;
      }
      // Encomienda con pago anticipado: si el mensaje pide el comprobante, SIEMPRE lleva los datos
      // bancarios oficiales y el total (caso: «necesito el comprobante» y el cliente: «¿y dónde pago?»).
      if (!bypassSale && !conversation.sale_closed && /anticip|transfer|deposit|giro/i.test(String(verifiedSaleState.paymentMethod ?? "")) &&
          /comprobante/i.test(outgoingText) && !/\b(?:cuenta|alias)\b[^\n]{0,40}\d{4,}/i.test(outgoingText) &&
          !(paymentSaleState.receiptDocuments?.length ?? 0)) {
        const bank = sellerBankText(ctx.training).trim();
        if (bank) {
          const totalLine = expectedTotal !== null ? `💰 *Total a transferir:* ${formatGs(expectedTotal)}\n` : "";
          outgoingText = `${outgoingText.trim()}\n\n${totalLine}${bank.slice(0, 700)}\n\nCuando transfieras, mandame la foto del comprobante 📎`;
          console.warn("[BOT_SKY_BANK_DATA_ADDED]", JSON.stringify({conversationId:conversation.id}));
        }
      }
      // Comprobante aceptado y falta el nombre: el mensaje final SIEMPRE informa el
      // saldo a favor (si pagó de más) y pide nombre y apellido, para poder confirmar.
      if (!bypassSale && !conversation.sale_closed && verifiedSaleState.awaiting === "name" &&
          /anticip|transfer|deposit|giro/i.test(String(verifiedSaleState.paymentMethod ?? "")) &&
          (paymentSaleState.receiptDocuments?.length ?? 0) > 0 && !paymentSaleState.receiptReview) {
        const credit = expectedTotal !== null && receivedTotal > expectedTotal ? receivedTotal - expectedTotal : 0;
        const missingCredit = credit > 0 && !/saldo a favor|a tu favor/i.test(outgoingText);
        const missingName = !/\b(?:nombre|apellido)\b/i.test(outgoingText);
        // Lo redacta la IA: el código solo indica qué dato verificado falta en el mensaje.
        for (let attempt = 0; attempt < 3 && (missingCredit || missingName || RECEIPT_RESEND_RE.test(outgoingText)); attempt++) {
          const goal = [missingCredit ? `informá que tiene un saldo a favor de ${formatGs(credit)} (pendiente de acreditación bancaria)` : "",
            missingName ? "terminá pidiendo el nombre y apellido de quien va a recibir el pedido" : ""].filter(Boolean).join(" y ");
          const contradicts = RECEIPT_RESEND_RE.test(outgoingText);
          const rewritten = await aiCompose({...aiAnswerContext, promptMode: "revision"}, contradicts
            ? `El comprobante fue RECIBIDO y su monto CUBRE el total del pedido (no pidas otro comprobante ni hables de diferencia ni de monto incorrecto). Agradecé el comprobante${credit > 0 ? `, informá que tiene un saldo a favor de ${formatGs(credit)} (pendiente de acreditación bancaria)` : ""} y terminá pidiendo el nombre y apellido de quien va a recibir el pedido. No digas que el pedido está confirmado.`
            : `Tu borrador fue: «${outgoingText.trim()}». Mantené su contenido y ${goal}. No digas que el pedido está confirmado.`);
          if (!rewritten) continue;
          outgoingText = await finalPolicyGate(rewritten);
          if ((!missingCredit || /saldo a favor|a tu favor/i.test(outgoingText)) && (!missingName || /\b(?:nombre|apellido)\b/i.test(outgoingText)) &&
              !RECEIPT_RESEND_RE.test(outgoingText)) break;
        }
        // Último recurso: quitar de la respuesta de la IA las frases que piden otro comprobante.
        if (RECEIPT_RESEND_RE.test(outgoingText)) {
          console.warn("[BOT_SKY_RECEIPT_CONTRADICTION]", JSON.stringify({conversationId:conversation.id, text:outgoingText.slice(0,300)}));
          // Frases enteras: «Gs. 129.000» no es un fin de frase.
          const kept = outgoingText.split(/(?<=[!?\n])\s*|(?<=[a-záéíóúñ0-9)][.])\s+(?=[¿¡A-ZÁÉÍÓÚÑ📎💚😊🙏✅])/u)
            .filter(part => !RECEIPT_RESEND_RE.test(part)).join(" ").trim();
          if (/[a-záéíóúñ]{4,}/i.test(kept) && !/^[\d\s.,]/.test(kept)) outgoingText = kept;
        }
      }
      // A compatible receipt is already saved in this checkout: never solicit
      // another copy, a second transfer, or the same name/CI that is on file.
      // This final filter also applies to generic AI replies after the receipt turn.
      if(!conversation.sale_closed && /anticip|transfer|deposit|giro/i.test(String(paymentSaleState.paymentMethod??"")) &&
          paymentSaleState.receiptDocuments?.length && !paymentSaleState.receiptReview) {
        const asksReceipt=/\b(?:envi[aá]me|mand[aá]me|pas[aá]me|envi[aá]|mand[aá]|pas[aá]|necesito|falta|reenv[ií]a|sub[ií])\b[^.!?\n]{0,100}\b(?:comprobante|captura|foto\s+de\s+(?:la\s+)?transferencia)\b/i;
        const asksKnownCi=isValidRecipientCi(paymentSaleState.recipientCi) &&
          /(?:me\s+pas[aá]s?|envi[aá]me|necesito|falta|indic[aá]me|confirm[aá]me)[^.!?\n]{0,100}\b(?:c[eé]dula|c\.?\s*i\.?)\b/i.test(outgoingText);
        const asksKnownName=isValidCustomerName(paymentSaleState.customerName) &&
          /(?:me\s+pas[aá]s?|envi[aá]me|necesito|falta|indic[aá]me|confirm[aá]me)[^.!?\n]{0,100}\b(?:nombre|apellido)\b/i.test(outgoingText);
        if(asksReceipt.test(outgoingText)||asksKnownCi||asksKnownName){
          console.warn("[BOT_SKY_RECEIPT_REPEAT_BLOCKED]",{conversationId:conversation.id,
            asksKnownCi,asksKnownName,asksReceipt:asksReceipt.test(outgoingText)});
          const missing=!isValidCustomerName(paymentSaleState.customerName)?" tu nombre y apellido"
            : sellerRequiresEncomiendaCi(ctx.training) && !isValidRecipientCi(paymentSaleState.recipientCi)
              ?" la cédula del destinatario":null;
          outgoingText=missing
            ? `✅ Ya recibimos tu comprobante. Para continuar con el pedido solo falta${missing}. 😊`
            : "✅ Ya recibimos tu comprobante y los datos que compartiste. La tienda revisará el registro sin pedirte que vuelvas a enviarlos. 😊";
        }
      }
      // Ráfaga de mensajes: si el cliente ya escribió algo más, ese turno responde
      // con el historial completo; no mandar respuestas superpuestas.
      if (await newerInboundExists(workspaceId, conversation.id, message.id)) {
        console.info("[BOT_SKY_BURST_SKIP]", JSON.stringify({conversationId:conversation.id, wamid:message.id}));
        return;
      }
      if (!outgoingText) {
        await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,phone,wamid:message.id,
          reason:"La IA no pudo redactar la respuesta", queue:false});
        return;
      }
      // Sin muletillas de bot («¡Estoy aquí para ayudarte!»…).
      outgoingText = stripBotFillers(outgoingText);
      // «¿En qué puedo ayudarte hoy?» suena a bot: antes de la venta, un vendedor pregunta qué busca.
      if (!conversation.sale_closed)
        outgoingText = outgoingText.replace(/¿?\s*(?:y\s+)?(?:en\s+)?qu[eé]\s+(?:m[aá]s\s+)?(?:te\s+)?puedo\s+ayudar(?:te)?(?:\s+(?:hoy|esta\s+(?:noche|tarde|ma[ñn]ana)|espec[ií]ficamente))?\s*\?/gi, "¿Qué producto te interesa?")
          .replace(/(¿Qué producto te interesa\?)([\s\S]*?)¿Cuál te interesa\?/, "$1$2").trim();
      // «No puedo enviar fotos» con fotos cargadas en el producto: se mandan las fotos y se quita esa frase.
      const deniesPhotos = /no\s+(?:te\s+)?puedo\s+(?:enviar|mandar|pasar)(?:te)?\s+(?:fotos?|im[aá]gen(?:es)?|videos?)/i;
      if (conversation.product_id && deniesPhotos.test(outgoingText)) {
        const prod = await supabaseAdmin.from("products").select("name").eq("workspace_id", workspaceId).eq("id", conversation.product_id).maybeSingle();
        const sentPhotos = await sendProductPhotos({ workspaceId, ownerId, conversationId: conversation.id, adId: attributedAdId,
          conn, phone, productId: conversation.product_id, productName: String(prod.data?.name ?? "producto") });
        if (sentPhotos > 0) {
          const kept = outgoingText.split(/(?<=[.!?\n])\s*/).filter(part => !deniesPhotos.test(part))
            .join(" ").replace(/^\s*(?:pero|sin embargo)\s*,?\s*/i, "").trim();
          outgoingText = kept ? `Ahí te paso las fotos 😊 ${kept.charAt(0).toUpperCase()}${kept.slice(1)}` : "Ahí te paso las fotos 😊";
        }
      }
      // Nota de voz (Configuraciones → «Responder con audio»): si el cliente mandó un audio y la
      // respuesta no lleva precios, datos bancarios ni links, se contesta hablando. Si la voz
      // falla o la respuesta no es apta para audio, sale en texto como siempre.
      await waitConfiguredReplyDelay();
      const { tryVoiceReply } = await import("@/lib/voice-reply.server");
      const voice = await tryVoiceReply({
        workspaceId, conn, phone, text: outgoingText, customerSentAudio: media?.type === "audio",
      });
      const outgoingWamid = voice ? voice.wamid : await sendWhatsAppText(conn, phone, outgoingText);
      // La IA respondió: si había cartel de «sin saldo», se apaga.
      void import("@/lib/ai-credit-alert.server").then(m => m.clearAiCreditProblem(workspaceId)).catch(() => undefined);
      await supabaseAdmin.from("messages").insert({
        workspace_id: workspaceId, user_id: ownerId, conversation_id: conversation.id,
        ad_id: attributedAdId, direction: "outbound", sender: "ai",
        response_origin: "ai",
        body: voice ? `🎤 (audio) ${voice.spoken}` : outgoingText, wamid: outgoingWamid, status: "sent",
        ...(voice?.storagePath ? { media_url: voice.storagePath, media_type: "audio" } : {}),
      } as any);
      await supabaseAdmin.from("conversations").update({
        last_message: outgoingText, last_message_at: new Date().toISOString(),
        product_id: detectedProduct, unread_count: 0,
      }).eq("workspace_id", workspaceId).eq("id", conversation.id);
    }
  } catch (e) {
    const messageText = e instanceof Error ? e.message : "error";
    // Cola duradera de fallos. No vuelve a enviar mensajes automáticamente:
    // el reprocesador debe ser idempotente y verificar orders antes de enviar.
    try {
      const { error: queueError } = await supabaseAdmin.from("ai_failed_messages").upsert({
        workspace_id: workspaceId,
        user_id: ownerId,
        conversation_id: conversation.id,
        wamid: message.id,
        error_message: messageText.slice(0, 1500),
        status: "pending",
        updated_at: new Date().toISOString(),
      }, { onConflict: "workspace_id,wamid" });
      if (queueError) console.error("[AI] No se pudo guardar el mensaje pendiente", queueError);
    } catch (queueUnexpectedError) {
      console.error("[AI] Error inesperado registrando pendiente", queueUnexpectedError);
    }
    await supabaseAdmin.from("integration_logs").insert({
      workspace_id: workspaceId,
      user_id: ownerId,
      integration: "ai",
      level: "error",
      message: messageText,
    });
    try {
      await sendSilenceFallback({conn,workspaceId,ownerId,conversationId:conversation.id,adId:attributedAdId,phone,wamid:message.id,
        reason:`Error al responder: ${messageText.slice(0, 300)}`, queue:false});
    } catch (fallbackError) {
      console.error("[BOT SKY] No se pudo enviar respuesta de respaldo", fallbackError);
    }
  }
}

function cleanOrderText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

type PriceOption = { id: string; label: string; quantity: number; price: number; sort_order: number };

/** Respeta la política del vendedor sin inventar promociones ni pisar selecciones. */
export function applySellerFirstOffer(
  order: Awaited<ReturnType<typeof generateAiReply>>["order"],
  productId: string | null,
  products: AiContextProducts,
  training: import("@/lib/ai.server").AiContext["training"],
  history: {role:"user"|"assistant";content:string}[] = [],
) {
  if (!order || !productId || !sellerUsesFirstOffer({training})) return order;
  const product=products.find(p=>p.id===productId);
  const options=[...(product?.product_prices??[])].filter(o=>o.price>0).sort((a,b)=>a.sort_order-b.sort_order);
  if (!options.length || order.product_price_id || order.price_option_label || order.quantity || order.promo_quantity) return order;
  // Una capacidad/modelo indicado por el comprador no se sustituye silenciosamente.
  const words=history.filter(h=>h.role==="user").slice(-12).map(h=>normalizeIntentText(h.content)).join(" ");
  const hasDistinctModel=options.some(o=>/\b\d+(?:[.,]\d+)?\s*(?:litros?|lts?|ml|kg|cm|mm)\b/.test(normalizeIntentText(o.label)));
  if(hasDistinctModel) return order;
  if(options.some(o=>normalizeIntentText(o.label).split(" ").some(token=>token.length>3&&words.includes(token)&&/\d/.test(token))))return order;
  const first=options[0];
  return {...order,product_price_id:first.id,price_option_label:first.label,quantity:first.quantity,promo_quantity:1};
}



function matchSelectedOption(
  order: Awaited<ReturnType<typeof generateAiReply>>["order"],
  options: PriceOption[],
  history: { role: "user" | "assistant"; content: string }[] = [],
): PriceOption | null {
  if (!order || options.length === 0) return null;
  if (options.length === 1) return options[0];
  // Si Gemini señaló una opción exacta del catálogo, usarla antes que
  // inferencias desde mensajes viejos de esta conversación.
  const exactId = cleanOrderText(order.product_price_id);
  if (exactId) return options.find((o) => o.id === exactId) ?? null;
  // Si el cliente dijo explícitamente una presentación, esa elección manda.
  // No interpretar un número sin unidad ("5") como cinco litros.
  const customerTurns = history.filter((h) => h.role === "user").slice(-12).reverse();
  for (const turn of customerTurns) {
    const message = normalizeIntentText(turn.content);
    if (/\bno (?:quiero|me interesa|deseo|llevo)\b/.test(message)) continue;
    const hits = options.filter((o) => {
      const label = normalizeIntentText(o.label);
      const token = label.match(/\b\d+(?:[.,]\d+)?\s*(?:litros?|lts?|ml|kg|gramos?|gr|cm|mm)\b/)
        ?? label.match(/\b(?:azul|rojo|negro|blanco|verde|rosa|pequeno|mediano|grande)\b/);
      return Boolean(token && message.includes(token[0]));
    });
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return null;
  }
  const directId = cleanOrderText(order.product_price_id);
  if (directId) return options.find((o) => o.id === directId) ?? null;
  const requestedLabel = normalizeIntentText(cleanOrderText(order.price_option_label));
  if (requestedLabel) {
    const matched = options.filter((o) => normalizeIntentText(o.label) === requestedLabel);
    if (matched.length === 1) return matched[0];
  }
  return null;
}

export function isUnambiguousPriceSelection(
  order: Awaited<ReturnType<typeof generateAiReply>>["order"],
  productId: string | null,
  products: AiContextProducts,
  history: { role: "user" | "assistant"; content: string }[] = [],
): boolean {
  if (!order || !productId) return false;
  const product = products.find((p) => p.id === productId);
  if (!product) return false;
  const options = product.product_prices ?? [];
  return options.length === 0 || matchSelectedOption(order, options, history) !== null;
}

export function isOrderReady(
  order: Awaited<ReturnType<typeof generateAiReply>>["order"],
  productId: string | null,
  allowLooseName = false,
): order is NonNullable<Awaited<ReturnType<typeof generateAiReply>>["order"]> {
  if (!order || !productId) return false;

  const customerName = cleanOrderText(order.customer_name);
  const city = cleanOrderText(order.city);
  const paymentMethod = cleanOrderText(order.payment_method);
  const quantity = Number(order.quantity);

  /*
   * La dirección es opcional para contraentrega y transportadora.
   * El pedido puede crearse con producto, nombre, ciudad, forma de pago y
   * cantidad válidos. Si existe una dirección, igualmente se guarda.
   */
  return Boolean(
    (allowLooseName ? isAcceptableManualName(customerName) : isValidCustomerName(customerName)) &&
      city &&
      /^(?:contraentrega|anticipado|transferencia|deposito|depósito|giro)$/i.test(paymentMethod) &&
      (!order.street || isValidDeliveryAddress(order.street)) &&
      Number.isFinite(quantity) &&
      quantity > 0,
  );
}

async function logOrderIssue(args: {
  workspaceId: string;
  ownerId: string;
  message: string;
}) {
  console.error("[Pedidos]", args.message);

  const { error } = await supabaseAdmin.from("integration_logs").insert({
    workspace_id: args.workspaceId,
    user_id: args.ownerId,
    integration: "orders",
    level: "error",
    message: args.message.slice(0, 2000),
  });

  if (error) {
    console.error("[Pedidos] No se pudo guardar integration_logs", {
      error: error.message,
    });
  }
}

export async function createOrderFromAi(args: {
  workspaceId: string;
  ownerId: string;
  conversationId: string;
  contactId: string;
  phone: string;
  adId: string | null;
  productId: string | null;
  sourceMessageId: string;
  order: NonNullable<Awaited<ReturnType<typeof generateAiReply>>["order"]>;
  cartLines?: Array<{ optionId: string; quantity: number }>;
  multiProductLines?: MultiProductLine[];
  /** Importe documental de comprobantes únicos y compatibles (no pago acreditado). */
  documentedReceiptTotal?: number | null;
  /** Día u horario de entrega que dijo el cliente («a partir del miércoles, de 7 a 13 hs»). */
  deliveryNotes?: string | null;
  /** Registro manual desde Inbox: la cédula de encomienda se pide después, no frena el registro. */
  allowMissingRecipientCi?: boolean;
  /** Registro manual desde Inbox: el vendedor revisó el chat; el nombre no bloquea. */
  allowLooseName?: boolean;
  /** Entrenamiento ACTIVO del workspace para validar requisitos por modalidad. */
  training?: AiContext["training"];
  products: {
    id: string;
    name: string;
    sku: string | null;
    price: number;
    promo_price: number | null;
    product_prices?: {
      id: string;
      label: string;
      quantity: number;
      price: number;
      sort_order: number;
    }[];
  }[];
}) {
  /*
   * Cada compra se identifica por el mensaje de WhatsApp que terminó de
   * confirmar el pedido. El número generado es determinista: si Meta reenvía
   * exactamente el mismo webhook, recuperamos el mismo pedido; si el cliente
   * realiza otra compra en otro mensaje, se crea una orden nueva aunque se
   * reutilicen el contacto y la conversación.
   */
  // «José Vicente González 3753769»: nombre y cédula juntos → se separan.
  {
    const glued = String(args.order.customer_name ?? "").trim().match(/^(.*\p{L})[\s,.:;-]*(?:c\.?\s?i\.?|c[eé]dula)?[\s:.-]*(\d[\d.]{4,11})$/iu);
    if (glued) {
      args.order.customer_name = glued[1].replace(/[\s,.:;-]*(?:c\.?\s?i\.?|c[eé]dula)$/i, "").trim();
      const ci = glued[2].replace(/\D/g, "");
      if (!args.order.recipient_ci && isValidRecipientCi(ci)) args.order.recipient_ci = ci;
    }
    // «Gregoria Barrios C I»: la cédula ya se separó y quedó la sigla suelta al final.
    if (args.order.customer_name)
      args.order.customer_name = normalizeCustomerName(args.order.customer_name).replace(/[\s,.:;-]+(?:c\.?\s*i\.?|c[eé]dula|nro\.?|n[°º])\s*$/iu, "").trim();
  }
  // Última barrera: ninguna ruta de creación puede saltarse estas verificaciones.
  const orderIsEncomienda=Boolean(args.training && isEncomiendaAdvanceOrder(args.training,args.order.city,args.order.departamento,args.order.payment_method));
  // Para encomienda no se lee ni se valida el domicilio de entrega.
  const orderForValidation = orderIsEncomienda ? {...args.order, street: undefined} : args.order;
  if (!isOrderReady(orderForValidation, args.productId, Boolean(args.allowLooseName)) ||
      (!orderIsEncomienda && args.order.street && !isValidDeliveryAddress(args.order.street))) {
    throw new Error("Pedido incompleto: nombre, ciudad, cantidad o pago inválidos. No se registró la venta.");
  }
  if (!(args.allowLooseName ? isAcceptableManualName(args.order.customer_name) : isValidCustomerName(args.order.customer_name))) throw new Error("Nombre y apellido del destinatario inválidos: pedido no registrado.");
  if (orderIsEncomienda && args.training && sellerRequiresEncomiendaCi(args.training) && !args.allowMissingRecipientCi &&
      !isValidRecipientCi(args.order.recipient_ci)) throw new Error("Cédula del destinatario pendiente: pedido no registrado.");
  const sourceMessageId = cleanOrderText(args.sourceMessageId);

  if (!sourceMessageId) {
    const error = new Error(
      "No se puede crear el pedido porque falta el ID del mensaje de origen",
    );

    await logOrderIssue({
      workspaceId: args.workspaceId,
      ownerId: args.ownerId,
      message: `${error.message}. Conversación: ${args.conversationId}.`,
    });

    throw error;
  }

  const orderKeyBytes = new TextEncoder().encode(
    `${args.workspaceId}:${sourceMessageId}`,
  );
  const orderKeyHash = await crypto.subtle.digest("SHA-256", orderKeyBytes);
  const orderKey = Array.from(new Uint8Array(orderKeyHash))
    .slice(0, 10)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  const orderNumber = `BS-${orderKey}`;

  const { data: existingOrder, error: existingOrderError } = await supabaseAdmin
    .from("orders")
    .select("id, order_number, ad_id, total")
    .eq("workspace_id", args.workspaceId)
    .eq("order_number", orderNumber)
    .maybeSingle();

  if (existingOrderError) {
    await logOrderIssue({
      workspaceId: args.workspaceId,
      ownerId: args.ownerId,
      message:
        `No se pudo comprobar si el mensaje ya había creado un pedido. ` +
        `${existingOrderError.message} | ` +
        `${existingOrderError.details ?? ""} | ` +
        `${existingOrderError.hint ?? ""} | ` +
        `${existingOrderError.code ?? ""}`,
    });

    throw existingOrderError;
  }

  if (existingOrder) {
    /*
     * Reintento del mismo webhook: repara conversation_id, pero NUNCA pisa un
     * ad_id ya guardado. El anuncio del pedido es un snapshot histórico.
     */
    const { error: repairExistingOrderError } = await supabaseAdmin
      .from("orders")
      .update({
        conversation_id: args.conversationId,
        ad_id: existingOrder.ad_id ?? args.adId,
      })
      .eq("id", existingOrder.id)
      .eq("workspace_id", args.workspaceId);

    if (repairExistingOrderError) {
      console.error("[Pedidos] No se pudo reparar la atribución del pedido existente", {
        orderId: existingOrder.id,
        conversationId: args.conversationId,
        error: repairExistingOrderError.message,
      });
    }

    console.info("[Pedidos] Mensaje de venta ya procesado", {
      conversationId: args.conversationId,
      sourceMessageId,
      orderId: existingOrder.id,
      orderNumber: existingOrder.order_number,
      adId: existingOrder.ad_id ?? args.adId,
    });

    return { ...existingOrder, already_registered: true };
  }


  let product =
    args.products.find((candidate) => candidate.id === args.productId) ?? null;

  if (!product || !args.productId) {
    const error = new Error(
      "No se puede crear el pedido porque no hay un producto válido detectado",
    );

    await logOrderIssue({
      workspaceId: args.workspaceId,
      ownerId: args.ownerId,
      message:
        `${error.message}. Conversación: ${args.conversationId}. ` +
        `productId recibido: ${args.productId ?? "null"}.`,
    });

    throw error;
  }

  /*
   * Los precios reales se guardan en product_prices.
   * Cada opción contiene:
   * - quantity: cantidad incluida en la presentación.
   * - price: precio TOTAL de esa presentación.
   *
   * Ejemplo:
   * 2 unidades -> 250000
   *
   * En orders guardamos:
   * - quantity = 2
   * - price = 125000 (precio unitario calculado)
   * - total = 250000
   */

  const { data: recentCustomerMessages } = await supabaseAdmin
    .from("messages")
    .select("body")
    .eq("workspace_id", args.workspaceId)
    .eq("conversation_id", args.conversationId)
    .eq("direction", "inbound")
    .order("created_at", { ascending: false })
    .limit(24);
  const selectionHistory = (recentCustomerMessages ?? []).reverse().map((row) => ({
    role: "user" as const,
    content: String(row.body ?? ""),
  }));

  // FACTUAL CATALOG RECONCILIATION. The most recent product actually
  // presented on WhatsApp wins over a stale conversation.product_id or model
  // guess. Correct the product and price option BEFORE calculating the total.
  // The order still must satisfy all normal payment/coverage/name validation.
  if (!args.multiProductLines?.length && args.productId) {
    let {data:sourceMessage,error:sourceError}=await supabaseAdmin.from("messages")
      .select("created_at").eq("workspace_id",args.workspaceId)
      .eq("conversation_id",args.conversationId).eq("wamid",args.sourceMessageId)
      .maybeSingle();
    if(sourceError)throw sourceError;
    // Manual Inbox flows may pass an internal message UUID instead of a wamid.
    // In that case the content is still validated by the normal product/option gates.
    if(!sourceMessage?.created_at) {
      const {data:manualSource}=await supabaseAdmin.from("messages")
        .select("created_at").eq("workspace_id",args.workspaceId)
        .eq("conversation_id",args.conversationId).eq("id",args.sourceMessageId).maybeSingle();
      if(manualSource?.created_at)sourceMessage=manualSource;
    }
    if(!sourceMessage?.created_at)throw new Error("Mensaje de confirmación no verificable; pedido pendiente.");
    const until=new Date(sourceMessage.created_at);
    const since=new Date(until.getTime()-48*60*60*1000).toISOString();
    const {data:lastCatalog,error:catalogError}=await supabaseAdmin.from("messages")
      .select("catalog_product_id,created_at")
      .eq("workspace_id",args.workspaceId).eq("conversation_id",args.conversationId)
      .eq("direction","outbound").not("catalog_product_id","is",null)
      .gte("created_at",since).lte("created_at",until.toISOString())
      .order("created_at",{ascending:false}).limit(1).maybeSingle();
    if(catalogError)throw catalogError;
    if(lastCatalog?.catalog_product_id && lastCatalog.catalog_product_id!==args.productId) {
      const corrected= args.products.find(p=>p.id===lastCatalog.catalog_product_id);
      if(!corrected)throw new Error("Producto presentado no pertenece al catálogo activo; no se puede registrar.");
      const {data:cycleMessages,error:cycleError}=await supabaseAdmin.from("messages")
        .select("body").eq("workspace_id",args.workspaceId)
        .eq("conversation_id",args.conversationId).eq("direction","inbound")
        .gte("created_at",lastCatalog.created_at).lte("created_at",until.toISOString())
        .order("created_at",{ascending:true}).limit(40);
      if(cycleError)throw cycleError;
      const customerTexts=(cycleMessages??[]).map(m=>String(m.body??"").toLowerCase().normalize("NFD").replace(/[\\u0300-\\u036f]/g,""));
      const choices=(corrected.product_prices??[]).filter(o=>Number(o.price)>0&&Number(o.quantity)>0);
      const explicitChoices=customerTexts.flatMap(msg=>{
        const amounts=[...msg.matchAll(/\b(?:gs\.?\s*)?(\d{1,3}(?:[.,]\d{3})+|\d{2,6})\s*(?:gs|guaranies|mil)?\b/g)]
          .filter(m=>/\b(?:gs|guaranies|mil|precio|sale|cuesta|total)\b/.test(msg))
          .map(m=>Number(m[1].replace(/[.,]/g,"")));
        const quantities=[...msg.matchAll(/\b(\d{1,2})\s*(?:unidad(?:es)?|plumeros?|piezas?|cajas?|pares?|combos?|packs?)\b/g)]
          .map(m=>Number(m[1]));
        const fromAmount=choices.filter(o=>amounts.includes(Number(o.price)));
        const fromQuantity=choices.filter(o=>quantities.includes(Number(o.quantity)));
        return fromAmount.length===1?fromAmount:fromQuantity.length===1?fromQuantity:[];
      });
      const chosen=explicitChoices.length?explicitChoices[explicitChoices.length-1]
        : choices.length===1?choices[0]:null;
      if(!chosen){
        const why=`Producto de última presentación: ${corrected.name}. Falta identificar sin ambigüedad la presentación/cantidad seleccionada por el cliente.`;
        await logOrderIssue({workspaceId:args.workspaceId,ownerId:args.ownerId,message:why});
        throw new Error(why);
      }
      const previousName=product?.name??"producto anterior";
      args.productId=corrected.id;
      product=corrected;
      args.cartLines=undefined;
      args.order.product_price_id=chosen.id;
      args.order.price_option_label=chosen.label;
      // A bundle option is a single commercial package (3 plumeros at 129000),
      // NOT three independent purchases at the unit price.
      args.order.quantity=Number(chosen.quantity);
      args.order.promo_quantity=1;
      console.info("[BOT_SKY_PRODUCT_AUTO_RECONCILED]",JSON.stringify({
        conversationId:args.conversationId,from:previousName,to:corrected.name,
        option:chosen.label,quantity:chosen.quantity,price:chosen.price,
      }));
    }
  }

  // Barrera anti-duplicado: el mismo cliente con el mismo producto ya tiene un pedido de las
  // últimas 72 h (caso real MEGA TODO: la venta se reabrió y se cargó dos veces en el E-commerce).
  if (args.productId) {
    const phoneDigits = String(args.phone ?? "").replace(/\D/g, "").slice(-9);
    const since = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
    // Se busca directo por ESTE chat o ESTE teléfono (antes se miraban solo los 10 pedidos más
    // nuevos del producto: con un producto que vende mucho, el pedido del cliente quedaba afuera).
    const phoneFilter = phoneDigits.length === 9 ? `,phone.like.%${phoneDigits}` : "";
    const { data: recentSame } = await supabaseAdmin.from("orders")
      .select("id, order_number, ad_id, total, status, conversation_id, phone")
      .eq("workspace_id", args.workspaceId).eq("product_id", args.productId).gte("created_at", since)
      .or(`conversation_id.eq.${args.conversationId}${phoneFilter}`)
      .order("created_at", { ascending: false }).limit(20);
    const dup = (recentSame ?? []).find((o: any) =>
      !/cancel|anul|elimin|devuel|rechaz/i.test(String(o.status ?? "")) &&
      (o.conversation_id === args.conversationId || (phoneDigits.length === 9 && String(o.phone ?? "").replace(/\D/g, "").endsWith(phoneDigits))));
    if (dup) {
      console.warn("[BOT_SKY_DUPLICATE_ORDER_BLOCKED]", JSON.stringify({ conversationId: args.conversationId, existing: dup.order_number }));
      return { ...dup, already_registered: true, duplicate_recent: true } as any;
    }
  }

  const parsedPromoCount = Number(args.order.promo_quantity ?? 1);
  if (!Number.isSafeInteger(parsedPromoCount) || parsedPromoCount < 1 || parsedPromoCount > 25) {
    throw new Error("Cantidad de promociones inválida");
  }
  const promoCount = parsedPromoCount;
  const parsedRequestedQuantity = Number(args.order.quantity);
  const requestedQuantity =
    Number.isFinite(parsedRequestedQuantity) &&
    parsedRequestedQuantity > 0
      ? Math.floor(parsedRequestedQuantity)
      : 1;


  const priceOptions = [...(product.product_prices ?? [])]
    .map((option) => ({
      id: option.id,
      label: cleanOrderText(option.label),
      quantity: Math.max(1, Math.floor(Number(option.quantity) || 1)),
      price: Number(option.price),
      sort_order: Number(option.sort_order) || 0,
    }))
    .filter(
      (option) =>
        option.label &&
        Number.isFinite(option.quantity) &&
        option.quantity > 0 &&
        Number.isFinite(option.price) &&
        option.price > 0,
    )
    .sort((a, b) => a.sort_order - b.sort_order);

  // El carrito se valida contra las opciones REALES del producto, nunca contra texto de IA.
  const cartLines = args.cartLines?.length ? args.cartLines : null;
  const multiCart = args.multiProductLines?.length ? resolveCartPricing(args.multiProductLines,args.products) : null;
  if(args.multiProductLines?.length && !multiCart) throw new Error("Pedido de varios productos incompleto: revisar cada artículo");
  const cartResolved = cartLines?.map(line=>{
    const option=priceOptions.find(o=>o.id===line.optionId);
    if(!option||!Number.isSafeInteger(line.quantity)||line.quantity<1||line.quantity>25||option.quantity!==1){
      throw new Error('Carrito de variantes inválido: un asesor debe revisar el pedido');
    }
    return {...line,label:option.label,price:option.price};
  }) ?? null;
  if(cartResolved && (cartResolved.length<2||new Set(cartResolved.map(x=>x.optionId)).size!==cartResolved.length)){
    throw new Error('Carrito multivariante incompleto o con artículos repetidos');
  }
  const selectedPrice = matchSelectedOption(args.order, priceOptions, selectionHistory);
  if (priceOptions.length > 0 && !selectedPrice && !cartResolved && !multiCart) {
    throw new Error(`No se puede cerrar pedido: falta seleccionar una variante válida de ${product.name}`);
  }

  /*
   * Compatibilidad con productos antiguos:
   * si todavía no tienen product_prices, se usan las columnas heredadas.
   */
  const legacyRegularPrice = Number(product.price);
  const legacyPromoPrice =
    product.promo_price === null || product.promo_price === undefined
      ? null
      : Number(product.promo_price);

  const legacyUnitPrice =
    legacyPromoPrice !== null &&
    Number.isFinite(legacyPromoPrice) &&
    legacyPromoPrice > 0
      ? legacyPromoPrice
      : legacyRegularPrice;

  let quantity: number;
  let unitPrice: number;
  let total: number;
  let selectedPriceLabel: string | null = null;

  if (multiCart?.length) {
    quantity=multiCart.reduce((sum,line)=>sum+line.quantity,0);
    total=multiCart.reduce((sum,line)=>sum+line.total,0);
    unitPrice=total/quantity;
    selectedPriceLabel="Varios productos";
  } else if (cartResolved) {
    quantity=cartResolved.reduce((sum,c)=>sum+c.quantity,0);
    total=cartResolved.reduce((sum,c)=>sum+c.quantity*c.price,0);
    unitPrice=total/quantity;
    selectedPriceLabel='Múltiples presentaciones';
  } else if (selectedPrice) {
    // Una presentación es un paquete comercial. Puede adquirirse varias veces.
    // El total SIEMPRE sale del precio verificado en product_prices.
    const unitsPerPack = selectedPrice.quantity;
    if (promoCount > 1) {
      const expectedUnits = unitsPerPack * promoCount;
      if (requestedQuantity !== expectedUnits) {
        throw new Error(`Promociones incompatibles: ${promoCount} x ${unitsPerPack} exige ${expectedUnits} unidades, recibidas ${requestedQuantity}`);
      }
      quantity = expectedUnits;
      total = selectedPrice.price * promoCount;
      unitPrice = total / quantity;
    } else if (unitsPerPack === 1) {
      quantity = requestedQuantity;
      total = selectedPrice.price * requestedQuantity;
      unitPrice = selectedPrice.price;
    } else {
      // «1» con una promo de varias unidades (2x1, 3x2…) es UNA promoción:
      // el cliente eligió el paquete, no una unidad suelta.
      if (requestedQuantity !== unitsPerPack && requestedQuantity !== 1) {
        throw new Error(`Cantidad ${requestedQuantity} incompatible con la promoción ${selectedPrice.label} (${unitsPerPack} unidades)`);
      }
      quantity = unitsPerPack;
      total = selectedPrice.price;
      unitPrice = total / quantity;
    }
    selectedPriceLabel = promoCount > 1 ? `${promoCount} x ${selectedPrice.label}` : selectedPrice.label;
  } else if (
    Number.isFinite(legacyUnitPrice) &&
    legacyUnitPrice > 0
  ) {
    quantity = requestedQuantity;
    unitPrice = legacyUnitPrice;
    total = unitPrice * quantity;
  } else {
    const error = new Error(
      `El producto "${product.name}" no tiene opciones de precio válidas`,
    );

    await logOrderIssue({
      workspaceId: args.workspaceId,
      ownerId: args.ownerId,
      message:
        `${error.message}. Conversación: ${args.conversationId}. ` +
        `Producto: ${product.id}. ` +
        `product_prices=${JSON.stringify(product.product_prices ?? [])}. ` +
        `price=${String(product.price)}. ` +
        `promo_price=${String(product.promo_price)}.`,
    });

    throw error;
  }

  if (
    !Number.isFinite(quantity) ||
    quantity <= 0 ||
    !Number.isFinite(unitPrice) ||
    unitPrice <= 0 ||
    !Number.isFinite(total) ||
    total <= 0
  ) {
    const error = new Error(
      `El producto "${product.name}" produjo un cálculo de precio inválido`,
    );

    await logOrderIssue({
      workspaceId: args.workspaceId,
      ownerId: args.ownerId,
      message:
        `${error.message}. Conversación: ${args.conversationId}. ` +
        `Producto: ${product.id}. ` +
        `Cantidad: ${quantity}. Precio unitario: ${unitPrice}. Total: ${total}.`,
    });

    throw error;
  }

  // Costo de envío de la ciudad (pestaña Zonas de cobertura o entrenamiento):
  // se SUMA al total del pedido; los artículos siguen valiendo solo el producto.
  const productsTotal = total;
  // Envío: el de la ciudad si tiene; si no, el delivery de la opción elegida (nunca los dos).
  // Descuento: % del producto si en una ciudad con pago al recibir paga antes por transferencia.
  const charges = orderCharges({
    products: args.products, productId: product.id,
    optionIds: cartResolved?.length ? cartResolved.map(line => line.optionId) : [selectedPrice?.id],
    city: String(args.order.city ?? ""), department: String(args.order.departamento ?? ""), training: args.training ?? [],
    payByTransfer: /transfer/i.test(String(args.order.payment_method ?? "")), productsTotal,
  });
  const shippingFee = charges.shippingFee;
  const discount = charges.discount;
  total = productsTotal + shippingFee - discount;
  // Verificación definitiva contra el total calculado para el INSERT (no
  // contra un estimado de la IA). El excedente solo existe si ambos importes
  // son coherentes y el comprobante es documentalmente compatible.
  if (args.documentedReceiptTotal !== undefined && args.documentedReceiptTotal !== null &&
      /anticip|transfer|deposit|giro/i.test(args.order.payment_method ?? "")) {
    if (!Number.isSafeInteger(args.documentedReceiptTotal) ||
        Number(args.documentedReceiptTotal) < total) {
      throw new Error("El comprobante documentado no cubre el total definitivo del pedido; no se registra la venta.");
    }
  }

  const customerName = cleanOrderText(args.order.customer_name) || "Cliente";

  const city = cleanOrderText(args.order.city);
  // Asunción (y sus variantes de la planilla) se guarda como departamento Central.
  const departamento = resolveDepartamento(
    cleanOrderText(args.order.departamento),
    cleanOrderText(args.order.city),
  ) || null;
  const district = cleanOrderText(args.order.district) || null;
  // «Disculpa, Solar Guaraní 1165…»: sin la cortesía del principio.
  const street = orderIsEncomienda ? "" : cleanOrderText(args.order.street)
    .replace(/^(?:(?:disculp[ae]|perd[oó]n|hola|buenas(?:\s+(?:tardes|noches))?|buen\s+d[ií]a|s[ií]|ok|okey|dale|gracias|mi\s+direcci[oó]n\s+es|la\s+direcci[oó]n\s+es|es)[\s,.:;!-]+)+/i, "").trim();
  const baseObservations =
    cleanOrderText(args.order.observations) || null;

  const observations = [
    shippingFee > 0 ? `ENVÍO: ${shippingFee.toLocaleString("es-PY")} Gs.${charges.cityFee > 0 ? "" : " (delivery del producto)"} (productos ${productsTotal.toLocaleString("es-PY")} Gs. + envío${discount ? ` − descuento ${discount.toLocaleString("es-PY")} Gs.` : ""} = total ${total.toLocaleString("es-PY")} Gs.)` : null,
    discount > 0 ? `DESCUENTO ${charges.discountPct}% POR PAGO ANTICIPADO: −${discount.toLocaleString("es-PY")} Gs. (precio de lista ${productsTotal.toLocaleString("es-PY")} Gs.)` : null,
    // Guardar la CI de encomienda en la columna existente; no imprimirla en logs.
    orderIsEncomienda && isValidRecipientCi(args.order.recipient_ci)
      ? `C.I. destinatario encomienda: ${String(args.order.recipient_ci).replace(/\D/g,"")}` : null,
    baseObservations,
    cleanOrderText(args.deliveryNotes) ? `ENTREGA: ${cleanOrderText(args.deliveryNotes)}` : null,
    // Conservar la diferencia en el pedido para revisión del vendedor.
    // Esto NO crea un saldo bancariamente acreditado ni autoriza su consumo.
    Number.isSafeInteger(args.documentedReceiptTotal) &&
      Number(args.documentedReceiptTotal) > total &&
      /anticip|transfer|deposit|giro/i.test(args.order.payment_method ?? "")
      ? `SALDO A FAVOR DOCUMENTAL PENDIENTE DE ACREDITACION BANCARIA: ${(Number(args.documentedReceiptTotal) - total).toLocaleString('es-PY')} Gs.; comprobante ${(Number(args.documentedReceiptTotal)).toLocaleString('es-PY')} Gs.; total ${total.toLocaleString('es-PY')} Gs.; habilitar para futuras compras SOLO despues de validar acreditacion, sin duplicar el credito.` : null,
    multiCart?.length
      ? `PRODUCTOS DEL PEDIDO: ${multiCart.map(line=>`${line.quantity} x ${line.title} (${line.total.toLocaleString("es-PY")} Gs.)`).join(" + ")}. TOTAL: ${total.toLocaleString("es-PY")} Gs.`
      : cartResolved
      ? `MULTIVARIANTE (MISMO PRODUCTO): ${cartResolved.map(c=>`${c.quantity} x ${c.label} (${c.price.toLocaleString('es-PY')} Gs. c/u)`).join(' + ')}. TOTAL: ${total.toLocaleString('es-PY')} Gs.`
      : selectedPriceLabel ? `Variante seleccionada: ${selectedPriceLabel}` : null,
  ]
    .filter(Boolean)
    .join(" | ") || null;

  const paymentMethod = cleanOrderText(args.order.payment_method);

  /*
   * Snapshot del SKU vigente del producto al momento de crear el pedido.
   * Si el SKU cambia después en products, el pedido histórico conserva
   * el SKU con el que se realizó la venta.
   */
  // El pedido mixto NO representa un SKU único: bloquear exportación automática
  // para evitar que la plataforma de destino cargue la presentación equivocada.
  const productSku = multiCart?.length || cartResolved ? null : (cleanOrderText(product.sku) || null);

  /*
   * El ad_id llega como snapshot desde el mensaje que está cerrando la venta.
   * No volvemos a leer conversations.ad_id aquí porque otro referral concurrente
   * podría cambiarlo y atribuir la venta al anuncio equivocado.
   */

  const orderPayload = {
    workspace_id: args.workspaceId,
    user_id: args.ownerId,
    conversation_id: args.conversationId,
    ad_id: args.adId,
    contact_id: args.contactId,
    order_number: orderNumber,
    customer_name: customerName,
    phone: args.phone,
    city,
    departamento,
    district,
    street,
    observations,
    payment_method: paymentMethod,
    product_id: args.productId,
    product_title: multiCart?.length ? multiCart.map(line=>line.title).join(" + ") : product.name,
    sku: productSku,
    quantity,
    price: unitPrice,
    total,
    // La base valida: suma de artículos + costo de envío − descuento = total.
    shipping_fee: shippingFee,
    discount,
    status: "nuevo" as const,
    payment_status: "pendiente" as const,
  };

  // Every new order, even single-product, has an atomic and complete line snapshot.
  const itemRows = multiCart?.length
    ? multiCart.map(line=>({
        product_id:line.productId,title:line.title,
        sku:cleanOrderText(args.products.find(p=>p.id===line.productId)?.sku)||null,
        quantity:line.quantity,price:line.price,
      }))
    : cartResolved?.length
      ? cartResolved.map(line=>({
          product_id:product.id,title:`${product.name} — ${line.label}`,
          sku:productSku,quantity:line.quantity,price:line.price,
        }))
      : [{product_id:product.id,title:product.name,sku:productSku,quantity,price:unitPrice}];
  if(Math.abs(itemRows.reduce((sum,line)=>sum+line.quantity*line.price,0)-productsTotal)>0.01)
    throw new Error("Los artículos no coinciden con el total del pedido; no se registra la venta");
  // Freno: «El de 79.000» leído como 79 unidades. Una cantidad igual a los miles de un
  // precio del catálogo es casi seguro un precio mal leído: no se registra sola.
  const catalogThousands=new Set(args.products.flatMap(p=>[p.price,...((p as any).product_prices??[]).map((o:any)=>o.price)])
    .map(v=>Math.floor(Number(v)/1000)).filter(v=>v>=10));
  if(itemRows.some(line=>line.quantity>=10 && catalogThousands.has(line.quantity)))
    throw new Error(`Cantidad sospechosa (${itemRows.map(l=>l.quantity).join("+")} unidades coincide con un precio): revisar el chat antes de registrar`);
  const { data: registration, error } = await (supabaseAdmin as any)
    .rpc("bot_sky_register_order_with_items", { p_order: orderPayload,p_items:itemRows });
  const created = registration?.order
    ? { ...registration.order, already_registered: registration.already_registered === true }
    : null;

  if (error || !created) {
    const issue = error ?? { message:"Registro sin respuesta de base de datos", details:"", hint:"", code:"" };
    await logOrderIssue({
      workspaceId: args.workspaceId,
      ownerId: args.ownerId,
      message:
        `No se pudo crear el pedido. ` +
        `Mensaje: ${issue.message}. ` +
        `Detalles: ${issue.details ?? "-"}. ` +
        `Sugerencia: ${issue.hint ?? "-"}. ` +
        `Código: ${issue.code ?? "-"}. ` +
        `Pedido: ${orderNumber}; workspace: ${args.workspaceId}; conversación: ${args.conversationId}`,
    });

    throw issue;
  }
  if (created.already_registered) {
    console.warn("[BOT_SKY_ORDER_DEDUPED]", JSON.stringify({conversationId: args.conversationId, orderNumber: created.order_number}));
    return created;
  }
  // «Ventas a Meta»: avisar la compra (solo si el vendedor lo activó). Nunca frena el pedido.
  {
    const { reportWhatsAppPurchase } = await import("@/lib/meta-capi.server");
    await reportWhatsAppPurchase({ workspaceId: args.workspaceId, orderId: created.id, conversationId: args.conversationId,
      total: Number(created.total) || total, phone: args.phone });
  }

  const { error: conversationError } = await supabaseAdmin
    .from("conversations")
    .update({
      sale_closed: true,
      status: "vendida",
      product_id: args.productId,
    })
    .eq("id", args.conversationId);

  if (conversationError) {
    await logOrderIssue({
      workspaceId: args.workspaceId,
      ownerId: args.ownerId,
      message:
        `El pedido ${created.order_number} fue creado, pero no se pudo ` +
        `marcar la conversación como vendida. ${conversationError.message}`,
    });
  }

  const { error: notificationError } = await supabaseAdmin
    .from("notifications")
    .insert({
      workspace_id: args.workspaceId,
      user_id: args.ownerId,
      type: "venta",
      title: `Nueva venta ${created.order_number}`,
      body: `${created.customer_name} · ${formatGs(created.total)}`,
      link: "/pedidos",
      audience: "user",
    });

  if (notificationError) {
    console.error("[Pedidos] Error creando notificación", {
      orderNumber: created.order_number,
      error: notificationError.message,
    });
  }

  /*
   * Actualiza los datos básicos del contacto para que también aparezcan
   * correctamente en Inbox y Contactos.
   */
  const contactUpdate: {
    name?: string;
    city?: string;
  } = {};

  if (customerName && customerName !== "Cliente") {
    contactUpdate.name = customerName;
  }

  if (city) {
    contactUpdate.city = city;
  }

  if (Object.keys(contactUpdate).length > 0) {
    const { error: contactError } = await supabaseAdmin
      .from("contacts")
      .update(contactUpdate)
      .eq("id", args.contactId)
      .eq("workspace_id", args.workspaceId);

    if (contactError) {
      console.error("[Pedidos] Error actualizando contacto", {
        contactId: args.contactId,
        error: contactError.message,
      });
    }
  }

  let settings: {apps_script_url?: string|null}|null = null;
  try {
    const {data: fetchedSettings, error: settingsError} = await supabaseAdmin
      .from("user_settings")
      .select("apps_script_url")
      .eq("workspace_id", args.workspaceId)
      .maybeSingle();
    if (settingsError) throw settingsError;
    settings = fetchedSettings;
  } catch (settingsError) {
    console.error("[Pedidos] No se pudo consultar Apps Script; el pedido YA está registrado", {
      orderId: created.id,
      error: settingsError instanceof Error ? settingsError.message : String(settingsError),
    });
  }

  if (settings?.apps_script_url) {
    try {
      const response = await fetch(settings.apps_script_url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          order_number: created.order_number,
          customer_name: customerName,
          phone: args.phone,
          city,
          departamento,
          district,
          street,
          product_id: args.productId,
          product: product.name,
          sku: productSku,
          price_option: selectedPriceLabel,
          quantity,
          unit_price: unitPrice,
          total,
          payment_method: paymentMethod,
          observations,
        }),
      });

      if (!response.ok) {
        throw new Error(
          `Apps Script respondió ${response.status}: ` +
            `${(await response.text()).slice(0, 500)}`,
        );
      }

      await supabaseAdmin.from("integration_logs").insert({
        workspace_id: args.workspaceId,
        user_id: args.ownerId,
        integration: "apps_script",
        level: "info",
        message: `Pedido ${created.order_number} enviado a Google Sheets`,
      });
    } catch (error) {
      await supabaseAdmin.from("integration_logs").insert({
        workspace_id: args.workspaceId,
        user_id: args.ownerId,
        integration: "apps_script",
        level: "error",
        message:
          error instanceof Error
            ? error.message
            : "Error enviando a Apps Script",
      });
    }
  }

  console.info("[Pedidos] Pedido creado correctamente", {
    id: created.id,
    orderNumber: created.order_number,
    conversationId: args.conversationId,
    adId: args.adId,
    workspaceId: args.workspaceId,
  });

  return created;
}

type CatalogKeywordResult = {
  productId: string;
  /** true = el catálogo/copy fue enviado en ESTE turno. */
  sent: boolean;
};

function normalizeForDuplicateCheck(value: string) {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSimilarity(a: string, b: string) {
  const aTokens = new Set(normalizeForDuplicateCheck(a).split(" ").filter(Boolean));
  const bTokens = new Set(normalizeForDuplicateCheck(b).split(" ").filter(Boolean));

  if (aTokens.size === 0 || bTokens.size === 0) return 0;

  let intersection = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) intersection += 1;
  }

  return intersection / Math.min(aTokens.size, bTokens.size);
}

function looksLikeRepeatedCatalogCopy(
  reply: string,
  history: { role: "user" | "assistant"; content: string }[],
) {
  const normalizedReply = normalizeForDuplicateCheck(reply);

  // Las respuestas breves no se consideran repetición de un copy comercial.
  if (normalizedReply.length < 180) return false;

  const previousLongAssistantMessages = history
    .filter((message) => message.role === "assistant")
    .map((message) => message.content)
    .filter((content) => normalizeForDuplicateCheck(content).length >= 180)
    .slice(-6);

  return previousLongAssistantMessages.some((previous) => {
    const normalizedPrevious = normalizeForDuplicateCheck(previous);

    if (normalizedReply === normalizedPrevious) return true;
    if (normalizedReply.includes(normalizedPrevious)) return true;
    if (normalizedPrevious.includes(normalizedReply)) return true;

    return tokenSimilarity(reply, previous) >= 0.72;
  });
}

function isGreetingOrInitialInquiry(value: string) {
  const normalized = normalizeIntentText(value);

  const patterns = [
    "hola",
    "buen dia",
    "buenas",
    "buenas tardes",
    "buenas noches",
    "informacion",
    "info",
    "precio",
    "cuanto cuesta",
    "cuanto sale",
    "disponible",
    "quiero informacion",
  ];

  return patterns.some((pattern) => normalized.includes(pattern));
}

type AiContextProducts = Awaited<
  ReturnType<typeof buildWorkspaceAiContext>
>["products"];

function buildSafeAiReply(args: {
  reply: string;
  history: { role: "user" | "assistant"; content: string }[];
  products: AiContextProducts;
  productId: string | null;
  lastCustomerMessage: string;
}) {
  const cleanReply = args.reply.trim();

  if (!cleanReply) {
    throw new Error("La IA devolvió una respuesta vacía; no se enviará texto comercial fijo.");
  }

  // Los importes de opciones se toman del catálogo, jamás de redondeos de la IA.
  const product = args.products.find(p => p.id === args.productId);
  const catalogPrices = (product?.product_prices ?? []).map(o=>Math.round(Number(o.price)))
    .filter(n=>Number.isSafeInteger(n) && n>0);
  const correctedReply = cleanReply.replace(/(?:Gs\.?\s*|₲\s*)(\d[\d.,]{3,})/gi,(full,digits:string)=>{
    const parsed=Number(digits.replace(/[^0-9]/g,""));
    const near=catalogPrices.filter(p=>Math.abs(p-parsed)===1);
    if(near.length!==1) return full;
    return full.replace(digits,near[0].toLocaleString("es-PY"));
  });
  // Nunca reemplazar la respuesta de la IA por ofertas/preguntas programadas.
  // La corrección mínima de un guaraní de diferencia conserva el precio del catálogo.
  return correctedReply;
}

/**
 * Contrato de precios: una consulta de precio se responde con las opciones
 * verificadas de product_prices, aunque el modelo o el entrenamiento mencionen
 * un importe distinto. Solo afecta el texto de respuestas comerciales; NO
 * modifica el carrito, la modalidad de pago ni el proceso de registro del pedido.
 *
 * Es una validación de salida: también actúa cuando una consulta informativa
 * omite la conciliación del checkout (`bypassSale`).
 */
function enforceVerifiedCatalogPriceReply(args: {
  reply: string;
  customerText: string;
  productId: string | null;
  products: AiContextProducts;
  selectedOptionId?: string | null;
}): string {
  const question = normalizeIntentText(args.customerText);
  if (!/\b(?:precio|precios|cuanto cuesta|cuanto sale|cuanto vale|cuanto me sale|a cuanto|valor|costo)\b/.test(question)) {
    return args.reply;
  }

  const product = args.products.find(p => p.id === args.productId);
  if (!product) return args.reply;
  const options = [...(product.product_prices ?? [])]
    .filter(option => Number.isFinite(Number(option.price)) && Number(option.price) > 0)
    .sort((a, b) => a.sort_order - b.sort_order);
  // No crear precios para productos sin una presentación confirmada.
  if (!options.length) return args.reply;

  const officialPrices = new Set(options.map(option => Math.round(Number(option.price))));
  const amounts = new Set<number>();
  // Montos con moneda antes o después, con y sin separador de miles.
  const currencyBefore = /(?:₲|Gs\.?|guaran[ií]es?)\s*([0-9][0-9., ]{3,})/gi;
  const currencyAfter = /\b([0-9][0-9., ]{3,})\s*(?:Gs\.?|guaran[ií]es?)\b/gi;
  const numericPrice = /\b(?:precio|cuesta|sale|vale)\s*(?:de|es|a|:)?\s*([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]{5,7})\b/gi;
  for (const expression of [currencyBefore, currencyAfter, numericPrice]) {
    for (const match of args.reply.matchAll(expression)) {
      const amount = Number(match[1].replace(/\D/g, ""));
      if (Number.isSafeInteger(amount) && amount > 0) amounts.add(amount);
    }
  }

  // Si el cliente pidió precios y el modelo omitió los importes o inventó
  // uno ajeno al producto, reemplazar por los datos actuales del catálogo.
  // Nunca "adivinar" cuál opción eligió el comprador.
  const wrongAmount = [...amounts].some(amount => !officialPrices.has(amount));
  if (!wrongAmount && amounts.size > 0) return args.reply;

  const priceLines = options.map(option =>
    `• *${option.label}* — Gs. ${Math.round(Number(option.price)).toLocaleString("es-PY")}`,
  ).join("\n");
  const chosen = options.find(option => option.id === args.selectedOptionId);
  // Mantener la siguiente pregunta comercial de la IA cuando la presentación
  // ya esté seleccionada; si hay variantes sin elegir, pedir esa elección.
  const questionFromAi = [...args.reply.matchAll(/¿[^?\n]{3,180}\?/g)]
    .map(match => match[0]).at(-1);
  const nextQuestion = options.length > 1 && !chosen
    ? "¿Cuál opción te interesa? 😊"
    : questionFromAi ?? "¿Querés que sigamos con tu pedido? 😊";
  console.warn("[BOT_SKY_PRICE_OUTPUT_GUARD] Respuesta ajustada al precio verificado", {
    productId: product.id,
    reason: wrongAmount ? "incorrect_amount" : "missing_price",
  });
  return `💰 *Precios disponibles: *\n${priceLines}\n\n${nextQuestion}`;
}

/**
 * Detecta palabras clave del catálogo en el mensaje del cliente y envía
 * la plantilla del producto (multimedia + copy) una sola vez por conversación.
 * Devuelve el producto detectado e indica si se envió en este turno.
 */
/**
 * Texto con las palabras clave del producto del anuncio, para que el catálogo lo identifique
 * cuando el cliente no lo nombra. 1) anuncio vinculado a un producto; 2) palabras clave del
 * catálogo en el título o copy del anuncio (un solo producto) → se vincula solo el anuncio.
 */
/** Copia la imagen del anuncio a product-media (pública, no vence). Reutiliza la copia si ya existe. */
async function persistAdImage(workspaceId: string, adId: string, url: string): Promise<string> {
  const safeAd = adId.replace(/[^0-9A-Za-z_-]/g, "");
  const path = `${workspaceId}/ads/${safeAd}.jpg`;
  const { data: pub } = supabaseAdmin.storage.from("product-media").getPublicUrl(path);
  const { data: existing } = await (supabaseAdmin as any).from("ads").select("media_url").eq("workspace_id", workspaceId).eq("ad_id", adId).maybeSingle();
  if (existing?.media_url === pub.publicUrl) return pub.publicUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return url;
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength < 500 || bytes.byteLength > 8 * 1024 * 1024) return url;
    const { error } = await supabaseAdmin.storage.from("product-media")
      .upload(path, new Uint8Array(bytes), { contentType: res.headers.get("content-type") || "image/jpeg", upsert: true });
    if (error) return url;
    await (supabaseAdmin as any).from("ads").update({ media_url: pub.publicUrl, media_type: "image" })
      .eq("workspace_id", workspaceId).eq("ad_id", adId);
    return pub.publicUrl;
  } finally {
    clearTimeout(timer);
  }
}

/** Describe la imagen del anuncio con IA (para saber de qué producto es cuando el texto no alcanza). */
async function describeAdImage(workspaceId: string, url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return "";
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength < 500 || bytes.byteLength > 6 * 1024 * 1024) return "";
    const { describeImage, toBase64 } = await import("@/lib/media-ai.server");
    return String(await describeImage(toBase64(bytes), res.headers.get("content-type") || "image/jpeg", workspaceId) ?? "").slice(0, 600);
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function productHintFromAd(workspaceId: string, ownerId: string, adId: string, referral: ReferralData, imageText = ""): Promise<string> {
  try {
    const keywordsOf = async (productId: string) => {
      const { data } = await supabaseAdmin.from("product_keywords").select("keyword")
        .eq("workspace_id", workspaceId).eq("product_id", productId).limit(20);
      return ((data ?? []) as Array<{ keyword: string | null }>).map(r => String(r.keyword ?? "").trim()).filter(Boolean)
        .sort((a, b) => b.length - a.length)[0] ?? "";
    };
    const { data: ad } = await (supabaseAdmin as any).from("ads").select("product_id,body")
      .eq("workspace_id", workspaceId).eq("ad_id", adId).maybeSingle();
    if (ad?.product_id) {
      if (referral.adBody && !ad.body)
        await (supabaseAdmin as any).from("ads").update({ body: referral.adBody }).eq("workspace_id", workspaceId).eq("ad_id", adId);
      return await keywordsOf(ad.product_id);
    }
    let adText = [referral.adName, referral.adBody].filter(Boolean).join("\n");
    if (!adText) {
      const { data: convo } = await (supabaseAdmin as any).from("conversations").select("ad_name,ad_body")
        .eq("workspace_id", workspaceId).eq("ad_id", adId).not("ad_body", "is", null).limit(1).maybeSingle();
      adText = [convo?.ad_name, convo?.ad_body].filter(Boolean).join("\n");
    }
    if (imageText) adText = [adText, imageText].filter(Boolean).join("\n");
    // Sin texto del anuncio: se mira la imagen del anuncio.
    if (!adText.trim() && !imageText && referral.mediaUrl && referral.mediaType === "image") {
      const seen = await describeAdImage(workspaceId, referral.mediaUrl);
      return seen ? await productHintFromAd(workspaceId, ownerId, adId, referral, seen) : "";
    }
    if (!adText.trim()) return "";
    const norm = (v: string) => v.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[*_~]/g, " ");
    const hay = norm(adText);
    const { data: rows } = await supabaseAdmin.from("product_keywords")
      .select("keyword, product_id, products!inner(is_active, name)").eq("workspace_id", workspaceId);
    // Puntaje por producto: largo de las palabras clave que aparecen en el anuncio, y un bono
    // grande si el NOMBRE del producto aparece («Base Ajustable con Ruedas»). Un copy puede
    // mencionar al pasar palabras de otro producto («heladera», «lavarropas»).
    const wordRe = (k: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}\\p{N}]|$)`, "u");
    const scores = new Map<string, { score: number; keyword: string }>();
    // Una palabra clave que tienen VARIOS productos («cortador» en el cortador de verduras y en el
    // adaptador para taladro) vale menos que una propia («repollo»): se reparte entre ellos.
    const owners = new Map<string, Set<string>>();
    for (const row of (rows ?? []) as unknown as Array<{ keyword: string | null; product_id: string; products: { is_active: boolean } | null }>) {
      if (row.products?.is_active === false) continue;
      const k = norm(String(row.keyword ?? "").trim());
      if (!owners.has(k)) owners.set(k, new Set());
      owners.get(k)!.add(row.product_id);
    }
    const counted = new Set<string>();
    for (const row of (rows ?? []) as unknown as Array<{ keyword: string | null; product_id: string; products: { is_active: boolean; name: string | null } | null }>) {
      if (row.products?.is_active === false) continue;
      const k = norm(String(row.keyword ?? "").trim());
      if (k.length < 4 || !wordRe(k).test(hay)) continue;
      // La misma palabra repetida en el mismo producto cuenta una sola vez.
      if (counted.has(`${row.product_id}|${k}`)) continue;
      counted.add(`${row.product_id}|${k}`);
      const entry = scores.get(row.product_id) ?? { score: 0, keyword: "" };
      entry.score += k.length / Math.max(1, owners.get(k)?.size ?? 1);
      // Palabra que se usa para buscar el catálogo: mejor una PROPIA del producto («repollo») que
      // una compartida («cortador»), que podría traer otro producto.
      const own = (owners.get(k)?.size ?? 1) === 1;
      const prevOwn = entry.keyword ? (owners.get(norm(entry.keyword))?.size ?? 1) === 1 : false;
      if (!entry.keyword || (own && !prevOwn) || (own === prevOwn && k.length > norm(entry.keyword).length)) entry.keyword = String(row.keyword).trim();
      scores.set(row.product_id, entry);
    }
    const named = new Set<string>();
    for (const row of (rows ?? []) as unknown as Array<{ product_id: string; products: { name: string | null } | null }>) {
      const entry = scores.get(row.product_id);
      if (!entry || named.has(row.product_id)) continue;
      const nameWords = norm(String(row.products?.name ?? "")).replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(w => w.length >= 3);
      if (nameWords.length >= 2 && wordRe(nameWords.slice(0, 2).join(" ")).test(hay)) { entry.score += 100; named.add(row.product_id); }
    }
    const ranked = [...scores.entries()].sort((a, b) => b[1].score - a[1].score);
    // Gana solo con ventaja clara (el doble que el segundo); si están parejos, no se adivina.
    if (!ranked.length || (ranked[1] && ranked[0][1].score < ranked[1][1].score * 2)) {
      // El texto no alcanzó: se mira la imagen del anuncio con IA (una sola vez por anuncio, porque
      // si sale bien el anuncio queda vinculado al producto).
      if (!imageText && referral.mediaUrl && referral.mediaType === "image") {
        const seen = await describeAdImage(workspaceId, referral.mediaUrl);
        if (seen) return await productHintFromAd(workspaceId, ownerId, adId, referral, seen);
      }
      return "";
    }
    const [productId, { keyword }] = ranked[0];
    // Vincular el anuncio a ese producto (los próximos chats de este anuncio ya lo traen).
    await (supabaseAdmin as any).from("ads").upsert({
      workspace_id: workspaceId, user_id: ownerId, ad_id: adId, name: referral.adName, product_id: productId,
      media_url: referral.mediaUrl, media_type: referral.mediaType, source_url: referral.adUrl, body: referral.adBody, auto_linked: true,
    }, { onConflict: "workspace_id,ad_id", ignoreDuplicates: true });
    console.info("[BOT_SKY_AD_PRODUCT]", JSON.stringify({ workspaceId, adId, productId }));
    return keyword;
  } catch (error) {
    console.error("[BOT_SKY_AD_PRODUCT] error", error);
    return "";
  }
}

/** Reenvía hasta 4 fotos (o videos si los pide) del producto, sin repetir el copy de venta. */
async function sendProductPhotos(args: { workspaceId: string; ownerId: string; conversationId: string; adId: string | null;
  conn: Conn; phone: string; productId: string; productName: string; wantVideo?: boolean }): Promise<number> {
  const { data: rows } = await supabaseAdmin.from("product_media").select("url, storage_path, media_type, position")
    .eq("product_id", args.productId).order("position", { ascending: true });
  const all = (rows ?? []).filter(r => /^(?:image|video)/i.test(String(r.media_type ?? "")));
  const videos = all.filter(r => /^video/i.test(String(r.media_type)));
  const pick = (args.wantVideo && videos.length ? videos : all.filter(r => /^image/i.test(String(r.media_type)))).slice(0, 4);
  let sent = 0;
  for (const m of pick.length ? pick : all.slice(0, 4)) {
    let link = typeof m.url === "string" && m.url.trim() ? m.url.trim() : null;
    if (m.storage_path) {
      const { data: signed } = await supabaseAdmin.storage.from("product-media").createSignedUrl(m.storage_path, 60 * 60 * 24 * 7);
      if (signed?.signedUrl) link = signed.signedUrl;
    }
    if (!link) continue;
    const type = /^video/i.test(String(m.media_type)) ? "video" as const : "image" as const;
    try {
      const { sendWhatsAppMedia: sendMedia } = await import("@/lib/whatsapp.server");
      const wamid = await sendMedia(args.conn, args.phone, link, type, undefined);
      sent += 1;
      await supabaseAdmin.from("messages").insert({ workspace_id: args.workspaceId, user_id: args.ownerId, conversation_id: args.conversationId,
        ad_id: args.adId, direction: "outbound", sender: "ai", response_origin: "code", body: `[${type}] ${args.productName}`,
        media_url: link, media_type: type, status: "sent", wamid } as any);
    } catch (error) {
      console.error("[BOT_SKY_PHOTO_RESEND]", String(error).slice(0, 200));
    }
  }
  return sent;
}

/** «(ahorrás Gs. 19.000)»: cuánto ahorra el cliente con una opción de varias unidades frente a comprar de a 1. */
function savingsNote(options: Array<{ label: string; price: number | string; quantity?: number | null; delivery_fee?: number | null }>, o: { label: string; price: number | string; quantity?: number | null; delivery_fee?: number | null }): string {
  const qtyOf = (x: { label: string; quantity?: number | null }) => Math.max(1, Number(x.quantity) || Number(String(x.label).match(/\d+/)?.[0]) || 1);
  const unit = options.find(x => qtyOf(x) === 1 && Number(x.price) > 0);
  const q = qtyOf(o);
  if (!unit || q <= 1) return "";
  const saved = Math.round((Number(unit.price) + (Number(unit.delivery_fee) || 0)) * q - (Number(o.price) + (Number(o.delivery_fee) || 0)));
  return saved >= 1000 ? ` _(ahorrás Gs. ${saved.toLocaleString("es-PY")})_` : "";
}

async function sendCatalogByKeyword(args: {
  workspaceId: string;
  ownerId: string;
  conversationId: string;
  adId: string | null;
  conn: Conn;
  phone: string;
  text: string;
  cityFirst?: boolean;
  identifyOnly?: boolean;
  emergency?: boolean;
  /** Producto que ya se está vendiendo en el chat (para no cambiarlo por una palabra suelta). */
  currentProductId?: string | null;
}): Promise<CatalogKeywordResult | null> {
  const raw = (args.text ?? "").toLowerCase().trim();
  if (!raw) return null;

  const normalize = (value: string) =>
    value
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim();

  const haystack = normalize(raw);

  const { data: keywords, error: keywordsError } = await supabaseAdmin
    .from("product_keywords")
    .select(
      "keyword, product_id, products!inner(id, name, price, promo_price, sales_copy, description, is_active, discovery_question)",
    )
    .eq("workspace_id", args.workspaceId);

  if (keywordsError) {
    console.error("[Catálogo] Error leyendo palabras clave", {
      workspaceId: args.workspaceId,
      error: keywordsError.message,
    });
    return null;
  }

  if (!keywords?.length) return null;

  type Row = (typeof keywords)[number] & {
    products: {
      id: string;
      name: string;
      sales_copy: string | null;
      description: string | null;
      is_active: boolean;
    } | null;
  };

  let match: Row | null = null;

  // Puntaje por producto: palabras clave que aparecen (peso 1) + palabras del NOMBRE del producto
  // (peso 0,75), aceptando plural y palabras pegadas («cuchilloque»). Caso real MEGA TODO: «el
  // cuchillo que tiene mango de madera…» mandaba la cera RoyalBee porque «madera» era su palabra clave.
  const tokens = haystack.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const STOP = new Set(["con", "para", "de", "del", "la", "el", "los", "las", "pro", "unidad", "unidades", "multifuncion", "multiuso"]);
  // Devuelve el largo de la coincidencia (0 = no aparece). El plural vale como el singular.
  const nameHit = (word: string) => tokens.some(t => t === word || (word.length >= 5 && t.startsWith(word) && t.length - word.length <= 4))
    ? word.replace(/s$/, "").length
    : tokens.some(t => (word.endsWith("s") && t === word.slice(0, -1)) || (t.endsWith("s") && t.slice(0, -1) === word)) ? word.replace(/s$/, "").length : 0;
  const scores = new Map<string, { row: Row; score: number; kw: number }>();
  const countedKeywords = new Set<string>();
  for (const row of keywords as Row[]) {
    if (!row.products || row.products.is_active === false) {
      continue;
    }

    const keyword = normalize(row.keyword ?? "");
    if (!keyword) continue;

    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const expression = new RegExp(
      `(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`,
      "u",
    );

    const entry = scores.get(row.products.id) ?? { row, score: 0, kw: 0 };
    const seenKey = `${row.products.id}|${keyword}`;
    if (!countedKeywords.has(seenKey) && expression.test(haystack)) {
      countedKeywords.add(seenKey);
      entry.score += keyword.length;
      if (keyword.length > entry.kw) { entry.kw = keyword.length; entry.row = row; }
    }
    scores.set(row.products.id, entry);
  }
  for (const entry of scores.values()) {
    const words = [...new Set(normalize(String(entry.row.products?.name ?? "")).split(/[^\p{L}\p{N}]+/u)
      .filter(w => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)))];
    for (const w of words) entry.score += nameHit(w) * 0.75;
  }
  const ranked = [...scores.values()].filter(e => e.score > 0).sort((a, b) => b.score - a.score || b.kw - a.kw);
  // Empate sin ninguna palabra clave que desempate: no se adivina (la IA pregunta cuál).
  // Solo por nombre (sin palabra clave) hace falta una coincidencia fuerte («cuchillo»), no «panel».
  if (ranked.length && !(ranked[1] && ranked[0].score === ranked[1].score && ranked[0].kw === ranked[1].kw) &&
      (ranked[0].kw > 0 || ranked[0].score >= 6)) {
    match = ranked[0].row;
  }
  // Ya hay un producto en la charla: solo se cambia a OTRO si el cliente lo NOMBRA («quiero el
  // cepillo»), no por una palabra de característica («¿qué batería usa?» preguntando por la
  // cámara cambiaba al cepillo, que tenía «bateria» como palabra clave). «No quiero el cepillo»
  // tampoco cuenta.
  if (match?.products && args.currentProductId && match.products.id !== args.currentProductId) {
    const nameWords = [...new Set(normalize(String(match.products.name ?? "")).split(/[^\p{L}\p{N}]+/u)
      .filter(w => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)))];
    const hitWords = nameWords.filter(w => nameHit(w) > 0);
    const negated = nameWords.some(w => new RegExp(`\\bno\\s+(?:quiero|me\\s+interesa|necesito|busco)\\s+(?:el|la|los|las|un|una)?\\s*${w}`).test(haystack));
    // La palabra también describe el producto ACTUAL (su nombre o su anuncio): el cliente habla del
    // mismo producto. Caso real MEGA TODO: «el cortador de verduras» con el Cuchillo Pelador (cuyo
    // anuncio dice «Cortador Multifuncional de Verduras») pasaba al Adaptador Cortador para Taladro.
    let describesCurrent = false;
    if (hitWords.length && !negated) {
      const { data: current } = await supabaseAdmin.from("products").select("name, sales_copy")
        .eq("workspace_id", args.workspaceId).eq("id", args.currentProductId).maybeSingle();
      const currentText = normalize(`${current?.name ?? ""} ${current?.sales_copy ?? ""}`);
      const currentTokens = new Set(currentText.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
      describesCurrent = hitWords.every(w => currentTokens.has(w) || currentTokens.has(`${w}s`) || currentTokens.has(w.replace(/s$/, "")));
    }
    if (!hitWords.length || negated || describesCurrent) match = null;
  }

  if (!match?.products) return null;

  const productId = match.products.id;
  if (args.identifyOnly) return { productId, sent: false };

  const { data: alreadySent } = await supabaseAdmin
    .from("messages")
    .select("id")
    .eq("workspace_id", args.workspaceId)
    .eq("conversation_id", args.conversationId)
    .eq("direction", "outbound")
    .eq("catalog_product_id", productId)
    .limit(1)
    .maybeSingle();

  if (alreadySent) {
    return { productId, sent: false };
  }

  const baseCopy =
    match.products.sales_copy?.trim() ||
    `${match.products.name}
${match.products.description ?? ""}`.trim();
  const { data: rawOptions } = await supabaseAdmin.from("product_prices")
    .select("label, quantity, price, sort_order, delivery_fee")
    .eq("workspace_id", args.workspaceId)
    .eq("product_id", productId)
    .order("sort_order", { ascending: true });
  const options = (rawOptions ?? []).filter((o) => o.label && Number(o.price) > 0);
  const normalizedCopy = normalizeIntentText(baseCopy);
  const missingNames = options.filter((o) => {
    const normalizedLabel = normalizeIntentText(o.label);
    const measure = normalizedLabel.match(/\b\d+(?:[.,]\d+)?\s*(?:litros?|lts?|ml|kg|gramos?|gr|cm|mm)\b/);
    return !normalizedCopy.includes(normalizedLabel) && !(measure && normalizedCopy.includes(measure[0]));
  });
  // Nunca presentar opciones solo como "1 unidad" si las etiquetas son capacidades.
  const variantLines = options.length > 1 && missingNames.length > 0
    ? `\n\n💥 *Opciones disponibles:*\n${options.map((o) => `• *${o.label}* — ${formatGs(Number(o.price))}`).join("\n")}`
    : "";
  void variantLines;
  // Los precios se envían aparte, 5 segundos después del copy + imagen.
  const copy = baseCopy;
  const pricesMessage = options.length
    ? `💰 *Precios disponibles:*\n${options.map((o) => `• *${o.label}* — Gs. ${Math.round(Number(o.price)).toLocaleString("es-PY")}${Number((o as { delivery_fee?: number | null }).delivery_fee) > 0 ? ` + delivery Gs. ${Math.round(Number((o as { delivery_fee?: number | null }).delivery_fee)).toLocaleString("es-PY")}` : options.some(x => Number((x as { delivery_fee?: number | null }).delivery_fee) > 0) ? " (envío gratis)" : ""}${savingsNote(options as any, o as any)}`).join("\n")}${args.emergency ? "" : `\n\n${String((match.products as { discovery_question?: string | null }).discovery_question ?? "").trim() || "¿Cuál te interesa? 😊"}`}`
    : null;

  const { sendWhatsAppMedia: sendWhatsAppMediaNow } = await import("@/lib/whatsapp.server");
  const sendWhatsAppMedia = async (...mediaArgs: Parameters<typeof sendWhatsAppMediaNow>) => {
    await waitConfiguredReplyDelay();
    return sendWhatsAppMediaNow(...mediaArgs);
  };

  const { data: mediaRows, error: mediaError } = await supabaseAdmin
    .from("product_media")
    .select("url, storage_path, media_type, position")
    .eq("product_id", productId)
    .order("position", { ascending: true });

  if (mediaError) {
    console.error("[Catálogo] Error leyendo multimedia", {
      productId,
      error: mediaError.message,
    });
  }

  let copySentAsCaption = false;
  let copySent = false;
  let sentMediaCount = 0;

  for (const media of (mediaRows ?? []).slice(0, 8)) {
    let link =
      typeof media.url === "string" && media.url.trim()
        ? media.url.trim()
        : null;

    if (media.storage_path) {
      const { data: signed, error: signedError } = await supabaseAdmin.storage
        .from("product-media")
        .createSignedUrl(media.storage_path, 60 * 60 * 24 * 7);

      if (signedError) {
        console.error("[Catálogo] Error creando URL firmada", {
          productId,
          storagePath: media.storage_path,
          error: signedError.message,
        });
      }

      if (signed?.signedUrl) {
        link = signed.signedUrl;
      }
    }

    if (!link) continue;

    const rawType = String(media.media_type ?? "").toLowerCase();

    const type: "image" | "video" | "audio" | "document" = rawType.startsWith(
      "image",
    )
      ? "image"
      : rawType.startsWith("video")
        ? "video"
        : rawType.startsWith("audio")
          ? "audio"
          : "document";

    const caption =
      !copySentAsCaption && copy.length <= 1024 && (type === "image" || type === "video")
        ? copy
        : undefined;

    try {
      const wamid = await sendWhatsAppMedia(
        args.conn,
        args.phone,
        link,
        type,
        caption,
      );

      sentMediaCount += 1;

      if (caption) {
        copySentAsCaption = true;
        copySent = true;
      }

      const { error: insertError } = await supabaseAdmin
        .from("messages")
        .insert({
          workspace_id: args.workspaceId,
          user_id: args.ownerId,
          conversation_id: args.conversationId,
          ad_id: args.adId,
          direction: "outbound",
          sender: "ai",
          response_origin: "code",
          body: caption || `[${type}] ${match.products.name}`,
          media_url: link,
          media_type: type,
          status: "sent",
          wamid,
          catalog_product_id: caption ? productId : null,
        });

      if (insertError) {
        console.error("[Catálogo] Error guardando multimedia", {
          productId,
          error: insertError.message,
        });
      }
    } catch (error) {
      console.error("[Catálogo] Meta rechazó el archivo", {
        productId,
        type,
        link,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (!copySentAsCaption) {
    try {
      const wamid = await sendWhatsAppText(args.conn, args.phone, copy);
      copySent = true;

      const { error: copyError } = await supabaseAdmin.from("messages").insert({
        workspace_id: args.workspaceId,
        user_id: args.ownerId,
        conversation_id: args.conversationId,
        ad_id: args.adId,
        direction: "outbound",
        sender: "ai",
        response_origin: "code",
        body: copy,
        catalog_product_id: productId,
        status: "sent",
        wamid,
      });

      if (copyError) {
        console.error("[Catálogo] Error guardando copy", {
          productId,
          error: copyError.message,
        });
      }
    } catch (error) {
      console.error("[Catálogo] Error enviando copy", {
        productId,
        error: error instanceof Error ? error.message : String(error),
      });

      if (sentMediaCount === 0) {
        return null;
      }
    }
  }

  let lastMessage = copy;
  if (pricesMessage && (copySent || sentMediaCount > 0)) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    try {
      const wamid = await sendWhatsAppText(args.conn, args.phone, pricesMessage);
      lastMessage = pricesMessage;
      const { error: pricesError } = await supabaseAdmin.from("messages").insert({
        workspace_id: args.workspaceId, user_id: args.ownerId,
        conversation_id: args.conversationId, ad_id: args.adId,
        direction: "outbound", sender: "ai", response_origin: "code",
        body: pricesMessage, status: "sent", wamid,
      });
      if (pricesError) console.error("[Catálogo] Error guardando precios", { productId, error: pricesError.message });
    } catch (error) {
      console.error("[Catálogo] Error enviando precios", {
        productId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await supabaseAdmin
    .from("conversations")
    .update({
      product_id: productId,
      last_message: lastMessage,
      last_message_at: new Date().toISOString(),
    })
    .eq("id", args.conversationId);

  return { productId, sent: copySent || sentMediaCount > 0 };
}


/** true si dos números difieren en un solo dígito (uno de más, de menos o cambiado). */
function oneDigitApart(a: string, b: string): boolean {
  if (!a || !b || a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** Respuestas de espera que el bot nunca cumple (no hay trabajo posterior). */
/** La respuesta da por hecho un envío («te avisaremos cuando el pedido esté en camino», «te lo enviamos hoy»). */
function promisesShipment(text: string): boolean {
  // Sin pedido registrado, nunca afirmar que está registrado, programado o con fecha de entrega
  // (caso real: «Tu encomienda fue registrada y está programada para mañana» sin pedido).
  if (/\b(?:pedido|encomienda|env[ií]o|compra)\s+(?:ya\s+)?(?:fue|est[aá]|ha\s+sido|qued[oó])\s+(?:registrad[oa]|confirmad[oa]|programad[oa]|agendad[oa]|despachad[oa]|enviad[oa]|listo\s+para\s+ser\s+(?:entregad|enviad)[oa])\b/i.test(text) ||
      /\bprogramad[oa]\s+para\s+(?:ser\s+)?(?:entregad[oa]|enviad[oa]|la\s+entrega|entrega)\b/i.test(text) ||
      /\b(?:ser[aá]|va\s+a\s+ser)\s+(?:enviad[oa]|entregad[oa]|despachad[oa])\s+(?:hoy|ma[ñn]ana)\b/i.test(text) ||
      /\b(?:llegar[aá]|te\s+llega|le\s+llega)\s+(?:hoy|ma[ñn]ana)\b/i.test(text) ||
      /\brecibir[aá]s\s+(?:el|tu)\s+(?:paquete|pedido)\b/i.test(text) ||
      /\bentrega\s+se\s+(?:realizar[aá]|har[aá]|efectuar[aá]|coordinar[aá])\s+(?:hoy|ma[ñn]ana|el\s+\w+)\b/i.test(text) ||
      /\b(?:pedido|compra|encomienda)\s+(?:ya\s+)?(?:est[aá]|sigue)\s+en\s+(?:proceso|preparaci[oó]n|camino)\b/i.test(text) ||
      /\bse\s+(?:entregar[aá]|enviar[aá]|despachar[aá])\s+(?:hoy|ma[ñn]ana|el\s+\w+)\b/i.test(text) ||
      /\blisto\s+para\s+(?:ser\s+)?(?:entregad|enviad|despachad|procesad|registrad)[oa]\b/i.test(text) ||
      /\b(?:est[aá]|va)\s+siendo\s+(?:registrad|procesad|preparad|enviad)[oa]\b|\bvamos\s+a\s+proceder\s+con\s+el\s+registro\b|\btengo\s+todos\s+los\s+datos\s+(?:para|de)\s+tu\s+pedido\b/i.test(text)) return true;
  return /\b(?:te|le)\s+avis(?:aremos|amos|o)\s+cuando\s+(?:el|tu|su)\s+pedido\b|\b(?:tu|el|su)\s+pedido\s+(?:ya\s+)?(?:est[aá]|va|sale|sali[oó])\s+(?:en\s+camino|hoy|ma[ñn]ana)\b|\bte\s+lo\s+(?:enviamos|mandamos|llevamos)\s+(?:hoy|ma[ñn]ana)\b/i.test(text);
}

/** «Nuestro delivery no llega hasta esa ciudad»: veredicto de cobertura (o negación de envío). */
function deniesCityNotGiven(text: string): boolean {
  // «Solo hacemos entregas en Asunción» con la ciudad del cliente sin saber: restricción inventada.
  if (/\b[Ss]olo\s+(?:hacemos|realizamos|tenemos|hay|llegamos|enviamos|entregamos|contamos\s+con)\s+(?:(?:entregas?|env[ií]os?|delivery|cobertura)\s+)?(?:en|a|para|dentro\s+de)\s+\p{Lu}/u.test(text)) return true;
  return /\b(?:no\s+(?:llega|llegamos|llegan)\s+(?:hasta|a)\s+(?:esa|tu|su)\s+(?:ciudad|zona|localidad)|(?:esa|tu|su)\s+(?:ciudad|zona|localidad)\s+(?:est[aá]|queda)\s+fuera|fuera\s+del?\s+(?:[aá]rea|zona)\s+de\s+cobertura)\b/i.test(text) || deniesShipping(text);
}

/** La respuesta niega el envío («no realizamos envíos a Reducto», «no llegamos a…»). */
function deniesShipping(text: string): boolean {
  // «Concepción no está en esa lista», «solo hacemos envíos a las ciudades de contraentrega…».
  if (/\bno\s+(?:est[aá]|figura|aparece|se\s+encuentra|entra)\s+(?:en|dentro\s+de)\s+(?:esa|esta|la|nuestra)\s+(?:lista|cobertura|zona)\b/i.test(text) ||
      /\bsolo\s+(?:hacemos|realizamos|tenemos|enviamos)\s+(?:env[ií]os?\s+)?(?:a|en|para)\s+(?:las?|los)\s+(?:ciudades|zonas|lugares)\b/i.test(text)) return true;
  return /\bno\s+(?:realizamos|hacemos|tenemos|contamos\s+con|ofrecemos|disponemos\s+de)\s+(?:env[ií]os?|cobertura|delivery|entregas?)\b|\bno\s+(?:enviamos|llegamos|despachamos|entregamos|cubrimos)\b|\b(?:fuera\s+de|sin)\s+(?:nuestra\s+)?cobertura\b|\bno\s+(?:est[aá]|se\s+encuentra)\s+(?:dentro\s+de\s+)?(?:nuestra|la)\s+(?:zona|cobertura)/i.test(text);
}
const WAITING_REPLY_RE = /\b(?:un momento|un momentito|aguard[aá]|esper[aá] (?:un|unos)|voy a verificar|vamos a verificar|proceder[eé]? a verificar|verificaremos|te aviso|le avisaremos|estoy guardando|estoy verificando|estoy revisando|necesito verificar|debo verificar|tengo que verificar|antes de continuar con tu pedido|proceder[eé]? a validar|voy a validar|vamos a validar|estoy validando|validar[eé] la informaci[oó]n|en breve te confirmo|te confirmo en breve|ahora (?:reviso|verifico|revisar[eé]|verificar[eé]))\b/i;

function stripWaitingSentences(text: string): string {
  return text.split(/(?<=[.!?\n])\s*/).filter(part => !WAITING_REPLY_RE.test(part)).join(" ")
    .replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/** aiCompose que jamás deja una respuesta de espera: reintenta y, si insiste, la depura. */
async function composeWithoutWaiting(ctx: Parameters<typeof generateAiReply>[0], goal: string): Promise<string> {
  let text = await aiCompose(ctx, goal);
  if (text && WAITING_REPLY_RE.test(text) && !/[?¿]/.test(text))
    text = await aiCompose(ctx, `${goal} PROHIBIDO escribir «un momento», «voy a verificar» o «te aviso»: la revisión YA se hizo; respondé con el resultado y el siguiente paso.`) ?? text;
  if (text && WAITING_REPLY_RE.test(text)) text = stripWaitingSentences(text);
  return text ?? "";
}

/** true si el cliente envió otro mensaje DESPUÉS de este (ráfaga): responde el último. */
async function newerInboundExists(workspaceId: string, conversationId: string, wamid: string): Promise<boolean> {
  try {
    const { data: current } = await supabaseAdmin.from("messages").select("created_at")
      .eq("workspace_id", workspaceId).eq("wamid", wamid).maybeSingle();
    if (!current?.created_at) return false;
    const { data: newer } = await supabaseAdmin.from("messages").select("id")
      .eq("workspace_id", workspaceId).eq("conversation_id", conversationId)
      .eq("direction", "inbound").gt("created_at", current.created_at).limit(1);
    return Boolean(newer?.length);
  } catch {
    return false;
  }
}

/**
 * TODA respuesta al cliente la redacta la IA con el entrenamiento del vendedor.
 * `goal` describe QUÉ comunicar (hechos verificados por el sistema y el
 * siguiente dato a pedir); la IA decide CÓMO decirlo con el estilo de la tienda.
 * Si la IA no responde devuelve null: el llamador NO envía texto fijo.
 */
/** La IA pide reenviar o completar un comprobante (sirve para detectar contradicciones). */
const RECEIPT_RESEND_RE=/(complemento|comprobante\s+de\s+la\s+diferencia|comprobante\s+adicional|por\s+(?:esa|la)\s+diferencia|faltan?\s+gs|nuevamente|reenvi|monto\s+sea\s+el\s+correcto|otro\s+comprobante|comprobante\s+(?:correcto|v[aá]lido|con\s+el\s+monto)|monto\s+exacto|env[ií]a(?:r)?me\s+(?:el|un)\s+comprobante|pero\s+el\s+monto\s+es)/i;

async function aiCompose(ctx: Parameters<typeof generateAiReply>[0], goal: string): Promise<string | null> {
  if (!goal.trim()) return null;
  try {
    const { reply } = await generateAiReplyWithRetry({
      ...ctx,
      systemInstruction: ctx.systemInstruction +
        `\nOBJETIVO OBLIGATORIO DE ESTA RESPUESTA (hechos verificados por el sistema): ${goal}\n` +
        "Redactalo vos con el tono, estilo y reglas del entrenamiento de este vendedor. Si el último mensaje del cliente trae una consulta, duda u objeción, RESPONDELA PRIMERO y después cumplí el objetivo. " +
        "No copies este objetivo literal, no agregues datos no verificados, no inventes número de pedido ni confirmes un pedido no registrado.",
    });
    const text = String(reply ?? "").trim();
    return text || null;
  } catch (error) {
    console.error("[BOT_SKY_AI_COMPOSE]", error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * El extractor dio el cierre por completo pero el INSERT no procedió (monto,
 * variante o cobertura sin verificar). En lugar de un texto fijo, la IA con el
 * entrenamiento del vendedor explica al cliente qué falta, usando los hechos
 * técnicos del backend. Si la IA no responde, se usa el aviso de respaldo.
 */
async function pendingCheckoutAiReply(args: {
  ctx: Parameters<typeof generateAiReply>[0];
  facts: Record<string, unknown>;
}): Promise<string> {
  // Sin texto fijo: si la IA falla, no se envía nada y el vendedor recibe la alerta.
  const fallback = "";
  try {
    const { reply } = await generateAiReplyWithRetry({
      ...args.ctx,
      systemInstruction: args.ctx.systemInstruction +
        `\nCIERRE PENDIENTE: el backend NO pudo registrar todavía el pedido. Hechos técnicos: ${JSON.stringify(args.facts)}. ` +
        "Respondé al cliente con el entrenamiento de la tienda explicando SOLO lo que falta: si el pago anticipado no cubre el total, indicá la diferencia exacta y pedí el comprobante del complemento; " +
        "si falta elegir variante o cantidad, mostrá las opciones con sus precios reales del catálogo y preguntá cuál prefiere; si el comprobante está en revisión, decí que un asesor lo revisa sin pedir otra transferencia. " +
        "No digas que el pedido está confirmado ni inventes número de pedido.",
    });
    const text = String(reply ?? "").trim();
    if (!text || /pedido\s+(?:confirmado|registrado)/i.test(text)) return fallback;
    return text;
  } catch (error) {
    console.error("[BOT_SKY_PENDING_CHECKOUT_AI]", error instanceof Error ? error.message : String(error));
    return fallback;
  }
}

/* ------------------------------------------------------------------ */
/* NUNCA QUEDARSE CALLADO                                              */
/* ------------------------------------------------------------------ */
// Conservada solo por compatibilidad de importación; NO se envía al cliente.
export const SILENCE_FALLBACK_REPLY = "";

/** Reintenta una vez más (tras 2 s) si todos los proveedores de IA fallaron. */
async function generateAiReplyWithRetry(ctx: Parameters<typeof generateAiReply>[0]) {
  try {
    return await generateAiReply(ctx);
  } catch (firstError) {
    console.warn("[BOT SKY IA] Primer intento falló; reintentando", firstError instanceof Error ? firstError.message : firstError);
    // Credits, authentication and invalid configuration will not recover in 2 seconds.
    // Retrying these failures duplicates the entire prompt and delays customer support.
    const reason = firstError instanceof Error ? firstError.message : String(firstError);
    if (/\b(?:401|402|403|429)\b|(?:insufficient_quota|credit_balance_exhausted|credits? remaining|prepayment credits|gemini_key_unavailable|no(?:\s+)?claves? configuradas)/i.test(reason)) throw firstError;
    await new Promise((r) => setTimeout(r, 2000));
    return await generateAiReply(ctx);
  }
}


type EmergencyMode = "automatico" | "forzado" | "desactivado";
function classifyAiOutage(reason: string): "credit" | "rate_limit" | "auth" | "provider" {
  const message = reason.toLowerCase();
  if (/insufficient[_ ]quota|credit_balance_exhausted|prepayment credits|billing|credit[s]? exhausted|no credits remaining|payment required|quota exceeded.*billing/.test(message)) return "credit";
  if (/rate[_ -]?limit|resource[_ ]exhausted|\b429\b|quota exceeded/.test(message)) return "rate_limit";
  if (/invalid[_ -]?api[_ -]?key|permission denied|unauthorized|\b401\b|\b403\b/.test(message)) return "auth";
  return "provider";
}
async function loadEmergencySettings(workspaceId: string) {
  const {data,error}=await supabaseAdmin.from("ai_settings")
    .select("emergency_mode,emergency_recover_pending,emergency_dry_run,emergency_active_until")
    .eq("workspace_id",workspaceId).maybeSingle();
  if(error) throw error;
  return {mode:(data?.emergency_mode ?? "automatico") as EmergencyMode,
    recover:data?.emergency_recover_pending !== false,
    dryRun:data?.emergency_dry_run===true,
    active:Boolean(data?.emergency_active_until && Date.parse(data.emergency_active_until)>Date.now())};
}
async function sendEmergencyText(args:{
  conn:Conn; workspaceId:string; ownerId:string; conversationId:string;
  adId:string|null; phone:string; text:string;
}) {
  const wamid=await sendWhatsAppText(args.conn,args.phone,args.text);
  const {error}=await supabaseAdmin.from("messages").insert({
    workspace_id:args.workspaceId,user_id:args.ownerId,conversation_id:args.conversationId,
    ad_id:args.adId,direction:"outbound",sender:"ai",response_origin:"code",
    body:args.text,wamid,status:"sent",
  } as any);
  if(error) console.error("[BOT_SKY_EMERGENCY_MESSAGE_SAVE]",error.message);
  await supabaseAdmin.from("conversations").update({
    last_message:args.text,last_message_at:new Date().toISOString(),
  }).eq("workspace_id",args.workspaceId).eq("id",args.conversationId);
}
function emergencyMissingRequirements(st:SaleState, isAdvance:boolean, needsAddress:boolean) {
  const missing:string[]=[];
  if(!st.quantity || st.quantity<1 || !st.optionId) missing.push("🔢 Cantidad o presentación que querés");
  if(!st.cityVerified) missing.push("📍 Ciudad donde querés recibir");
  if(!isValidCustomerName(st.customerName)) missing.push("👤 Nombre y apellido");
  if(!isAdvance && needsAddress && st.cityVerified && !isValidDeliveryAddress(st.street) && !isValidDeliveryAddress(st.locationUrl))
    missing.push("🏠 Dirección con referencia o ubicación de Google Maps");
  return missing;
}
async function runEmergencySale(args:{
  conn:Conn; workspaceId:string; ownerId:string; conversationId:string; contactId?:string|null;
  adId:string|null; phone:string; wamid:string; body:string; mediaPath?:string|null;
  mediaType?:string|null; productId?:string|null; saleClosed?:boolean; force?:boolean;
  dryRun?:boolean;
}):Promise<boolean> {
  if(args.saleClosed) return true; // Nunca reiniciar postventa ni registrar duplicados por código.
  const {data:row}=await supabaseAdmin.from("bot_sale_states").select("state")
    .eq("workspace_id",args.workspaceId).eq("conversation_id",args.conversationId).maybeSingle();
  const previous=(row?.state ?? {}) as SaleState;
  // Una vez recibido el comprobante anticipado, NINGÚN texto puede salir del código.
  const advanceAlreadyPaid=Boolean(previous.emergencyReceiptPending) ||
    (/anticip|transfer|deposit|giro/i.test(String(previous.paymentMethod??"")) &&
      Boolean(previous.receiptPath || previous.receiptDocuments?.length));
  if(advanceAlreadyPaid) return true;
  const ctx=await buildWorkspaceAiContext(supabaseAdmin,args.workspaceId,[],previous.productId??args.productId??null,args.phone,args.conversationId);
  const isDocument=(args.mediaType==="image"||args.mediaType==="document");
  if(isDocument && /anticip|transfer|deposit|giro/i.test(String(previous.paymentMethod??""))) {
    const next={...previous,receiptPath:args.mediaPath??previous.receiptPath??null,
      emergencyReceiptPending:true,awaiting:"receipt"};
    const {error:pendingReceiptError}=await supabaseAdmin.from("bot_sale_states").upsert({
      workspace_id:args.workspaceId,conversation_id:args.conversationId,state:next,
      updated_at:new Date().toISOString(),
    },{onConflict:"workspace_id,conversation_id"});
    if(pendingReceiptError) throw pendingReceiptError;
    if(!args.force) {
      const {error:queueError}=await supabaseAdmin.from("ai_failed_messages").upsert({
        workspace_id:args.workspaceId,user_id:args.ownerId,
        conversation_id:args.conversationId,wamid:args.wamid,
        error_message:"Comprobante anticipado recibido durante falla de IA: resource_exhausted",
        status:"pending",updated_at:new Date().toISOString(),
      },{onConflict:"workspace_id,wamid"});
      if(queueError) console.error("[BOT_SKY_ADVANCE_RECEIPT_QUEUE]",queueError.message);
    }
    // El archivo se guarda; nunca responder por código después del comprobante.
    return true;
  }
  // Reutiliza la publicidad y las fotos REALES de la tienda, no imágenes externas.
  // El catálogo manda foto+copy y precios en mensajes separados.
  if(!previous.productId && !args.productId && !isDocument){
    const initial=await sendCatalogByKeyword({
      workspaceId:args.workspaceId,ownerId:args.ownerId,
      conversationId:args.conversationId,adId:args.adId,conn:args.conn,phone:args.phone,text:args.body,emergency:true,
    });
    if(initial?.sent && initial.productId) {
      const initialStep=advanceRuleSale(ctx,args.body,{productId:initial.productId,cycleStartedAt:new Date().toISOString()});
      await supabaseAdmin.from("bot_sale_states").upsert({
        workspace_id:args.workspaceId,conversation_id:args.conversationId,
        state:initialStep?.state??{productId:initial.productId,cycleStartedAt:new Date().toISOString()},
        updated_at:new Date().toISOString(),
      },{onConflict:"workspace_id,conversation_id"});
      await sendEmergencyText({...args,text:"😍 ¡Hacé tu pedido fácilmente!\n\n📋 Pasame estos datos:\n\n👤 Nombre y apellido\n📍 Ciudad de entrega\n🔢 Cantidad que querés\n\n🏠 Si es pago al recibir, también necesitaremos tu dirección con referencia o Google Maps.\n\n✅ Podés enviar todo junto o de a poco. 😊"});
      if(initialStep?.complete) await runEmergencySale({...args,productId:initial.productId});
      return true;
    }
    if(!initial?.sent && /^\s*(?:hola|holaa+|buenas|buen dia|buen día|buenas tardes|buenas noches|informacion|información|info|catalogo|catálogo|precio)\s*[!?.]*$/i.test(args.body)){
      const cat=ctx.training.map(t=>t.content).join("\n")
        .match(/https:\/\/skybot-ai-sales-130022\.vercel\.app\/c\/[a-f0-9-]{24,}/i)?.[0];
      if(cat){
        await sendEmergencyText({...args,text:`¡Hola! 😊🛍️ Mirá nuestro catálogo de productos disponibles: \n\n${cat}\n\nDecime cuál te interesa y te paso sus precios y promociones.`});
        return true;
      }
    }
  }
  const step=advanceRuleSale(ctx,args.body,{...previous,productId:previous.productId??args.productId??null});
  if(!step){
    // Sin producto verificado, no inventar precios ni una compra.
    if(!previous.productId && !args.productId) return false;
    const name=ctx.products.find(p=>p.id===(previous.productId??args.productId));
    if(!name) return false;
    const options=name.product_prices??[];
    const text=options.length
      ? `💰 *${name.name}*\n${options.map(o=>`• ${o.label}: ${formatGs(o.price)}`).join("\n")}\n\n📋 Para registrar tu pedido, pasame nombre y apellido, ciudad de entrega y cantidad. La dirección se solicita para pago al recibir.`
      : "📋 Para continuar, pasame tu ciudad de entrega y la presentación que querés. 😊";
    await sendEmergencyText({...args,text});
    return true;
  }
  const st=step.state;
  const policy=st.cityVerified?deliveryPolicyForCity(st.city,st.department,ctx.training):null;
  const isAdvance=policy?.paymentMethod==="anticipado" ||
    (st.cityVerified && st.coverageStatus==="uncovered" && sellerAllowsNationwideAdvance(ctx.training));
  st.paymentMethod=isAdvance?"anticipado":policy?.paymentMethod??st.paymentMethod;
  const {error:saveError}=await supabaseAdmin.from("bot_sale_states").upsert({
    workspace_id:args.workspaceId,conversation_id:args.conversationId,
    state:st,updated_at:new Date().toISOString(),
  },{onConflict:"workspace_id,conversation_id"});
  if(saveError) throw saveError;
  if(isAdvance && (st.emergencyReceiptPending || st.receiptPath || st.receiptDocuments?.length)) return true;
  const missing=emergencyMissingRequirements(st,isAdvance,policy?.addressRequired!==false);
  if(isAdvance){
    if(!st.cityVerified || !st.optionId || !st.quantity || !st.productId) {
      await sendEmergencyText({...args,text:`📋 Para preparar tu envío, me falta:\n${missing.join("\n") || "🔢 Confirmar la cantidad"}\n\nPodés enviarme todo junto o de a poco. 😊`});
      return true;
    }
    const product=ctx.products.find(p=>p.id===st.productId);
    const opt=product?.product_prices?.find(o=>o.id===st.optionId);
    if(!opt || !(opt.price>0) || !(st.quantity>0) || st.quantity%opt.quantity!==0) return false;
    const total=opt.price*(st.quantity/opt.quantity);
    if(st.emergencyBankSentAt) return true; // Nunca repetir la cuenta ante mensajes adicionales.
    const bank=sellerBankText(ctx.training);
    const lines=bank.split("\n").map(x=>x.trim()).filter(x=>x &&
      /^(?:-|•)?\s*(?:banco|entidad|servicio|titular|ci del titular|cédula|cedula|alias|número de cuenta|n° de cuenta|nº de cuenta|cuenta desde|cuenta para|cuenta bancaria)/i.test(x)).slice(0,12);
    if(!lines.some(l=>/titular/i.test(l)) || !lines.some(l=>/cuenta/i.test(l))) return false;
    await sendEmergencyText({...args,text:`🚚 Para ${st.city} trabajamos por encomienda con pago anticipado.\n\n📦 ${product?.name??"Producto"} — ${opt.label}\n🔢 Cantidad: ${st.quantity}\n💰 Total de productos: ${formatGs(total)}\n🚚 Costo de encomienda: sujeto a confirmación logística.\n\n🏦 Datos bancarios de la tienda:\n${lines.join("\n")}\n\n📎 Cuando realices la transferencia, enviame el comprobante por acá. La validación continuará con la IA. 😊`});
    await supabaseAdmin.from("bot_sale_states").upsert({
      workspace_id:args.workspaceId,conversation_id:args.conversationId,
      state:{...st,emergencyBankSentAt:new Date().toISOString()},
      updated_at:new Date().toISOString(),
    },{onConflict:"workspace_id,conversation_id"});
    return true;
  }
  // Cierre de contraentrega solo con cobertura inequívoca y todos los requisitos.
  const codReady=policy?.paymentMethod==="contraentrega" && step.complete &&
    !missing.length && Boolean(args.contactId && st.productId && st.optionId && st.customerName && st.city &&
      st.department && st.quantity && (policy.addressRequired===false || isValidDeliveryAddress(st.street)||isValidDeliveryAddress(st.locationUrl)));
  if(codReady){
    const product=ctx.products.find(p=>p.id===st.productId);
    const option=product?.product_prices?.find(o=>o.id===st.optionId);
    const multi=st.multiProductLines?.length ? resolveCartPricing(st.multiProductLines,ctx.products) : null;
    if(option && (multi?.length || (st.quantity! >= option.quantity && st.quantity! % option.quantity === 0))) {
      if(args.force && args.dryRun){
        const qty=multi?.length?multi.reduce((n,x)=>n+x.quantity,0):st.quantity!;
        await sendEmergencyText({...args,text:`🧪 *SIMULACIÓN DE VENTA POR CÓDIGO*\n\n👤 ${st.customerName}\n📦 ${multi?.length?`${multi.length} productos del catálogo`:product?.name}\n🔢 Cantidad: ${qty}\n📍 ${st.city}\n🏠 ${st.street||st.locationUrl}\n💵 Pago al recibir\n\n✅ Validación completada. *No se registró ningún pedido real.*`});
        return true;
      }
      const order={customer_name:st.customerName!,city:st.city!,departamento:st.department!,
        street:st.street||st.locationUrl||undefined,quantity:multi?.length?multi.reduce((n,x)=>n+x.quantity,0):st.quantity!,
        promo_quantity:multi?.length?1:st.quantity!/option.quantity,product_price_id:option.id,
        payment_method:"contraentrega",phone:args.phone};
      const created=await createOrderFromAi({
        workspaceId:args.workspaceId,ownerId:args.ownerId,conversationId:args.conversationId,
        contactId:args.contactId!,phone:args.phone,adId:args.adId,productId:st.productId!,
        sourceMessageId:args.wamid,order,cartLines:st.cartLines,multiProductLines:st.multiProductLines,
        products:ctx.products,training:ctx.training,deliveryNotes:st.deliveryNotes??null,
      });
      if(created.already_registered){
        if((created as any).duplicate_recent){
          await supabaseAdmin.from("conversations").update({sale_closed:true,status:"vendida"}).eq("workspace_id",args.workspaceId).eq("id",args.conversationId);
          await (supabaseAdmin as any).from("bot_sale_states").delete().eq("workspace_id",args.workspaceId).eq("conversation_id",args.conversationId);
          await sendEmergencyText({...args,text:`Tu pedido ya está registrado 😊 (N.º ${(created as any).order_number}). No hace falta volver a pedirlo; la tienda te avisa la entrega.`});
        }
        return true;
      }
      const {data:saved}=await supabaseAdmin.from("orders").select("id,order_number,customer_name,phone,total,quantity,street,payment_method,payment_status,observations")
        .eq("workspace_id",args.workspaceId).eq("id",created.id).single();
      if(!saved)throw new Error("Pedido creado pero no disponible para confirmación");
      await supabaseAdmin.from("conversations").update({sale_closed:true,status:"vendida"})
        .eq("workspace_id",args.workspaceId).eq("id",args.conversationId);
      await supabaseAdmin.from("bot_sale_states").delete().eq("workspace_id",args.workspaceId).eq("conversation_id",args.conversationId);
      const confirmation=buildRegisteredOrderConfirmation({
        created:saved,requestRecipientCi:false,order,
        productName:product?.name??"Producto del pedido",
        shippingFee:shippingFeeForCity(order.city, order.departamento, ctx.training),
        items:(await supabaseAdmin.from("order_items").select("title,sku,quantity,price").eq("order_id",created.id)).data??[],
        productOption:option.label,packageCopy:product?.sales_copy??product?.description??null,
        savedQuantity:Number(saved.quantity),recipientCi:null,address:saved.street,
        paymentStatus:saved.payment_status,pendingCreditGs:0,deliveryMethod:policy.method,
      });
      await sendEmergencyText({...args,text:confirmation});
      return true;
    }
  }
  if(!st.productId)return false;
  const product=ctx.products.find(p=>p.id===st.productId);
  const options=product?.product_prices??[];
  if(st.awaiting==="variant" || !st.optionId){
    await sendEmergencyText({...args,text:options.length
      ? `💰 Precios disponibles de *${product?.name}*:\n${options.map(o=>`• ${o.label}: ${formatGs(o.price)}`).join("\n")}\n\n¿Cuál opción querés?`
      : "¿Qué cantidad querés llevar? 😊"});
    return true;
  }
  await sendEmergencyText({...args,text:missing.length
    ? `📋 ¡Perfecto! Para registrar tu pedido me falta:\n${missing.join("\n")}\n\n✅ Podés enviarme los datos juntos o de a poco. 😊`
    : "Recibí los datos. El pedido necesita revisión antes de confirmarlo."});
  return true;
}

/**
 * Cuando la IA no puede responder, el cliente recibe un aviso corto (una sola
 * vez seguida, sin repetirlo en cada mensaje) y el dueño recibe una
 * notificación con el motivo para contestar a mano.
 */
async function sendSilenceFallback(args: {
  conn: Conn; workspaceId: string; ownerId: string; conversationId: string;
  adId: string | null | undefined; phone: string; wamid: string; reason: string;
  reply?: string; queue?: boolean;
}) {
  // Registrar la falla y notificar al vendedor; un aviso neutro evita dejar
  // al comprador sin respuesta cuando todas las IA están agotadas o inválidas.
  if (args.queue !== false) {
    await supabaseAdmin.from("ai_failed_messages").upsert({
      workspace_id: args.workspaceId, user_id: args.ownerId, conversation_id: args.conversationId,
      wamid: args.wamid, error_message: args.reason.slice(0, 1500), status: "pending",
      updated_at: new Date().toISOString(),
    }, { onConflict: "workspace_id,wamid" });
  }
  // Sin saldo en la API de IA: cartel rojo en el panel + campanita + push al celular.
  {
    const { reportAiCreditProblem } = await import("@/lib/ai-credit-alert.server");
    await reportAiCreditProblem(args.workspaceId, args.ownerId, args.reason);
  }
  const neutralNotice = "Recibimos tu mensaje. En este momento no podemos darte una respuesta automática. Tu consulta necesita revisión de la tienda. Gracias por tu paciencia.";
  const settings=await loadEmergencySettings(args.workspaceId);
  const outage=classifyAiOutage(args.reason);
  const providerFailed=/\b(?:401|402|403|429|500|502|503|504)\b|insufficient_quota|resource_exhausted|credit_balance_exhausted|gemini_error|gemini_key_unavailable|openai HTTP|todos los proveedores fallaron|sin claves configuradas|quota exceeded/i.test(args.reason);
  const {data:sourceMessage}=await supabaseAdmin.from("messages")
    .select("body,media_url,media_type")
    .eq("workspace_id",args.workspaceId).eq("wamid",args.wamid).maybeSingle();
  const {data:convInfo}=await supabaseAdmin.from("conversations")
    .select("contact_id,product_id,sale_closed")
    .eq("workspace_id",args.workspaceId).eq("id",args.conversationId).maybeSingle();
  const isReceipt=Boolean(sourceMessage?.media_url && (sourceMessage.media_type==="image"||sourceMessage.media_type==="document"));
  const {data:pendingAdvance}=await supabaseAdmin.from("bot_sale_states").select("state")
    .eq("workspace_id",args.workspaceId).eq("conversation_id",args.conversationId).maybeSingle();
  const advance=(pendingAdvance?.state??{}) as SaleState;
  const shouldMuteAdvance=Boolean(advance.emergencyReceiptPending) ||
    (isReceipt && /anticip|transfer|deposit|giro/i.test(String(advance.paymentMethod??""))) ||
    (/anticip|transfer|deposit|giro/i.test(String(advance.paymentMethod??"")) && Boolean(advance.receiptPath || advance.receiptDocuments?.length));
  if(settings.mode==="automatico" && providerFailed){
    await supabaseAdmin.from("ai_settings").update({
      emergency_active_until:new Date(Date.now()+5*60*1000).toISOString(),
    }).eq("workspace_id",args.workspaceId);
  }
  const notifyTitle=outage==="credit"?"Crédito de API de IA agotado":
    outage==="rate_limit"?"Límite de solicitudes de IA alcanzado":
    outage==="auth"?"Error de autenticación de API de IA":"Servicio de IA no disponible";
  const {data:recentNotice}=await supabaseAdmin.from("notifications").select("id")
    .eq("workspace_id",args.workspaceId).eq("type","ia")
    .eq("title",notifyTitle).gte("created_at",new Date(Date.now()-60*60*1000).toISOString()).limit(1);
  if(!recentNotice?.length) await supabaseAdmin.from("notifications").insert({
    workspace_id:args.workspaceId,user_id:args.ownerId,type:"ia",
    title:notifyTitle,body:`El proveedor no pudo responder. ${settings.mode==="desactivado"?"Respaldo desactivado.":"Modo de respaldo por código disponible."} Causa: ${args.reason.slice(0,130)}`,
    link:"/inbox",audience:"user",
  });
  if(shouldMuteAdvance || settings.mode==="desactivado") return;
  if(providerFailed) {
    try {
      const handled=await runEmergencySale({...args,
        contactId:convInfo?.contact_id??null,productId:convInfo?.product_id??null,
        saleClosed:convInfo?.sale_closed??false,body:sourceMessage?.body??"",
        mediaPath:sourceMessage?.media_url??null,mediaType:sourceMessage?.media_type??null,
      });
      if(handled)return;
    }catch(emergencyError){
      console.error("[BOT_SKY_EMERGENCY_CHECKOUT_ERROR]",emergencyError);
    }
  }
  let responseSent = false;
  // No considerar como respuesta del mensaje ACTUAL un catálogo o promoción
  // que salió ANTES de que el cliente escribiera. Antes se usaban 45 s sin
  // mirar el mensaje entrante, por eso podía suprimir el único respaldo.
  try {
    const { data: inbound } = await supabaseAdmin.from("messages")
      .select("created_at").eq("workspace_id", args.workspaceId)
      .eq("wamid", args.wamid).maybeSingle();
    const since = inbound?.created_at ?? new Date(Date.now() - 45_000).toISOString();
    const { data: recent } = await supabaseAdmin.from("messages").select("id")
      .eq("workspace_id", args.workspaceId).eq("conversation_id", args.conversationId)
      .eq("direction", "outbound").gte("created_at", since).limit(1);
    if (!recent?.length) {
      // Evitar otra llamada costosa cuando el error ya indica falta de crédito.
      const providerUnavailable = /\b(?:401|402|403|429)\b|insufficient_quota|credit_balance_exhausted|credits? remaining|prepayment credits|gemini_key_unavailable|todos los proveedores fallaron/i.test(args.reason);
      const goal = providerUnavailable ? "" : (args.reply?.trim() || await nextMissingQuestion(args.workspaceId, args.conversationId));
      const { data: lastRows } = await supabaseAdmin.from("messages").select("sender,body")
        .eq("workspace_id", args.workspaceId).eq("conversation_id", args.conversationId)
        .order("created_at", { ascending: false }).limit(24);
      const fallbackHistory = (lastRows ?? []).reverse().filter(m => Boolean(m.body)).map(m => ({
        role: m.sender === "customer" ? ("user" as const) : ("assistant" as const), content: String(m.body),
      }));
      const { data: convRow } = await supabaseAdmin.from("conversations").select("product_id")
        .eq("workspace_id", args.workspaceId).eq("id", args.conversationId).maybeSingle();
      const fallbackCtx = await buildWorkspaceAiContext(supabaseAdmin, args.workspaceId, fallbackHistory,
        convRow?.product_id ?? null, args.phone, args.conversationId);
      // El respaldo también respeta la modalidad: pedido registrado o ciudad en curso.
      const { data: policyOrder } = await supabaseAdmin.from("orders").select("city,departamento,payment_method")
        .eq("workspace_id", args.workspaceId).eq("conversation_id", args.conversationId)
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      const { data: policyState } = await supabaseAdmin.from("bot_sale_states").select("state")
        .eq("workspace_id", args.workspaceId).eq("conversation_id", args.conversationId).maybeSingle();
      const st = (policyState?.state ?? {}) as SaleState;
      const policyCity = policyOrder?.city ?? (st.cityVerified ? st.city : null);
      const policyDep = policyOrder?.departamento ?? (st.cityVerified ? st.department : null);
      const policy = policyCity && policyDep ? deliveryPolicyForCity(policyCity, policyDep, fallbackCtx.training) : null;
      const policyMethod = /contra ?entrega/i.test(String(policyOrder?.payment_method ?? "")) ? "contraentrega" as const
        : policy?.paymentMethod ?? null;
      const policyGoal = policyMethod === "contraentrega"
        ? ` Modalidad VERIFICADA para ${policyCity}: CONTRAENTREGA (pago al recibir); no digas encomienda ni envíes datos bancarios.`
        : policyMethod === "anticipado" ? ` Modalidad VERIFICADA para ${policyCity}: pago anticipado.` : "";
      let text = providerUnavailable ? null : await aiCompose({...fallbackCtx, promptMode: "revision"}, `Siguiente paso de la venta: ${goal}${policyGoal}`);
      if (text && policyMethod && enforceVerifiedPaymentReply({reply:text, city:policyCity, department:policyDep,
          cityVerified:true, training:fallbackCtx.training}).corrected) text = cleanReplyForPolicy(text, policyMethod);
      if (text && policyMethod === "contraentrega") text = cleanReplyForPolicy(text, "contraentrega");
      if (text && WAITING_REPLY_RE.test(text)) text = stripWaitingSentences(text);
      // El respaldo nunca anuncia un pedido confirmado: eso solo lo hace el registro real.
      // «Soy del interior» sin ciudad: el respaldo tampoco dice «no llega hasta esa ciudad»; pregunta la ciudad.
      if (text && !policyCity && !findParaguayPlace(String(sourceMessage?.body ?? "")) && deniesCityNotGiven(text)) {
        const kept = text.split(/(?<=[.!?\n])\s*/).filter(part => !deniesCityNotGiven(part) && !/encomienda|transportadora|pago anticipado/i.test(part)).join(" ").trim();
        text = `${kept ? `${kept} ` : ""}¿En qué ciudad te gustaría recibirlo? Así te digo cómo es el envío ahí 😊`;
      }
      if (text) text = text.split(/(?<=[.!?\n])\s*/).filter(part =>
        !/(?:pedido|compra)[^.!?\n]{0,80}(?:confirmad|registrad|listo|agendad)|\bBS-[A-F0-9]{6,}|pedido\s+n\.?\s*[º°o]/i.test(part) &&
        !(!convInfo?.sale_closed && /recibir[aá]s (?:el|tu) (?:paquete|pedido)|(?:ser[aá]|va a ser) (?:enviado|entregado)|te (?:lo )?(?:llevamos|enviamos|entregamos)/i.test(part)))
        .join(" ").trim();
      // Never claim that a payment was accredited or an order was registered.
      // This is a service notice, not a commercial reply or a promise of timing.
      if (!text) {
        text = neutralNotice;
        console.warn("[BOT_SKY_AI_NEUTRAL_FALLBACK]", JSON.stringify({conversationId: args.conversationId, providerUnavailable}));
      }
      const wamid = await sendWhatsAppText(args.conn, args.phone, text);
      responseSent = true;
      await supabaseAdmin.from("messages").insert({
        workspace_id: args.workspaceId, user_id: args.ownerId, conversation_id: args.conversationId,
        ad_id: args.adId ?? null, direction: "outbound", sender: "ai", response_origin: "code",
        body: text, wamid, status: "sent",
      } as any);
      await supabaseAdmin.from("conversations").update({
        last_message: text, last_message_at: new Date().toISOString(),
      }).eq("workspace_id", args.workspaceId).eq("id", args.conversationId);
    }
  } catch (sendError) {
    console.error("[BOT SKY] No se pudo enviar respuesta de respaldo", sendError);
    // Errors while loading context must not prevent a neutral WhatsApp acknowledgement.
    // Do not send twice if WhatsApp already accepted the original text.
    if (!responseSent) {
      try {
        const wamid = await sendWhatsAppText(args.conn, args.phone, neutralNotice);
        responseSent = true;
        await supabaseAdmin.from("messages").insert({
          workspace_id: args.workspaceId, user_id: args.ownerId, conversation_id: args.conversationId,
          ad_id: args.adId ?? null, direction: "outbound", sender: "ai", response_origin: "code",
          body: neutralNotice, wamid, status: "sent",
        } as any);
        await supabaseAdmin.from("conversations").update({
          last_message: neutralNotice, last_message_at: new Date().toISOString(),
        }).eq("workspace_id", args.workspaceId).eq("id", args.conversationId);
      } catch (backupError) {
        console.error("[BOT SKY] Falló el aviso neutral", backupError);
      }
    }
  }
  // Alerta de proveedor clasificada arriba y deduplicada por tienda/hora.
}


/** Respaldo: en vez de callar, preguntar al cliente el próximo dato que falta. */
async function nextMissingQuestion(workspaceId: string, conversationId: string): Promise<string> {
  let st: any = {};
  try {
    const { data } = await supabaseAdmin.from("bot_sale_states").select("state")
      .eq("workspace_id", workspaceId).eq("conversation_id", conversationId).maybeSingle();
    st = (data?.state ?? {}) as any;
  } catch { /* sin estado: preguntar desde el inicio */ }
  const name = isValidCustomerName(st.customerName)
    ? String(st.customerName).trim().split(/\s+/)[0] : "";
  // Devuelve el OBJETIVO del próximo mensaje; la IA lo redacta (aiCompose).
  const hi = name ? `El cliente se llama ${name}.` : "";
  if (!st.productId) return `${hi} Preguntá qué producto le interesa para pasarle el precio.`;
  if (!st.optionId && !st.cartLines?.length) return `${hi} Preguntá qué opción o cantidad quiere llevar, con los precios reales del catálogo.`;
  if (!st.city || st.cityVerified !== true) return `${hi} Preguntá en qué ciudad quiere recibir el pedido.`;
  if (!isValidCustomerName(st.customerName)) return `${hi} Pedí el nombre y apellido de quien va a recibir el pedido.`;
  if (st.paymentMethod !== "anticipado" && !st.street && !st.locationUrl)
    return `${hi} Pedí la dirección (calle y una referencia) o la ubicación de Google Maps.`;
  if (st.paymentMethod === "anticipado") return `${hi} Indicá que envíe por acá el comprobante de la transferencia.`;
  return `${hi} El cliente ya dio todos los datos del pedido; el sistema todavía no pudo registrarlo. Avisá que un asesor lo confirma en breve, sin pedir más datos ni preguntar si necesita algo más.`;
}
