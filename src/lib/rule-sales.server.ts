/** BOT SKY: extractor/validador de estado. No redacta preguntas comerciales. */
import type { AiContext } from "@/lib/ai.server";
import { isValidDeliveryAddress, isValidCustomerName } from "@/lib/sale-reconciliation.server";
import { PY_CITIES, findParaguayPlace, departmentIn, isAmbiguousPlaceName, hasPlaceCue } from "@/lib/py-cities";
import { COVERAGE_CATEGORY } from "@/lib/managed-coverage";
import { SALES_RULES_CATEGORY } from "@/lib/sales-rules";
import { resolveExplicitMultiProductCart, resolveContextualMultiProductCart, resolveNamedProductLine, resolveCartPricing, type MultiProductLine } from "@/lib/multi-product-cart";

type Product = AiContext["products"][number];
type Option = Product["product_prices"][number];
export type SaleState = {
  productId?: string | null;
  /** Marks the customer message that started this product checkout; do not recover earlier products. */
  cycleStartedAt?: string | null;
  optionId?: string | null;
  cartLines?: Array<{ optionId: string; quantity: number }>;
  multiProductLines?: MultiProductLine[];
  quantity?: number | null;
  city?: string | null;
  department?: string | null;
  cityVerified?: boolean;
  /** "none": la ciudad NO tiene envío según la pestaña Zonas de cobertura. */
  coverageStatus?: "covered" | "uncovered" | "unknown" | "none";
  customerName?: string | null;
  /** CI real del destinatario, proveniente únicamente del cliente. */
  recipientCi?: string | null;
  street?: string | null;
  locationUrl?: string | null;
  alternatePhone?: string | null;
  paymentMethod?: string | null;
  awaiting?: string | null;
  receiptPath?: string | null;
  /** Fecha del primer envío de cuenta bancaria por código; evita cobros repetidos. */
  emergencyBankSentAt?: string | null;
  /** El cliente envió un comprobante durante un corte de IA: nunca responder por código. */
  emergencyReceiptPending?: boolean;
  /** Documentos recibidos de esta compra. No representan pagos acreditados. */
  receiptDocuments?: Array<{path:string; amountGs:number; operation:string|null}>;
  receiptAnalysisAttemptedPaths?: string[];
  receiptReview?: string | null;
  /** Ciudad con pago al recibir, pero el cliente eligió pagar por transferencia (envío igual a domicilio). */
  payByTransfer?: boolean;
  /** Horario o indicaciones de entrega dichas por el cliente (no es dirección). */
  deliveryNotes?: string | null;
  /** Cantidad que pidió el cliente cuando era menor que el paquete mínimo (se tomó el mínimo). */
  packAdjustedFrom?: number | null;
  /** Lugar que no es ciudad conocida (barrio, compañía…): se pregunta a qué ciudad corresponde. */
  pendingPlace?: string | null;
};
export type SaleStep = {
  reply: string;
  state: SaleState;
  productId: string | null;
  complete: boolean;
  needsAi: boolean;
};

const norm = (s: unknown) => String(s ?? "").toLowerCase().normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
const money = (n: number) => `Gs. ${Math.round(n).toLocaleString("es-PY")}`;
const opts = (p: Product) => [...(p.product_prices ?? [])].filter(o => o.price > 0).sort((a,b) => a.sort_order-b.sort_order);
const units = (s: string) => s.match(/\b\d+(?:[.,]\d+)?\s*(?:litros?|lts?|l|ml|kg|kilos?|cm|mm)\b/);

export type Coverage = { city:string; department:string; aliases:string[]; active:boolean; method:string; addressRequired:boolean };
/** Extrae SOLAMENTE bloques explícitos de la sección de cobertura activa del workspace. */
export function parseCoverage(training: AiContext["training"]): Coverage[] {
  // La pestaña «Zonas de cobertura» es la fuente OFICIAL cuando el vendedor la cargó:
  // reemplaza la cobertura escrita a mano en el entrenamiento.
  const managed = training.filter(t => t.category === COVERAGE_CATEGORY);
  // Leer solamente el entrenamiento ACTIVO del workspace; no inventar ciudades.
  // Algunos exportadores agregan números/emojis al título o separadores a los encabezados.
  const entries = managed.length ? managed : training.filter(t => {
    const title = norm(t.title);
    const body = String(t.content ?? "");
    return (/ciudades? y cobertura|cobertura de ciudades|zonas? de cobertura/.test(title) ||
      (/zonas con cobertura/i.test(body) && /DEPARTAMENTO\s*:/i.test(body)));
  });
  const out: Coverage[] = [];
  for (const entry of entries) {
    let section: "yes" | "no" | "" = "";
    let current: Partial<Coverage> | null = null;
    const flush = () => {
      if (current?.city && current.department && typeof current.active === "boolean") {
        out.push({city:current.city,department:current.department,
          aliases:current.aliases ?? [],active:current.active,
          method:current.method ?? "",addressRequired:current.addressRequired ?? true});
      }
      current = null;
    };
    for (const raw of String(entry.content ?? "").split(/\r?\n/)) {
      const line = raw.trim().replace(/^[#*\-\s]+/, "").replace(/[\s*_]+$/, "").trim();
      if (/^ZONAS CON COBERTURA\s*:?$/i.test(line)) {flush();section="yes";continue;}
      if (/^ZONAS SIN COBERTURA\s*:?$/i.test(line)) {flush();section="no";continue;}
      if (/^FIN DEL ENTRENAMIENTO/i.test(line)) {flush();break;}
      if (!section) continue;
      const city = line.match(/^📍\s*(.+)$/u);
      if (city) {flush();current={city:city[1].trim(),aliases:[],active:section==="yes"};continue;}
      if (!current) continue;
      if (/^✅/u.test(line)) current.aliases=line.replace(/^✅\s*/u,"").split(",").map(x=>x.trim()).filter(Boolean);
      else if (/^DEPARTAMENTO\s*:/i.test(line)) current.department=line.split(":").slice(1).join(":").trim();
      else if (/^COBERTURA\s*:/i.test(line)) current.active=/^s[ií]$/i.test(line.split(":").slice(1).join(":").trim());
      else if (/^MODALIDAD\s*:/i.test(line)) current.method=line.split(":").slice(1).join(":").trim();
      else if (/^DIRECCI[OÓ]N_REQUERIDA\s*:/i.test(line)) current.addressRequired=/^s[ií]$/i.test(line.split(":").slice(1).join(":").trim());
    }
    flush();
  }
  // Una misma ciudad/departamento repetida con políticas contradictorias no es verificable.
  const unique = out.filter((c,i)=>out.findIndex(x=>norm(x.city)===norm(c.city) && norm(x.department)===norm(c.department))===i);
  const clean = unique.filter(c=>!out.some(x=>norm(x.city)===norm(c.city) && norm(x.department)===norm(c.department) &&
    (x.active!==c.active || norm(x.method)!==norm(c.method) || x.addressRequired!==c.addressRequired)));
  // No agregar ciudades nacionales al listado de contraentrega.
  // Las localidades fuera de la lista se resuelven desde el pedido y la política del vendedor.
  return clean.length ? clean : looseCoverage(training);
}

/**
 * Respaldo para vendedores que NO usan el formato estructurado
 * (📍 Ciudad / DEPARTAMENTO: / COBERTURA: SI / MODALIDAD:). Solo toma ciudades
 * paraguayas conocidas que el vendedor menciona en la misma línea o en la lista
 * que sigue a un texto de contraentrega/pago al recibir. Nunca inventa ciudades.
 */
function looseCoverage(training: AiContext["training"]): Coverage[] {
  const COD = /\b(?:contra ?entrega|pago al recibir|pagas al recibir|pagan al recibir|paga al recibir|cobro al recibir)\b/;
  const NEGATIVE = /\b(?:sin cobertura|no (?:hay|tenemos|hacemos|llegamos|cubrimos|realizamos)|no hacemos contra|excepto|salvo|fuera de|solo encomienda|unicamente encomienda)\b/;
  const cities = PY_CITIES.map(c => ({...c, key: norm(c.city)})).filter(c => c.key.length >= 3);
  const found = new Map<string, Coverage>();
  for (const entry of training) {
    let inCod = false;
    for (const raw of String(entry.content ?? "").split(/\r?\n/)) {
      const n = norm(raw);
      if (!n) continue;
      const isHeading = /^\s*(?:#|\*\*[^*]+\*\*\s*$)/.test(raw) || /:\s*$/.test(raw.trim());
      if (COD.test(n)) inCod = !NEGATIVE.test(n);
      else if (isHeading || NEGATIVE.test(n)) inCod = false;
      if (!inCod || NEGATIVE.test(n)) continue;
      for (const c of cities) {
        if (!(` ${n} `).includes(` ${c.key} `)) continue;
        const id = `${c.key}|${norm(c.department)}`;
        if (!found.has(id)) found.set(id, {city:c.city, department:c.department, aliases:[c.city],
          active:true, method:"CONTRA ENTREGA", addressRequired:true});
      }
    }
  }
  return [...found.values()];
}

/**
 * Datos bancarios del vendedor. Prioriza el bloque "DATOS BANCARIOS AUTORIZADOS";
 * si el vendedor usa otro título ("Datos para transferencia", "Cuenta bancaria"...)
 * se toma esa sección; como último recurso, todo el entrenamiento activo.
 * El llamador sigue exigiendo líneas explícitas de cuenta/alias/titular.
 */
export function sellerBankText(training: AiContext["training"]): string {
  const titled = training.filter(t => /transferencias|comprobantes|datos bancarios/i.test(t.title))
    .map(t => String(t.content ?? "")).join("\n");
  const strict = titled.match(/^DATOS BANCARIOS AUTORIZADOS[^\n]*\n([\s\S]*?)(?=\n\s*(?:FORMATO OBLIGATORIO|## CONTROL DE COMPROBANTES|RESPUESTAS MODELO)|(?![\s\S]))/im)?.[1];
  if (strict?.trim()) return strict;
  const all = training.map(t => String(t.content ?? "")).join("\n");
  const section = all.match(/^[#*\s\p{Extended_Pictographic}]*(?:datos\s+bancarios|datos\s+(?:para|de)\s+(?:la\s+)?transferencia|cuenta\s+bancaria|datos\s+de\s+pago)[^\n]*\n([\s\S]*?)(?=\n\s*\n\s*#|\n#{1,6}\s|(?![\s\S]))/imu)?.[1];
  return section?.trim() ? section : all;
}

/** La modalidad se obtiene de la ficha de cobertura ACTIVA DEL VENDEDOR.
 * Una ciudad con contraentrega no puede convertirse silenciosamente en anticipado.
 * No usar esta función para inferir municipio desde GPS.
 */
export function deliveryPolicyForCity(city: string | null | undefined, department: string | null | undefined, training: AiContext["training"]) {
  if (!city || !department) return null;
  const place = verifiedCoverage(city, department, parseCoverage(training));
  if (!place) return null;
  const method = norm(place.method);
  const contraentrega = place.active && /contra entrega|contraentrega|pago al recibir/.test(method);
  const anticipado = /encomienda|anticipado|transferencia/.test(method) && !contraentrega;
  return { ...place, paymentMethod: contraentrega ? "contraentrega" as const : anticipado ? "anticipado" as const : null };
}


/**
 * ÚLTIMA BARRERA DE COBERTURA (WhatsApp + Inbox).
 * La IA puede redactar la conversación, pero no puede sustituir la modalidad
 * comprobada en el entrenamiento del workspace. Esta barrera se ejecuta
 * inmediatamente antes de enviar mensajes AUTOMÁTICOS, nunca sobre mensajes
 * manuales ni sobre pedidos ya confirmados por el backend.
 */
export function enforceVerifiedPaymentReply(args: {
  reply: string;
  city: string | null | undefined;
  department: string | null | undefined;
  cityVerified: boolean | null | undefined;
  training: AiContext["training"];
  saleState?: SaleState | null;
  productId?: string | null;
  products?: AiContext["products"];
}): {reply:string;corrected:boolean;paymentMethod:"contraentrega"|"anticipado"|null} {
  // Validador sin respuestas comerciales: ante contradicción el llamador
  // debe pedir UNA nueva redacción a la IA, nunca fabricar preguntas aquí.
  const reply=String(args.reply??"").trim();
  const policy=args.cityVerified && args.city && args.department
    ? deliveryPolicyForCity(args.city,args.department,args.training):null;
  const normalized=norm(reply);
  const promisesCod=/\b(?:tenemos|contamos|disponemos|ofrecemos|hay|podes|podras|paga|pagas|pagar|se paga)\b.{0,95}\b(?:contra entrega|contraentrega|pago al recibir|al recibir|cuando recibas|cuando llegue|al delivery)\b|\b(?:pago al recibir|contra entrega|contraentrega)\b.{0,80}\b(?:disponible|habilitado|para (?:tu|esa|esta) (?:zona|ciudad))\b/.test(normalized);
  // El cliente eligió pagar por transferencia y la tienda lo acepta: datos bancarios permitidos (nunca «encomienda»).
  // payByTransfer solo se activa si la tienda acepta transferencia (ficha o descuento del producto).
  const codTransfer=policy?.paymentMethod==="contraentrega" && Boolean(args.saleState?.payByTransfer);
  const wrongCod=policy?.paymentMethod==="contraentrega" && codTransfer ? /\b(?:encomienda|no tenemos contra entrega|no hay contra entrega)\b/.test(normalized) :
    policy?.paymentMethod==="contraentrega" &&
    /\b(?:encomienda|pago anticipado|pagar por transferencia|transferencia obligatoria|total a transferir|monto a transferir|importe a transferir|debes transferir|tenes que transferir|transferis a|datos bancarios|cuenta bancaria|no tenemos contra entrega|no hay contra entrega|comprobante de transferencia|comprobante de pago|comprobante|banco|titular|alias eko|cuenta desde|nro de cuenta|realices el pago)\b/.test(normalized);
  const wrongAdvance=policy?.paymentMethod==="anticipado" && promisesCod;
  return {reply,corrected:Boolean((promisesCod && policy?.paymentMethod!=="contraentrega")||wrongCod||wrongAdvance),paymentMethod:policy?.paymentMethod??null};
}

/**
 * ¿La tienda acepta transferencia en ciudades con pago al recibir? Lo decide la
 * ficha; sin fichas, sí cuando la tienda tiene datos bancarios cargados.
 */
export function codTransferAllowed(training: AiContext["training"]): boolean {
  const rules = training.find(entry => entry.category === SALES_RULES_CATEGORY);
  if (rules && /TRANSFERENCIA EN CIUDADES CON PAGO AL RECIBIR:/.test(String(rules.content ?? "")))
    return /TRANSFERENCIA EN CIUDADES CON PAGO AL RECIBIR: SÍ/.test(String(rules.content ?? ""));
  return Boolean(sellerBankText(training).trim());
}

/** El cliente pide o pregunta por pagar con transferencia («¿tienen para transferencia?», «te transfiero»). */
export function customerWantsTransfer(text: string): boolean | null {
  const n = norm(text);
  if (/\bno\s+(?:tengo|puedo|hago|quiero|voy a)\b.{0,30}\btransfer|\btransferencias?\s+no\s+(?:tengo|puedo)|\bsin\s+transfer|\b(?:mejor|prefiero)\s+(?:al recibir|contra ?entrega|en efectivo|efectivo)/.test(n)) return false;
  if (/\btransfer\w*|\btransfiero\b|\bgiro\b|\bdeposit\w*|\bpago\s+(?:por\s+)?(?:banco|alias)\b/.test(n)) return true;
  // «Pago antes», «quiero pagar por adelantado», «quiero el descuento» (descuento por pago anticipado).
  if (/\b(?:pago|pagar|pagaria|pagare|pagamos|abono|abonar)\s+(?:antes|anticipad\w*|adelantad\w*|por\s+adelantado)\b|\b(?:quiero|acepto|me\s+sirve|tomo)\s+(?:el|ese|tu|su)\s+descuento\b|\bcon\s+(?:el\s+)?descuento\b/.test(n)) return true;
  return null;
}

/** Requisito configurado por entrenamiento para encomienda; se recoge DESPUÉS del comprobante y ANTES del INSERT. */
export function sellerRequiresEncomiendaCi(training: AiContext["training"]): boolean {
  // Con las fichas guardadas, manda la ficha «Cédula en encomienda» (no el texto libre).
  const rules = training.find(entry => entry.category === SALES_RULES_CATEGORY);
  if (rules) return /CÉDULA EN ENCOMIENDA: en encomienda es requisito obligatorio/.test(String(rules.content ?? ""));
  return training.some(entry => /encomienda/i.test(entry.content) &&
    /(?:n[uú]mero de c[eé]dula del destinatario|c[eé]dula de identidad del destinatario|c[eé]dula del destinatario)/i.test(entry.content) &&
    /(?:obligatori[oa]|requisito|exigir|solicitar|pedir|datos obligatorios)/i.test(entry.content));
}

export function isValidRecipientCi(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const raw=value.trim();
  if (!/^[0-9.\s-]+$/.test(raw)) return false;
  const digits=raw.replace(/[^0-9]/g,"");
  return digits.length >= 4 && digits.length <= 9;
}

/** Jamás extraer CI de una imagen/comprobante, alias bancario, teléfono ni código de operación. */
export function extractRecipientCiFromCustomerText(text: string, awaitingCi=false): string | null {
  if (/^\s*(?:\[imagen\]|COMPROBANTE|\[documento\]|\[audio\])/i.test(text)) return null;
  const raw=text.trim();
  // A customer can send: "Antonia Ysabel Ledezma..ci .1231069.. celu..0983191669..".
  // Restrict the match to the digits directly after the explicit CI label;
  // unrelated phone or banking numbers later in the SAME message are excluded.
  const explicit=raw.match(/(?:\bc[eé]dula\b|\bc\s*\.?\s*i\s*\.?(?=\s|[:=#.-]|\d|$))(?:\s+(?:del\s+destinatario|de\s+identidad))?(?:\s*(?:n[uú]mero|nro\.?|es|ser[ií]a))?\s*[.:#=\s-]*([\d][\d.\s-]{2,17})/i);
  const digitGroup=explicit?.[1]?.match(/^\s*(\d[\d.\s-]*\d)/)?.[1]??null;
  const candidate = digitGroup ? digitGroup.replace(/[^0-9]/g,"")
    : (awaitingCi && /^[0-9.\s-]{4,16}$/.test(raw) ? raw : null);
  if (!candidate || !isValidRecipientCi(candidate)) return null;
  return candidate.replace(/[^0-9]/g,"");
}

/** La dirección domiciliaria jamás es requisito de encomienda anticipada. */
export function isEncomiendaAdvanceOrder(training: AiContext["training"], city: unknown, department: unknown, payment: unknown): boolean {
  if (!/anticip|transfer|deposit|giro/i.test(String(payment ?? ""))) return false;
  const location=verifiedCoverage(String(city??""),String(department??""),parseCoverage(training));
  if (location) return /encomienda/i.test(location.method) || !location.active;
  return sellerAllowsNationwideAdvance(training) && Boolean(String(city??"").trim() && String(department??"").trim());
}

/** Solo el entrenamiento ACTIVO del vendedor puede autorizar encomienda nacional. */
export function sellerAllowsNationwideAdvance(training: AiContext["training"]): boolean {
  // Con la pestaña de cobertura: hay encomienda solo si el vendedor marcó ciudades por encomienda.
  const managed = training.find(t => t.category === COVERAGE_CATEGORY);
  if (managed) return /MODALIDAD:\s*ENCOMIENDA/i.test(String(managed.content ?? ""));
  return training.some(entry => {
    const body = String(entry.content ?? "");
    return /(?:todo\s+(?:el\s+)?paraguay|(?:cualquier|todas\s+las)\s+ciudad(?:es)?\s+(?:del\s+)?paraguay|encomienda\s+nacional|encomienda\s+a\s+todo\s+paraguay|ciudad(?:es)?\s+(?:de\s+)?paraguay\s+(?:que|sin|fuera)|(?:al|el|del|para\s+el)\s+interior(?:\s+del\s+pa[ií]s)?)/i.test(body) &&
      /encomienda/i.test(body) && /(?:anticipado|transferencia|pagar\s+antes)/i.test(body);
  });
}

/** Costo de envío de la ciudad según la cobertura (pestaña o entrenamiento). 0 = gratis o sin costo fijo. */
export function shippingFeeForCity(city: string | null | undefined, department: string | null | undefined, training: AiContext["training"]): number {
  const policy = deliveryPolicyForCity(city, department, training);
  if (!policy || /gratis|a confirmar/i.test(policy.method)) return 0;
  const m = policy.method.match(/(?:DELIVERY|COSTO DE ENV[IÍ]O|ENV[IÍ]O)[^0-9]{0,12}(?:GS\.?|₲)?\s*([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]{4,7})/i);
  const fee = m ? Number(m[1].replace(/\D/g, "")) : 0;
  return Number.isSafeInteger(fee) && fee >= 1000 ? fee : 0;
}

/**
 * Costo de envío y descuento del pedido.
 * - Envío: si la CIUDAD tiene costo (Zonas de cobertura) se cobra solo ese. El delivery de la
 *   opción de precio (Productos) se cobra solo en ciudades con pago al recibir SIN costo propio;
 *   nunca en encomienda. Nunca se suman.
 * - Descuento: % del producto por pago anticipado, solo en ciudades con pago al recibir
 *   cuando el cliente paga por transferencia.
 */
export function orderCharges(args: {
  products: ReadonlyArray<{ id: string; product_prices?: ReadonlyArray<{ id: string; delivery_fee?: number | null }> | null; advance_discount_percent?: number | null }>;
  productId: string | null | undefined; optionIds: Array<string | null | undefined>;
  city: string | null | undefined; department: string | null | undefined; training: AiContext["training"];
  payByTransfer: boolean; productsTotal: number;
}): { cityFee: number; productFee: number; shippingFee: number; discountPct: number; discount: number } {
  const cityFee = shippingFeeForCity(args.city, args.department, args.training);
  const product = args.products.find(p => p.id === args.productId);
  const options = product?.product_prices ?? [];
  const cod = deliveryPolicyForCity(args.city, args.department, args.training)?.paymentMethod === "contraentrega";
  // Delivery del producto: SOLO en ciudades con pago al recibir y sin costo propio en la cobertura.
  // Encomienda o ciudad con costo: manda únicamente Zonas de cobertura (nunca se suman ni se mezclan).
  const productFee = cod && cityFee === 0
    ? Math.max(0, ...args.optionIds.map(id => Number(options.find(o => o.id === id)?.delivery_fee) || 0)) : 0;
  const shippingFee = cityFee > 0 ? cityFee : productFee;
  const pct = Number(product?.advance_discount_percent) || 0;
  const discountPct = cod && args.payByTransfer && pct > 0 && pct <= 50 ? pct : 0;
  const discount = discountPct ? Math.round(args.productsTotal * discountPct / 100) : 0;
  return { cityFee, productFee, shippingFee, discountPct, discount };
}

/**
 * Con la pestaña «Zonas de cobertura», una ciudad marcada «Sin envío» (o que no
 * figura) NO tiene envío: ni contraentrega ni encomienda.
 */
export function managedNoShipping(city: string | null | undefined, department: string | null | undefined, training: AiContext["training"]): boolean {
  if (!city || !training.some(t => t.category === COVERAGE_CATEGORY)) return false;
  const coverage = parseCoverage(training);
  // «San Lorenzo Barcequillo» / «Ñemby, detrás de la Coca-Cola»: si el texto es un lugar real
  // de Paraguay, se busca ESA ciudad en la cobertura antes de decir que no hay envío.
  const real = findParaguayPlace(city);
  const place = (department ? verifiedCoverage(city, department, coverage) : null) ?? cityIn(city, coverage) ??
    (real ? verifiedCoverage(real.city, real.department, coverage) ?? cityIn(real.city, coverage) : null);
  return !place || !/contra ?entrega|encomienda|anticipad/i.test(norm(place.method));
}

/** Ajusta el estado: ciudad sin envío ⇒ sin modalidad de pago ni pedido posible. */
export function normalizeNoShipping(state: SaleState, training: AiContext["training"]): SaleState {
  // Con la pestaña de cobertura, solo un lugar REAL cuenta como ciudad: una frase
  // como «Estoy en Paraguay» nunca queda como ciudad verificada; se vuelve a preguntar.
  // Con la pestaña: una «ciudad» sin verificar que no es un lugar real (un nombre,
  // una frase) se borra para que no confunda a la IA.
  if (!state.cityVerified && state.city && training.some(t => t.category === COVERAGE_CATEGORY) &&
      !cityIn(state.city, parseCoverage(training)) && !findParaguayPlace(state.city)) {
    state.city = null; state.department = null;
  }
  if (state.cityVerified && training.some(t => t.category === COVERAGE_CATEGORY)) {
    const coverage = parseCoverage(training);
    const real = (state.city && state.department ? verifiedCoverage(state.city, state.department, coverage) : null) ??
      (state.city ? cityIn(state.city, coverage) ?? findParaguayPlace(state.city) : null);
    if (!real) {
      state.city = null; state.department = null; state.cityVerified = false;
      state.coverageStatus = "unknown"; state.paymentMethod = null; state.awaiting = "city";
      return state;
    }
    // «San Lorenzo Barcequillo» + «detrás de la Coca-Cola» como ciudad/departamento: se guarda la
    // ciudad de la cobertura (San Lorenzo, Central) con su modalidad, no el texto del cliente.
    if (state.city && !(state.department && verifiedCoverage(state.city, state.department, coverage))) {
      const py = findParaguayPlace(state.city);
      const listed = cityIn(state.city, coverage) ?? (py ? verifiedCoverage(py.city, py.department, coverage) ?? cityIn(py.city, coverage) : null);
      if (listed && norm(listed.city) !== norm(state.city ?? "")) {
        state.city = listed.city; state.department = listed.department;
        state.coverageStatus = listed.active ? "covered" : "uncovered";
      }
    }
  }
  if (state.cityVerified && managedNoShipping(state.city, state.department, training)) {
    state.coverageStatus = "none";
    state.paymentMethod = null;
  } else if (state.coverageStatus === "none") {
    state.coverageStatus = state.cityVerified ? "uncovered" : "unknown";
  }
  return state;
}

/** Instrucción para la IA cuando la ciudad no tiene envío según la pestaña. */
export function noShippingInstruction(state: SaleState): string {
  return state.coverageStatus === "none" && state.city
    ? `\nSIN ENVÍO (pestaña Zonas de cobertura del vendedor): la tienda NO hace envíos a ${state.city}. Informalo con amabilidad usando el estilo del entrenamiento. NO ofrezcas contraentrega, encomienda ni pago anticipado, no pidas nombre ni dirección y no registres pedido. Si el cliente puede recibir en otra ciudad, preguntale cuál.`
    : "";
}

/** Referencia geográfica: identificar localidades no incluidas en la lista de
 * CONTRAENTREGA. Esta tabla NO habilita cobertura ni confirma transportistas.
 * Cualquier destino no reconocido se debe aclarar con ciudad y departamento.
 */
export function nationwideDestinationFromText(text: string): {city:string;department:string}|null {
  const normalized = norm(text);
  const paraguayanCities = [
    {city:"Capitán Bado",department:"Amambay",aliases:["capitan bado"]},
    {city:"Pedro Juan Caballero",department:"Amambay",aliases:["pedro juan caballero","pedro juan","pjc"]},
    // Geografía, NO cobertura ni transportista: permite conservar el destino explícito.
    {city:"Curuguaty",department:"Canindeyú",aliases:["curuguaty"]},
    {city:"Encarnación",department:"Itapúa",aliases:["encarnacion"]},
    {city:"Ciudad del Este",department:"Alto Paraná",aliases:["ciudad del este","cde"]},
    {city:"Hernandarias",department:"Alto Paraná",aliases:["hernandarias"]},
    {city:"Presidente Franco",department:"Alto Paraná",aliases:["presidente franco","pdte franco"]},
    {city:"Minga Guazú",department:"Alto Paraná",aliases:["minga guazu"]},
    {city:"Santa Rita",department:"Alto Paraná",aliases:["santa rita"]},
    {city:"Coronel Oviedo",department:"Caaguazú",aliases:["coronel oviedo","cnel oviedo"]},
    {city:"Caaguazú",department:"Caaguazú",aliases:["caaguazu"]},
    {city:"Villarrica",department:"Guairá",aliases:["villarrica"]},
    {city:"Concepción",department:"Concepción",aliases:["concepcion"]},
    {city:"Horqueta",department:"Concepción",aliases:["horqueta"]},
    {city:"San Pedro del Ycuamandiyú",department:"San Pedro",aliases:["san pedro del ycuamandiyu"]},
    {city:"Santa Rosa del Aguaray",department:"San Pedro",aliases:["santa rosa del aguaray"]},
    {city:"San Estanislao",department:"San Pedro",aliases:["san estanislao","santani"]},
    {city:"Pilar",department:"Ñeembucú",aliases:["pilar"]},
    {city:"Caazapá",department:"Caazapá",aliases:["caazapa"]},
    {city:"San Juan Bautista",department:"Misiones",aliases:["san juan bautista"]},
    {city:"San Ignacio",department:"Misiones",aliases:["san ignacio"]},
    {city:"Ayolas",department:"Misiones",aliases:["ayolas"]},
    {city:"Paraguarí",department:"Paraguarí",aliases:["paraguari"]},
    {city:"Carapeguá",department:"Paraguarí",aliases:["carapegua"]},
    {city:"Caacupé",department:"Cordillera",aliases:["caacupe"]},
    {city:"Salto del Guairá",department:"Canindeyú",aliases:["salto del guaira"]},
    {city:"Hohenau",department:"Itapúa",aliases:["hohenau"]},
    {city:"Obligado",department:"Itapúa",aliases:["obligado"]},
    {city:"Bella Vista",department:"Itapúa",aliases:["bella vista"]},
    {city:"Cambyretá",department:"Itapúa",aliases:["cambyreta"]},
    {city:"María Auxiliadora",department:"Itapúa",aliases:["maria auxiliadora"]},
    {city:"Coronel Bogado",department:"Itapúa",aliases:["coronel bogado"]},
    {city:"Filadelfia",department:"Boquerón",aliases:["filadelfia"]},
    {city:"Loma Plata",department:"Boquerón",aliases:["loma plata"]},
    {city:"Villa Hayes",department:"Presidente Hayes",aliases:["villa hayes"]},
    {city:"Fuerte Olimpo",department:"Alto Paraguay",aliases:["fuerte olimpo"]},
    // Nombres populares de localidades.
    {city:"Dr. J. Eulogio Estigarribia (Campo 9)",department:"Caaguazú",aliases:["campo 9","campo nueve","campo9","j eulogio estigarribia","juan eulogio estigarribia","eulogio estigarribia"]},
    {city:"Coronel Oviedo",department:"Caaguazú",aliases:["oviedo"]},
    {city:"Juan León Mallorquín",department:"Alto Paraná",aliases:["mallorquin","km 41"]},
  ];
  // Resto de la geografía conocida (py-cities): solo identifica municipio y
  // departamento; NO define cobertura ni modalidad.
  const known = new Set(paraguayanCities.map(p => `${norm(p.city)}|${norm(p.department)}`));
  const allPlaces = [...paraguayanCities, ...PY_CITIES
    .filter(c => norm(c.city).length >= 4 && !known.has(`${norm(c.city)}|${norm(c.department)}`))
    .map(c => ({city:c.city, department:c.department, aliases:[norm(c.city)]}))];
  const hits = allPlaces.filter(place => place.aliases.some(alias =>
    (` ${normalized} `).includes(` ${alias} `)));
  const matches = hits.filter((p,i) => hits.findIndex(x => norm(x.city) === norm(p.city) && norm(x.department) === norm(p.department)) === i);
  if (matches.length !== 1) return null;
  // "¿Y Pedro Juan?" es una consulta, NO un cambio de dirección confirmado.
  const direct = matches[0].aliases.includes(normalized) ||
    /\b(?:ciudad de|soy de|vivo en|enviar a|envien a|mandar a|destino|entrega (?:en|a)|para)\b/.test(normalized);
  return direct ? {city:matches[0].city,department:matches[0].department} : null;
}

/** No se consideran destinos confirmados los nombres incompletos o dudosos. */
function declaredDestination(text:string): {city:string;department:string}|null {
  const s=text.trim().replace(/^(?:soy\s+de|vivo\s+en|para|enviar\s+a|mandar\s+a|a\s+)\s*/i,"");
  const m=s.match(/^([\p{L}][\p{L} .'-]{2,55}?)\s*(?:,|\s+del?\s+departamento\s+de|\s+depto\.?\s+|\s+-\s+)\s*([\p{L}][\p{L} .'-]{2,40})\s*[.!]?$/iu);
  if(!m)return null;
  const city=m[1].trim(),department=m[2].trim();
  if(/\b(?:calle|barrio|casi|esquina|ruta|direccion|ubicacion)\b/i.test(city))return null;
  return {city,department};
}

/** Frases que NO son nombres de ciudad (pago, saludos, preguntas, pedidos). */
/**
 * Mensajes que NUNCA son el nombre de un lugar, aunque el bot esté esperando la ciudad:
 * palabras cortas o estiradas («Ess», «Siii»), propósitos («para reventa»), fechas
 * («a fin de mes»), precios («149mil»), fotos, preguntas del producto, cortesías y
 * nombres de personas («Rufino Rolón»).
 */
export function notAPlaceText(text:string):boolean{
  const nr = norm(text);
  const letters = String(text).replace(/[^\p{L}]/gu, "");
  if (letters.length < 4) return true;
  if (/^(?:e+s+|s+i+|n+o+|o+k+|y+a+|j+a+(?:j+a+)*|a+h+|e+h+|m+m+|y+|o+|a+|u+|h+o+l+a+|g+r+a+c+i+a+s+)$/i.test(nr.replace(/\s+/g, ""))) return true;
  if ((/\d{3,}|\b\d+\s*mil\b/.test(nr) && !/\bkm\b/.test(nr))) return true;
  // «2 lkgroz», «el 20 voy a querer», «para el 7 de diciembre»: cantidades y fechas.
  if (/^\d{1,2}\s+(?!de\b)\p{L}/u.test(nr) || /\b(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|setiembre|septiembre|octubre|noviembre|diciembre|querer|quiero|voy)\b/.test(nr) && /\b(?:para|el|voy|quiero|querer)\b/.test(nr)) return true;
  if (/^(?:para|pa)\s+(?:el|la|los|las|un|una|mi|mis|su|todos|ree?\s*venta|reventa|negocio|medir|mirar|usar|enviar\w*|regalar|regalo|que|cuando|ver|probar|aser|hacer|controlar|dentro|eladera|heladera|ustedes\w*)/.test(nr)) return true;
  if (/\b(?:reventa|negocio|foto|fotos|video|viedeo|medida|medidas|precio|combo|opcion|opcao|paquete|producto|accesorios|presion|vuelto|explicar|conecta|tarda|fuerte|largo|tamano|color|modelo|garantia|stock|disponible|funciona|sirve|incluye|trae|viene|cuanto|cusnto|cual|donde|cuando|porque|como|mes|semana|quincena|cobro|sueldo|despues|luego|ahora|trabajando|ocupado|ninguno|todos|tambien|entiendo|ok|bueno|buemo|gracias|graciass|interesa|deliveri|delivery|deliberi|transportadora|carne|verduras|wifi|vehiculo|equivocando|economico|avisar|cualquier|momento|eres|chica|tarraja|taladro|rosca|glucometro|perdon|escribi|enviame|veo|somo|somos|tiensa|tienda|vende|junos|set|real|esa|este|esta)\b/.test(nr)) return true;
  if (looksLikePersonName(text)) return true;
  return false;
}

export function isNonCityPhrase(text:string):boolean{
  const n=norm(text);
  if (/\b(?:tsi|transportadora|transportista|encomienda|nasa|rutaexpress)\b/.test(n)) return true;
  // Colores, cortesías y reacciones sueltas no son lugares («Marrón», «Igualmente»).
  // «Estoy en Paraguay», «acá en el país»: no nombran una ciudad.
  if (/\b(?:paraguay|pais|estoy|aca|aqui|ahi|interior)\b/.test(n) && !findParaguayPlace(text)) return true;
  if (/^(?:negro|negra|blanco|blanca|marron|rojo|roja|azul|verde|rosa|rosado|gris|beige|dorado|plateado|celeste|amarillo|lila|violeta)$/.test(n) ||
      /\b(?:igualmente|genial|excelente|reaction|okey|oki|gracia|grasias|adios|chau)\b/.test(n)) return true;
  return !n || /\b(?:paga|pago|pagar|pagas|recibir|contra ?entrega|anticipado|transferencia|efectivo|envio|gratis|delivery|precio|costo|cuanto|quiero|gracias|hola|buenas|buen dia|si|no|ok|dale|listo|perfecto|litros?|caja|cajas|unidad|unidades|pedido|confirmo|cuando|como|donde|tienen|hacen|llega|casa|domicilio)\b/.test(n) ||
    // Opiniones o frases comunes («Es un poco alto», «O no», «muy caro») no son ciudades.
    /\b(?:es|son|un|una|poco|muy|mas|menos|alto|alta|caro|cara|barato|solo|nomas|o|que|eso|esto|todo|nada|algo|ya|pero|porque|bueno|mejor|igual|creo|puede|hay|tengo|necesito|me|te|lo|le|mi|tu)\b/.test(n);
}

/**
 * Ciudad de ENTREGA que el cliente ya nombró en sus últimos mensajes («A Lambaré
 * cuánto sería el delivery», «soy de Pedro Juan»), aunque todavía no haya elegido
 * producto o haya mandado después un GPS. La modalidad sale SOLO de la cobertura
 * del entrenamiento del vendedor; la geografía solo identifica la ciudad.
 */
export function declaredCityFromTexts(training: AiContext["training"], texts: string[]):
  {city:string; department:string; listed:Coverage|null} | null {
  const coverage = parseCoverage(training);
  for (const raw of [...texts].reverse()) {
    const text = String(raw ?? "").trim();
    if (!text || /https?:\/\//i.test(text) || /^\s*(?:\[|📍|COMPROBANTE)/i.test(text) || text.length > 240) continue;
    const n = norm(text);
    // Preguntas por la tienda («¿de dónde son?», «¿están en Luque?») no son destino.
    if (/\b(?:ustedes|uds|su local|tienen local|donde (?:estan|quedan|queda)|de donde son)\b/.test(n)) continue;
    const deliveryCue = /[¿?]/.test(text) || /\b(?:delivery|deliveri|delivari|envio|envios|envian|envias|llega|llegan|llegaria|cobertura|entrega|entregan|mandan|para|soy de|vivo en|estoy en|ciudad|cuanto (?:sale|seria|cuesta|cobran))\b/.test(n);
    // Sin señal de envío, solo cuenta si el mensaje ES la ciudad («Lambaré», «de Limpio»),
    // para no confundir «lo quiero limpio» con la ciudad de Limpio.
    const hitCity = cityIn(text, coverage);
    const bare = n.replace(/^(?:de|para|en|a|soy de|desde)\s+/, "").trim();
    const listed = hitCity && (deliveryCue || [hitCity.city, ...hitCity.aliases].some(a => norm(a) === bare)) ? hitCity : null;
    if (listed) return {city:listed.city, department:listed.department, listed};
    // «B. San Alfredo», «Barrio Obrero», «Compañía…»: es un BARRIO de la ciudad ya dicha, no otra
    // ciudad homónima (caso real: CDE con contraentrega pasó a «San Alfredo, Concepción» anticipado).
    if (/^(?:b|bo|barrio|bario|varrio|compania|cia|zona|asentamiento|loteamiento)\b/.test(n)) continue;
    const geo = findParaguayPlace(text);
    if (geo) {
      const inList = cityIn(geo.city, coverage) ?? verifiedCoverage(geo.city, geo.department, coverage);
      return {city:inList?.city ?? geo.city, department:inList?.department ?? geo.department, listed:inList};
    }
  }
  return null;
}

/** Aplica al estado la ciudad declarada con la modalidad de la cobertura del vendedor. */
export function applyDeclaredCity(state: SaleState, hit: {city:string; department:string; listed:Coverage|null}, training: AiContext["training"]) {
  state.city = hit.city; state.department = hit.department; state.cityVerified = true;
  state.coverageStatus = hit.listed?.active ? "covered" : "uncovered"; state.pendingPlace = null;
  const policy = deliveryPolicyForCity(state.city, state.department, training);
  if (policy?.paymentMethod) state.paymentMethod = policy.paymentMethod;
  else if (!hit.listed?.active && sellerAllowsNationwideAdvance(training)) state.paymentMethod = "anticipado";
  normalizeNoShipping(state, training);
}

export function cityIn(text:string, coverage:Coverage[]): Coverage | null {
  const hit = cityInList(text, coverage);
  // «Barrio San Miguel», «Zona Santa Rosa», «Compañía Itá»: es el BARRIO, no la ciudad.
  if (hit) {
    const n = ` ${norm(text)} `;
    if ([hit.city, ...hit.aliases].some(a => norm(a) &&
        new RegExp(` (?:barrio|bario|varrio|b|compania|cia|zona|asentamiento|loteamiento) ${norm(a).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `).test(n)))
      return null;
  }
  // «Jorge Andrés Maciel», «Escobar», «la de Santiago»: ciudades que también son
  // apellidos o palabras comunes solo cuentan con una señal clara de lugar.
  // «Piquete cué - Limpio» / «Piquete Cue, Limpio»: la ciudad como parte separada también es señal clara.
  const separatedPart = (a: string) => text.split(/\s*[-–—,/|]\s*/).some(part => norm(part) === norm(a));
  // «San Lorenzo Barcequillo»: la ciudad junto a un barrio conocido de ESA ciudad es señal clara.
  const padded = ` ${norm(text)} `;
  const twoNames = hit ? [hit.city, ...hit.aliases].filter(a => norm(a).length >= 3 && padded.includes(` ${norm(a)} `)).length >= 2 : false;
  if (hit && isAmbiguousPlaceName(hit.city) && !hasPlaceCue(text) && !twoNames &&
      ![hit.city, ...hit.aliases].some(a => norm(a) === norm(text) || separatedPart(a))) return null;
  return hit;
}

function cityInList(text:string, coverage:Coverage[]): Coverage | null {
  const normalized=norm(text);
  // Typing/voice aliases for "Ciudad del Este" ("ciudad de leste", "CDE").
  // Only resolve a location present in this SELLER's current coverage table.
  const cdeTypo= /\b(?:ciudad\s+de\s+leste|ciudad\s+del\s+este|ciudad\s+de\s+este|ciudad\s+deleste|cde)\b/.test(normalized);
  if(cdeTypo){
    const allowed=coverage.filter(place=>norm(place.city)==="ciudad del este" && norm(place.department)==="alto parana");
    if(allowed.length===1)return allowed[0];
  }
  // Preguntas sobre pago no son declaraciones de una ciudad.
  if (!normalized || /^(?:se paga|puedo pagar|pago al recibir|es contra entrega|envio gratis|cuanto cuesta)/.test(normalized)) return null;
  const exact=coverage.filter(c=>[c.city,...c.aliases].some(alias=>{
    const n=norm(alias);
    return n.length>=3 && (` ${normalized} `.includes(` ${n} `));
  }));
  // Tolerar errores de tipeo (ej. "Ñmby" -> Ñemby): 1 letra de diferencia en
  // nombres de 4+ letras, comparando palabra por palabra o grupos de palabras.
  const words=normalized.split(" ");
  const near=(a:string,b:string)=>{
    if(Math.abs(a.length-b.length)>1)return false;
    const d:number[][]=Array.from({length:a.length+1},(_,i)=>[i,...Array(b.length).fill(0)]);
    for(let j=1;j<=b.length;j++)d[0][j]=j;
    for(let i=1;i<=a.length;i++)for(let j=1;j<=b.length;j++)
      d[i][j]=Math.min(d[i-1][j]+1,d[i][j-1]+1,d[i-1][j-1]+(a[i-1]===b[j-1]?0:1));
    return d[a.length][b.length]<=1;
  };
  // Palabras comunes que distan 1 letra de una ciudad («alto» → Altos) no son ciudades.
  const COMMON=new Set(["alto","alta","altas","caro","cara","limpia","limpie","luego","pila","ita","yaguar","nueva","nuevo","franco","villa","santa","santo"]);
  const hits=exact.length?exact:coverage.filter(c=>[c.city,...c.aliases].some(alias=>{
    const n=norm(alias); if(n.length<4)return false;
    const size=n.split(" ").length;
    for(let i=0;i+size<=words.length;i++){
      const cand=words.slice(i,i+size).join(" ");
      if(COMMON.has(cand) || (n.endsWith("s") && cand===n.slice(0,-1)) || cand.length<4) continue;
      if(near(cand,n))return true;
    }
    return false;
  }));
  // Una ciudad registrada varias veces (por ejemplo, alias y sección) es una
  // coincidencia única SOLO cuando el departamento también coincide.
  const unique = hits.filter((c, i) => hits.findIndex(x=>norm(x.city)===norm(c.city) && norm(x.department)===norm(c.department))===i);
  return unique.length===1?unique[0]:null;
}
/** Solo usar para ciudad/departamento devueltos por geocodificación confiable. */
export function verifiedCoverage(city:string, department:string, coverage:Coverage[]):Coverage|null {
  const ci=norm(city), dep=norm(department);
  // Asunción figura en la planilla como "Distrito Capital", pero se guarda como Central.
  const capitalDeps=["asuncion","distrito capital","capital","central"];
  const depEquivalent=(a:string,b:string)=>a===b || (ci==="asuncion" && capitalDeps.includes(a) && capitalDeps.includes(b));
  const matches=coverage.filter(c => [c.city,...c.aliases].some(a=>norm(a)===ci) && depEquivalent(norm(c.department),dep));
  return matches.length===1 ? matches[0] : null;
}
function selectProduct(ctx:AiContext,text:string):Product|null {
  const n=norm(text);
  const candidates=ctx.products.filter(p=>[p.name,...(p.keywords??[])].some(x=>{
    const k=norm(x);return k.length>=4&&` ${n} `.includes(` ${k} `);
  }));
  return candidates.length===1?candidates[0]:null;
}
function selectOption(text:string, options:Option[], awaiting=false):Option|null {
  if (options.length===1) return options[0];
  const n=norm(text);
  // Las cajas son presentaciones comerciales (no contar los soportes internos).
  // «Quiero 1», «Una caja» y «1 caja» indican el mismo paquete si existe
  // UNA única presentación de una caja.
  const boxes = options.every(o => /\b(?:caja(?:s)?|pack(?:s)?|combo(?:s)?)\b/.test(norm(o.label)));
  if (boxes) {
    const boxWords: Record<string,number> = {un:1,uno:1,una:1,dos:2,tres:3,cuatro:4};
    const boxMatch = n.match(/^(?:(?:quiero|dame|llevo|mandame|necesito|pido|me llevo)\s+)?(\d{1,2}|un|uno|una|dos|tres|cuatro)(?:\s+(?:caja(?:s)?|pack(?:s)?|combo(?:s)?|quiero|nomas|por favor))?$/)
      ?? n.match(/^(?:el|la)\s+de\s+(\d{1,2})\s+caja(?:s)?$/);
    if (boxMatch) {
      const count=boxWords[boxMatch[1]]??Number(boxMatch[1]);
      const selectedBoxes=options.filter(o=>{
        const label=norm(o.label);
        const number=label.match(/\b(\d{1,2}|un|una|uno|dos|tres|cuatro)\s+caja(?:s)?\b/);
        return number && (boxWords[number[1]]??Number(number[1]))===count;
      });
      if(selectedBoxes.length===1)return selectedBoxes[0];
    }
  }
  // Un pedido de 1 o 2 unidades es selección del paquete comercial,
  // incluso cuando el estado "awaiting=variant" aún no se persistió.
  // No hacer esto para etiquetas de capacidad como "2 litros".
  const packages = options.every(o => /\b(?:unidad(?:es)?|piezas?)\b/.test(norm(o.label)));
  if (packages) {
    const wordNumbers: Record<string, number> = {un:1,uno:1,una:1,dos:2,tres:3,cuatro:4,cinco:5};
    const numberPhrase = n.match(/^(?:(?:yo\s+)?(?:quiero|dame|llevo|mandame|necesito|pido|me llevo|quiero llevar)\s+)?(\d{1,3}|un|uno|una|dos|tres|cuatro|cinco)(?:\s+(?:unidad(?:es)?|piezas?|quiero|por ahora|nom[aá]s|nada mas|por favor))?$/)
      ?? n.match(/^(?:(?:bien|ok|okey|dale|si|listo|perfecto)\s+)?(?:(?:yo\s+)?(?:quiero|quisiera|dame|llevo|mandame|necesito|pido|me llevo|quiero llevar|prefiero|elijo|voy a llevar)\s+)?(?:(?:el|la|los|las)\s+de|el|la|(?:la\s+)?(?:promo|promocion|opcion|oferta)\s+de)\s+(\d{1,3}|un|uno|una|dos|tres|cuatro|cinco)(?:\s+unidad(?:es)?)?(?:\s+(?:por favor|nomas|nada mas|gracias))?$/)
      ?? n.match(/^(?:(?:bien|ok|okey|dale|si|listo|perfecto)\s+)(?:(?:yo\s+)?(?:quiero|dame|llevo|mandame|necesito|pido|me llevo|prefiero|elijo)\s+)?(\d{1,3}|un|uno|una|dos|tres|cuatro|cinco)(?:\s+unidad(?:es)?)?$/)
      ?? n.match(/^(\d{1,3}|un|uno|una|dos|tres|cuatro|cinco)\s+(?:quiero|por ahora|nomas|nada mas)$/);
    if (numberPhrase) {
      const count = wordNumbers[numberPhrase[1]] ?? Number(numberPhrase[1]);
      const selectedPackages = options.filter(o => o.quantity === count);
      if (selectedPackages.length === 1) return selectedPackages[0];
    }
    // Mensaje corto con UN solo número: «3 seria», «serían 3», «entonces 2 nomás».
    // El número es la opción del paquete, salvo que hable de hora, días o dinero.
    const words = n.split(" ");
    const numbers = words.filter(w => /^\d{1,3}$/.test(w) || (w in wordNumbers && w !== "un"));
    if (words.length <= 4 && numbers.length === 1 &&
        !/\b(?:litros?|lts?|kg|kilos?|mil|gs|guaranies|hs|horas?|tarde|manana|noche|dias?|semanas?|cuotas?|meses|anos?|veces)\b/.test(n)) {
      const count = wordNumbers[numbers[0]] ?? Number(numbers[0]);
      const selectedPackages = options.filter(o => o.quantity === count);
      if (selectedPackages.length === 1) return selectedPackages[0];
    }
  }
  const matches=options.filter(o=>{
    const label=norm(o.label), specific=units(label);
    if(specific){const digits=specific[0].match(/\d+(?:[.,]\d+)?/)?.[0]??"";
      const unit=specific[0].replace(/^[\d.,\s]+/,"");
      if(new RegExp(`\\b${digits}\\s*(?:${unit}|litros?|lts?|l)\\b`).test(n))return true;
      if(awaiting && new RegExp(`^(?:el|la|de|el de|la de|quiero el de|quiero la de)\\s+${digits}$`).test(n))return true;
      return false;
    }
    return label.length>=3&&` ${n} `.includes(` ${label} `);
  });
  if(matches.length===1)return matches[0];
  if(awaiting || packages){
    // Precio escrito por el cliente: «el de 179.900», «179900», «Gs 179.900».
    // Exigir una sola opción coincidente; nunca tomar montos parciales.
    const priceNumbers = (text.match(/\d[\d.,]*/g) ?? [])
      .map(x => Number(x.replace(/[^0-9]/g, "")))
      .filter(x => Number.isFinite(x));
    const byPrice = options.filter(o => priceNumbers.includes(Math.round(o.price)));
    if (byPrice.length === 1) return byPrice[0];
    // Si las variantes son paquetes de unidades («1 unidad», «2 unidades»),
    // «uno quiero» y «1» eligen el paquete. NO aplicar a «2 litros».
    const unitOptions = options.every(o => /\b(?:unidad(?:es)?|piezas?)\b/.test(norm(o.label)));
    if (unitOptions) {
      const unitWord: Record<string,number>={un:1,uno:1,una:1,dos:2,tres:3,cuatro:4,cinco:5};
      const m=n.match(/^(?:(?:quiero|dame|llevo|mandame|necesito|pido)\s+)?(\d{1,3}|un|uno|una|dos|tres|cuatro|cinco)(?:\s+(?:quiero|unidad(?:es)?|piezas?|por favor))?$/);
      if(m){const count=unitWord[m[1]]??Number(m[1]);
        const byCount=options.filter(o=>o.quantity===count && /\b(?:unidad(?:es)?|piezas?)\b/.test(norm(o.label)));
        if(byCount.length===1)return byCount[0];
      }
    }
    const ordinal=n.match(/^(?:opcion|alternativa|presentacion)\s+(\d+)$/);
    if(ordinal)return options[Number(ordinal[1])-1]??null;
  }
  return null;
}
function countOf(text:string, expecting:boolean):number|null {
  const n=norm(text);
  const word:Record<string,number>={un:1,uno:1,una:1,dos:2,tres:3,cuatro:4,cinco:5,seis:6};
  // Una corrección explícita prevalece sobre cantidades antiguas.
  const correction=n.match(/\b(?:solo|solamente|nomas|nada mas)\s+(un|uno|una|\d{1,2})\s*(?:quiero|llevo|pido)?\b/);
  if(correction){const v=word[correction[1]]??Number(correction[1]);if(Number.isInteger(v)&&v>0&&v<=25)return v;}
  const patterns=[
    /\b(\d{1,3}|un|uno|una|dos|tres|cuatro|cinco|seis)\s*(?:unidad(?:es)?|piezas?)\b/,
    /\b(?:el|la|los|las)\s+de\s+(\d{1,3}|un|uno|una|dos|tres|cuatro|cinco|seis)\b(?![.,\s]?\d)(?!\s*(?:mil|k|gs|guaranies|lucas)\b)/,
    /\b(?:quiero|llevo|dame|necesito|mandame|pido)\s+(\d{1,3}|un|uno|una|dos|tres|cuatro|cinco|seis)\b/,
    /\bcada\s+(?:uno|una)\b[\s,.;y]*(\d{1,2}|dos|tres|cuatro|cinco|seis)\b/,
    /\b(\d{1,2}|dos|tres|cuatro|cinco|seis)\s+(?:cajas?|packs?|juegos?)\b/
  ];
  let m:RegExpMatchArray|null=null;
  for(const re of patterns){m=n.match(re);if(m)break;}
  if(!m && expecting)m=n.match(/^(\d{1,3}|un|uno|una|dos|tres|cuatro|cinco|seis)$/)??n.match(/(?:^|,)\s*(dos|tres|cuatro|cinco|seis)\s*$/);
  if(!m)return null;
  // No confundir 20 metros, 300 LED, 10 litros o capacidades con cantidad.
  const tail=n.slice((m.index??0)+m[0].length);
  if(/^\s*(?:metros?|mts?|m|led|litros?|lts?|l|cm|mm|kg|kilos?|gramos?|g)\b/.test(tail))return null;
  const num=word[m[1]]??Number(m[1]);return Number.isInteger(num)&&num>0&&num<=25?num:null;
}
/** Palabras que indican lugar, horario o pedido: nunca forman parte de un nombre. */
const NOT_A_NAME=/\b(?:ahora|despues|luego|manana|hoy|pasado|voy|vamos|sali(?:r|endo|go|mos|dr[eé])|vuelvo|regreso|puedo|tengo|estare|estaria|espera|esperame|avisar|hablamos|llevar|pasar|cuando|estoy|estamos|en|aeropuerto|trabajo|oficina|empresa|salgo|almorzar|almuerzo|horas?|hs|hasta|desde|avisa|avisame|avisas|traigas|traer|trae|aca|aqui|alla|cerca|frente|casa|shopping|colegio|hospital|terminal|cada|unidades?|cajas?)\b/;
const PLACE_REF=/\b(?:aeropuerto|trabajo|oficina|empresa|shopping|colegio|escuela|universidad|hospital|sanatorio|terminal|supermercado|estacion|iglesia|plaza|frente|al lado|esquina|casi)\b/;
const SCHEDULE_REF=/\b(?:\d{1,2}\s*(?::|\.|h)\s*\d{2}|\d{1,2}\s*(?:hs|horas?)|de\s+\d{1,2}\s+a\s+\d{1,2}|hasta\s+las|almorzar|almuerzo|salgo|horario)\b/;
/** Mensaje que solo indica horario (p. ej. «Salgo a almorzar 12:30 a 13:30»). */
export function isScheduleOnly(text:string):boolean {
  const n=norm(text);
  return SCHEDULE_REF.test(n) && !PLACE_REF.test(n) && !/\b(?:calle|avenida|av|ruta|barrio|casa|nro|numero)\b/.test(n) && !/https?:\/\//.test(text);
}
export function isPlaceReference(text:string):boolean { return PLACE_REF.test(norm(text)); }
function humanName(text:string, expecting:boolean):string|null {
  const cleaned=text.trim().replace(/^(?:me llamo|mi nombre es|soy)\s+/i, "").replace(/\s+soy\s*$/i, "").trim();
  if(NOT_A_NAME.test(norm(cleaned)))return null;
  if (/^(?:para|en|a|hacia|desde|ciudad|vivo|estoy|enviar|entregar)\b/.test(norm(cleaned)))return null;
  if(!expecting&&!/^(?:me llamo|mi nombre es)\s+/i.test(text))return null;
  if(!/^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+(?:[\s'-]+[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+){1,5}$/.test(cleaned))return null;
  if(/\b(?:pago|pagos|pagar|pago al recibir|recibir|recibo|transferencia|transferir|efectivo|contado|contra|contraentrega|deposito|giro|comprobante|tarjeta|cuota|cuotas|envio|delivery|direccion|dirección|avenida|avda|calle|si|no|ok|dale|listo|gracias|hola|buenas|precio|costo|cuanto|foto|disponible|unidad|und|quiero|tenes|tienen)\b/i.test(norm(cleaned)))return null;
  if(/\b(?:quiero|litros|gracias|buenas|cuanto|cuando|llegaria|llega|entrega|pedido|precio|ciudad|calle|preguntando|garantia|tarda|demora|necesito|saber|como|donde|favor|dale|ok|esta|bien|si|no|perfecto|listo|ubicacion|maps|numero|direccion)\b/i.test(cleaned))return null;
  return cleaned;
}
/** Extrae solo información reconocible, sin adivinar nombres o domicilios. */
function extractCheckoutDetails(raw:string, expecting:boolean, city?:string|null):{name?:string;street?:string;alternatePhone?:string} {
  const text=raw.trim();
  if(!expecting || !text || /[¿?]/.test(text) || /^(?:s[ií]|dale|ok|claro|perfecto|est[aá] bien|gracias|por favor|listo)(?:\s|[!.]|$)/i.test(text)) return {};
  const output:{name?:string;street?:string;alternatePhone?:string}={};
  // WhatsApp: si se incluye un número secundario, es opcional. Nunca se exige.
  const phone=text.match(/(?:otro\s+n[uú]mero|n[uú]mero\s+alternativo|tel[eé]fono\s+alternativo|contacto\s+alternativo)\s*(?::|es)?\s*(\+?\d[\d\s-]{7,17}\d)/i);
  if(phone) output.alternatePhone=phone[1].replace(/[^\d+]/g, "");
  // Teléfono suelto en su propia línea (p. ej. «0981-385913»); nunca la cédula.
  if(!output.alternatePhone) {
    const bare=(text.split(/[\n;]+/).map(t=>t.trim()).find(t=>/^\+?0?\d[\d\s-]{6,}$/.test(t)) ?? null);
    if(bare) output.alternatePhone=bare.replace(/[^\d+]/g, "");
  }
  const cleaned=text.replace(/(?:otro\s+n[uú]mero|n[uú]mero\s+alternativo|tel[eé]fono\s+alternativo|contacto\s+alternativo)\s*(?::|es)?\s*\+?\d[\d\s-]{7,17}\d/ig, "").trim();
  // Admite: "Juan Pérez, calle ...", "Soy Juan Pérez, vivo en ...", y campos etiquetados.
  const nameLabel=cleaned.match(/(?:(?:mi\s+)?nombre(?:\s+y\s+apellido)?\s*[:=.\-]\s*|me\s+llamo\s+|soy\s+)([A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+(?:[ '-]+[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+){1,4})(?=\s*[,;\n]|\s+(?:direcci[oó]n|calle|av(?:enida)?\.?|vivo\s+en)\b|$)/i);
  // Un punto seguido de otra oración puede separar nombre y domicilio: "Bernardino Roa. Maskoy 1364".
  const parts=cleaned.split(/[,;\n]+|\.\s+(?=[A-Za-zÁÉÍÓÚÜÑáéíóúüñ])/).map(t=>t.trim()).filter(Boolean);
  const first=parts[0]?.replace(/^(?:mi\s+nombre\s+es|nombre\s*[:=-]|soy)\s*/i, "");
  const rawName=nameLabel?.[1] || (first && humanName(first,true) ? first : null);
  if(rawName && humanName(rawName,true) && !(city && norm(rawName)===norm(city))) output.name=rawName.trim();
  let addr=cleaned.match(/(?:direcci[oó]n\s*[:=-]\s*|vivo\s+en\s+)(.+)$/i)?.[1]?.trim();
  if(!addr && parts.length>1 && output.name) {
    // Nunca tomar la cédula, un teléfono suelto ni la propia ciudad como dirección.
    const rest=parts.slice(1).filter(t=>!/^(?:\b(?:ci|c[eé]dula|c\.?\s*i\.?)\b|\+?0?\d[\d\s.-]*$)/i.test(t) && !(city && norm(t)===norm(city)));
    if(rest.length) addr=rest.join(", ");
  }
  if(!addr && !output.name && /\b(?:calle|avenida|av\.|ruta|barrio|casa|frente|esquina|casi)\b/i.test(cleaned)) addr=cleaned;
  const map=cleaned.match(/https?:\/\/(?:www\.)?(?:maps\.app\.goo\.gl|goo\.gl\/maps|google\.[^\s/]+\/maps|maps\.google\.[^\s/]+)\/[^\s,;]+/i);
  if(map) addr=[addr && !addr.includes(map[0]) ? addr : null, map[0]].filter(Boolean).join(" | ");
  if(addr) {
    addr=addr.replace(/(?:otro\s+n[uú]mero|contacto\s+alternativo)\s*[:=-]?.*$/i,"").trim();
    if(addr.length>=8 && !isScheduleOnly(addr) && !/^(?:no\s+tengo|no\s+hay|no\s+se)$/i.test(addr)) output.street=addr;
  }
  return output;
}

function priceFor(p:Product,option:Option|null,quantity:number):number|null {
  if(option){
    // En product_prices.quantity está la cantidad de unidades de un paquete.
    // No se interpreta como capacidad en litros.
    if(quantity===option.quantity)return option.price;
    const exact=opts(p).find(o=>o.quantity===quantity && norm(o.label)===norm(option.label));
    if(exact)return exact.price;
    if(option.quantity===1)return option.price*quantity;
    return null; // Paquete de N unidades: no inventar precio para cantidad distinta.
  }
  const n=Number(p.promo_price??p.price);return n>0?n*quantity:null;
}
/** Nombres de pila frecuentes en Paraguay: distinguen «David Alcaraz» de una localidad. */
const COMMON_FIRST_NAMES = new Set(("juan jose maria ana luis carlos jorge miguel pedro pablo david daniel diego marcos mario " +
  "fernando francisco javier sergio victor hugo oscar ramon ruben raul ricardo roberto rodrigo gustavo gabriel german " +
  "eduardo enrique emilio ernesto hector ivan jesus julio lucas manuel martin mateo nicolas osvaldo pastor alberto alejandro " +
  "andres antonio arnaldo blas cesar cristian derlis edgar elias fabian felix gerardo gilberto gonzalo ignacio isaac " +
  "matias mauricio nelson nestor norberto orlando richard samuel sebastian silvio teodoro tomas valentin walter " +
  "adriana alicia andrea angela beatriz blanca carmen carolina celeste claudia cristina diana elena elizabeth estela " +
  "fatima gabriela gladys graciela isabel jessica johana josefina julia laura leticia liliana lorena lourdes lucia luz " +
  "marcela margarita mariana marta melina mirian miriam monica nancy natalia nelly noelia norma olga pamela patricia paola " +
  "raquel rocio rosa rosana ruth sandra sara silvia sofia sonia susana teresa valeria veronica viviana yolanda zulma").split(" "));

/** «Juan antonio ruiz diaz»: parece un nombre de persona (nombre de pila conocido + 1 a 3 palabras). */
export function looksLikePersonName(text: string): boolean {
  const t = String(text ?? "").trim();
  return /^[\p{L}]+(?:\s+[\p{L}]+){1,4}$/u.test(t) && COMMON_FIRST_NAMES.has(norm(t).split(" ")[0]) && !findParaguayPlace(t);
}

/** Política configurable por workspace: nunca aplica globalmente a otras tiendas. */
export function sellerUsesFirstOffer(ctx: Pick<AiContext, "training">): boolean {
  return ctx.training.some(entry => /(?:usar|utilizar|aplicar|seleccionar|tomar|asumir)\s+(?:autom[aá]ticamente\s+)?(?:la\s+)?primera\s+(?:promoci[oó]n|opci[oó]n|oferta)/i.test(entry.content));
}

/**
 * «El de tres litros», «dos kilos», «cinco metros»: un número en letras seguido de una
 * medida es la PRESENTACIÓN (variante), no la cantidad de unidades. Se pasa a cifra
 * («3 litros») para que todas las reglas lo traten igual que «el de 3 litros».
 */
export function measureWordsToDigits(text: string): string {
  const nums: Record<string, string> = { un: "1", uno: "1", una: "1", medio: "0.5", dos: "2", tres: "3", cuatro: "4", cinco: "5", seis: "6",
    siete: "7", ocho: "8", nueve: "9", diez: "10", doce: "12", quince: "15", veinte: "20" };
  return String(text ?? "").replace(
    /\b(un|uno|una|medio|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|quince|veinte)\s+(litros?|lts?|lt|l|kilos?|kg|kgs|gramos?|gr|g|ml|metros?|mts?|cm|mm|pulgadas?|watts?|w|gb|mah|velocidades|niveles|pisos|puertas|cajones)\b/gi,
    (_m, w: string, unit: string) => `${nums[w.toLowerCase()] ?? w} ${unit}`)
    // «quiero dos del de 3 litros» → «quiero 2 de 3 litros» (cantidad + presentación).
    .replace(/\b(un|uno|una|dos|tres|cuatro|cinco|seis|\d{1,2})\s+(?:del\s+de|de\s+el|del|de\s+los|de\s+las)\s+(?=\d+(?:[.,]\d+)?\s*[a-z])/gi,
      (_m, w: string) => `${nums[w.toLowerCase()] ?? w} de `);
}

export function advanceRuleSale(ctx:AiContext, text:string, existing:SaleState={}, mediaPath?:string|null, sharedLocationUrl?:string|null):SaleStep|null {
  text = measureWordsToDigits(text)
    // «Quiero solo una vez», «pedí dos veces»: hablan de cuántas veces pidió, no de unidades.
    .replace(/\b(?:un|una|dos|tres|cuatro|cinco|\d{1,2})\s+(?:vez|veces)\b/gi, " ");
  // «Dos cajas de 100 unidades», «2 paquetes de 50 parches»: el número que cuenta es el de
  // CAJAS (2), no lo que trae cada caja (caso real: quedó «100 unidades» y ₲ 6.995.000).
  {
    const words: Record<string, string> = { un: "1", una: "1", uno: "1", dos: "2", tres: "3", cuatro: "4", cinco: "5", seis: "6" };
    text = text.replace(/\b(\d{1,2}|una?|uno|dos|tres|cuatro|cinco|seis)\s+(caj(?:a|as|ita|itas)|paquetes?|packs?|bolsas?|sobres?|kits?|juegos?|sets?|frascos?|tubos?|rollos?)\s+(?:de|con|x)\s+\d{2,4}\s*(?:unidades?|u\b|parches?|piezas?|pzs?|tiras?|cintas?)?/gi,
      (_m, n: string) => `${words[n.toLowerCase()] ?? n} unidades `);
  }
  // Una cantidad absurda que quedó guardada no puede trabar el chat: se descarta y se vuelve a preguntar.
  if (Number(existing.quantity) > 50) existing = { ...existing, quantity: null, optionId: null, cartLines: undefined, awaiting: "variant" };
  // Audios: la transcripción suele confundir «litros» con «libros».
  if (/\blibros?\b/i.test(text) && ctx.products.some(p=>/litro/i.test(JSON.stringify(p)))) {
    text = text.replace(/\blibro(s?)\b/gi, "litro$1");
  }
  // Un mensaje (sobre todo un audio) puede traer ciudad + dirección Y además una
  // pregunta («¿Cuándo me traen?»). Guardar los datos de la parte afirmativa;
  // la IA igual responde la pregunta con el mensaje completo.
  if (/[¿?]/.test(text) && !/https?:\/\//i.test(text)) {
    const declarative = text
      .replace(/¿[^?]*\?/g, " ")
      .split(/(?<=[.!\n])/)
      .filter(part => !/\?\s*$/.test(part.trim()))
      .join(" ")
      .replace(/\s+/g, " ").trim();
    if (declarative.length >= 3 && !/[¿?]/.test(declarative)) {
      return advanceRuleSale(ctx, declarative, existing, mediaPath, sharedLocationUrl);
    }
  }
  const n=norm(text);
  const isNudge = /^[\s¿?!.¡]+$/.test(text) || /^(?:me responden|me respondes|siguen ahi|seguimos|y entonces)$/i.test(n);
  if ((!n && !isNudge) || /^\[?(?:audio|video|sticker)/.test(n))return null;
  // Barrera adicional: una pregunta nunca se almacena como nombre o dirección,
  // incluso si está pendiente un dato personal. El enrutador híbrido la atenderá.
  if ((!isNudge && /[¿?]/.test(text) && !/https?:\/\//i.test(text)) || /\b(?:cuando me llega|cuando me llegaria|cuando llegaria|cuando entregan|cuando me entregan|cuanto tarda|cuanto demora|te estoy preguntando|dime el precio|decime el precio|y el precio|que garantia|tiene garantia)\b/.test(n)) return null;
  // Consultas de delivery no deben disparar la selección de variantes.
  if (/\b(?:delivery|delibery|delibari|envio|entrega|flete)\b/.test(n) &&
      /\b(?:cuando|cuanto|cuantos|cuanta|sale|seria|costo|precio|tarda|demora|llega|llegaria)\b/.test(n)) return null;
  // No transformar consultas o solicitudes de un humano en datos de compra.
  if (/\b(?:supervisor|asesor|persona real|atencion humana|reclamo|no me da confianza|ya te dije|no quiero repetir)\b/.test(n)) return null;
  let s:SaleState={...existing};
  // Una ubicación GPS válida pertenece a esta conversación; no es un nombre ni una ciudad.
  const gpsUrl = sharedLocationUrl || (text.match(/https?:\/\/www\.google\.com\/maps\/search\/\?api=1&query=-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?/i)?.[0] ?? null);
  if (gpsUrl) s.locationUrl = gpsUrl;
  // El texto leído de un comprobante o de una imagen («Concepto: ALARGUE CANILLA»)
  // nunca cambia el producto de la venta en curso.
  const fromMedia=/^\s*(?:\[(?:imagen|documento)\]\s*)?COMPROBANTE\b/i.test(text) || /^\s*\[(?:imagen|documento)\]/i.test(text);
  const requestedMulti = !fromMedia ? (resolveExplicitMultiProductCart(text,ctx.products) ??
    resolveContextualMultiProductCart(text,ctx.products,s.productId)) : null;
  const direct=fromMedia && s.productId ? null : selectProduct(ctx,text);
  const addOnCue=/^(?:y\s+|tambien\s+|ademas\s+|agregame\s+|agrega\s+|sumale\s+|sumame\s+)/.test(n);
  const namedAddition=addOnCue && !fromMedia ? resolveNamedProductLine(text,ctx.products) : null;
  if (requestedMulti) {
    // A named multi-product selection is one cart, NOT an unrelated new checkout.
    s={...s,productId:requestedMulti[0].productId,optionId:requestedMulti[0].optionId,
      multiProductLines:requestedMulti,cartLines:undefined,
      quantity:requestedMulti.reduce((n,line)=>n+line.quantity,0)};
  } else if(namedAddition && s.productId && namedAddition.productId!==s.productId
      && !s.multiProductLines?.some(line=>line.productId===namedAddition.productId)){
    // "Y un cepillo" after "1 caja de bases": one purchase with two distinct lines.
    const first=s.multiProductLines?.length ? s.multiProductLines : (
      s.optionId && Number(s.quantity)>0
        ? [{productId:s.productId,optionId:s.optionId,quantity:Number(s.quantity)}] : []
    );
    const combined=[...first,namedAddition];
    if(first.length && !s.cartLines?.length && resolveCartPricing(combined,ctx.products)){
      s={...s,multiProductLines:combined,quantity:combined.reduce((sum,line)=>sum+line.quantity,0)};
    }else{
      // Insufficient evidence for a line: retain the original checkout and ask.
      s.awaiting="variant";
    }
  } else if (direct && direct.id!==s.productId && !s.multiProductLines?.some(line=>line.productId===direct.id)) {
    // Viewing another catalog item is not consent to discard an existing
    // multi-product checkout. Keep the basket until the customer explicitly
    // changes/cancels it or the checkout has finished.
    if (!s.multiProductLines?.length) s={productId:direct.id};
  }
  const p=ctx.products.find(x=>x.id===s.productId)??(ctx.activeProductId?ctx.products.find(x=>x.id===ctx.activeProductId):undefined);
  if(!p)return null;
  s.productId=p.id;
  const ci=extractRecipientCiFromCustomerText(text,s.awaiting==="recipient_ci");
  if (ci) s.recipientCi=ci;
  // Customer name + CI + phone may arrive together as one WhatsApp message.
  // Only the text BEFORE the explicit CI label can be treated as a name.
  if(ci && !isValidCustomerName(s.customerName)){
    const beforeCi=text.split(/\bc[eé]dula\b|\bc\s*\.?\s*i\s*\.?\s*[:#.-]?/i)[0]
      .replace(/^(?:y\s+yo|soy|me\s+llamo|mi\s+nombre\s+es|nombre\s*:)\s*/i,"")
      .replace(/[.,;:\s]+$/g,"").trim();
    if(beforeCi && isValidCustomerName(beforeCi))s.customerName=beforeCi;
  }
  // Encomienda: a single message can carry both CI and the recipient's full name.
  // A name on its own line following the CI is trustworthy; ignore locations and instructions.
  if (ci && !isValidCustomerName(s.customerName)) {
    const lines = text.split(/[\n;]+/).map(line => line.trim().replace(/[.,]+$/, "")).filter(Boolean);
    const candidate = lines.find(line => !/\b(?:ci|c[eé]dula|ruta|ciudad|barrio|departamento|calle|direccion|dirección|alias|cuenta|banco)\b/i.test(line)
      && isValidCustomerName(line));
    if (candidate) s.customerName = candidate;
  }
  const variants=opts(p);
  // Opción guardada que ya no existe (el vendedor volvió a guardar los precios y cambiaron
  // los códigos): se reasigna por la cantidad elegida; si no hay una sola coincidencia, se pregunta.
  if (s.optionId && variants.length && !variants.some(v => v.id === s.optionId)) {
    const byQty = s.quantity ? variants.filter(v => Number(v.quantity) === Number(s.quantity)) : [];
    s.optionId = byQty.length === 1 ? byQty[0].id : (variants.length === 1 ? variants[0].id : null);
    if (!s.optionId) s.quantity = null;
  }
  // «?» después de una selección no es una pregunta técnica: continuar la
  // compra pendiente sin borrar producto, variante, cantidad, ciudad o GPS.
  // No registrar pedidos ni elegir una variante por inferencia.
  if (isNudge && !s.quantity && !s.optionId && !s.cartLines?.length && variants.length > 1) {
    s.awaiting="variant";
  }
  // Variantes de UN MISMO producto: carrito en estado persistido, sin IA.
  // «ambos» acepta todas las presentaciones únicamente cuando hay exactamente dos.
  if (variants.length > 1 && variants.every(v => Boolean(units(norm(v.label))))) {
    const mentioned = variants.filter(v => {
      const cap=units(norm(v.label));return Boolean(cap && n.includes(cap[0]));
    });
    const both = /\b(?:ambos|ambas|los dos|las dos|uno de cada|una de cada)\b/.test(n);
    if (mentioned.length > 1 || (both && variants.length === 2)) {
      const targets = mentioned.length > 1 ? mentioned : variants;
      const words:Record<string,number>={un:1,uno:1,una:1,dos:2,tres:3,cuatro:4,cinco:5};
      const cart = targets.map(v => {
        const capacity=units(norm(v.label))![0];
        const m=n.match(new RegExp(`\\b(\\d{1,2}|un|uno|una|dos|tres|cuatro|cinco)\\s+(?:de\\s+)?${capacity.replace(/\s+/g,'\\s*')}\\b`));
        const q=m ? (words[m[1]]??Number(m[1])) : 1;
        return {optionId:v.id,quantity:q};
      });
      if(cart.some(c=>!Number.isSafeInteger(c.quantity)||c.quantity<1||c.quantity>25)) {
        s.awaiting="variant";
        return {reply:"",state:s,productId:p.id,complete:false,needsAi:true};
      }
      s.cartLines=cart;s.optionId=cart[0].optionId;
      s.quantity=cart.reduce((sum,c)=>sum+c.quantity,0);
    }
    // Nunca cambiar el carrito por una respuesta suelta «Ok» o por repetir «ambos».
  }
  // Dato técnico: una sola respuesta puede incluir presentación y ciudad,
  // p.ej. «2 para Capiatá». Separarlas ANTES de reconocer la variante evita
  // perder la elección y NO genera preguntas ni mensajes comerciales.
  const coverage=parseCoverage(ctx.training);
  let match=cityIn(text,coverage);
  // Un NOMBRE de persona («Jorge Andrés Maciel») nunca cambia la ciudad, y una
  // ciudad ya confirmada solo cambia si el cliente lo dice claramente.
  {
    const words = norm(text).split(" ");
    const nameLike = /^[\p{L}]+(?:\s+[\p{L}]+){1,3}$/u.test(text.trim()) && COMMON_FIRST_NAMES.has(words[0]);
    const changeCue = /\b(?:para|soy de|vivo en|estoy en|envia(?:lo|me)? a|enviar a|mandar a|mandalo a|en realidad|mejor (?:a|en|para)|cambi\w*|otra ciudad|recib\w* en)\b/.test(norm(text));
    const sameAsText = match ? [match.city, ...match.aliases].some(a => norm(a) === norm(text)) : false;
    if (match && (nameLike ||
        (existing.awaiting === "name" && !changeCue && !sameAsText) ||
        (existing.cityVerified && existing.city && norm(existing.city) !== norm(match.city) && !changeCue && !sameAsText))) {
      match = null;
    }
  }
  // «David Alcaraz» cuando se esperaba la ciudad es un NOMBRE, no una localidad.
  const personName = !match && !gpsUrl && /^[\p{L}]+(?:\s+[\p{L}]+){1,3}$/u.test(text.trim()) &&
    COMMON_FIRST_NAMES.has(norm(text).split(" ")[0]) && isValidCustomerName(text.trim()) &&
    !nationwideDestinationFromText(text) && !nationwideDestinationFromText(`para ${text}`);
  if (personName && !s.customerName) s.customerName = text.trim();
  const destinationAlias = match
    ? [match.city,...match.aliases].map(alias=>norm(alias)).filter(alias=>alias.length>=3)
        .sort((a,b)=>b.length-a.length).find(alias=>n.endsWith(` para ${alias}`))
    : null;
  const selectionText=destinationAlias
    ? n.slice(0,-(` para ${destinationAlias}`).length).trim()
    : text;
  let chosen=s.cartLines?.length ? null : selectOption(selectionText,variants,s.awaiting==="variant");
  let chosenByPrice=false;
  // «el de 98mil», «la de 98.000», «la de 159»: elegir por el PRECIO de la opción.
  if (!chosen && !s.cartLines?.length && variants.length > 1) {
    const prices = [...n.matchAll(/\b(\d{2,3})\s*mil\b|\b(\d{1,3}(?:\s?\d{3})+|\d{4,7})\b|\b(?:el|la|los|las)\s+de\s+(\d{2,3})\b(?!\s*(?:unidad|caja|litro|kilo|kg))/g)]
      .map(m => m[1] ? Number(m[1]) * 1000 : m[3] ? Number(m[3]) * 1000 : Number(m[2].replace(/\s/g, "")));
    const byPrice = variants.filter(v => prices.some(p => p === Math.round(v.price) || (p < 1000 && p * 1000 === Math.round(v.price / 1000) * 1000)));
    if (byPrice.length === 1) { chosen = byPrice[0]; chosenByPrice = true; }
  }
  // «Sí / dale / ok / esa» después de que el bot propuso UNA opción concreta: queda elegida.
  if (!chosen && !s.cartLines?.length && variants.length > 1 && !s.optionId &&
      /^(?:s[ií]|si+|dale|ok(?:ey)?|esa|ese|bueno|perfecto|de una|claro|listo)\b/.test(n)) {
    const lastBot = [...(ctx.history ?? [])].reverse().find(h => h.role === "assistant")?.content ?? "";
    const proposed = variants.filter(v => norm(lastBot).includes(norm(v.label)));
    if (proposed.length === 1 && /[?¿]/.test(lastBot)) chosen = proposed[0];
  }
  if(chosen && !s.multiProductLines?.length) {
    s.optionId=chosen.id;
    // Una opción etiquetada «N unidades» es un paquete, distinto de «N litros».
    if (/\b(?:unidad(?:es)?|piezas?|caja(?:s)?|pack(?:s)?)\b/.test(norm(chosen.label))) s.quantity=chosen.quantity;
  }
  // NO interpretar "5 litros" como cantidad cinco.
  const expectingQuantity=s.awaiting==="quantity";
  if(!units(n)) {
    const q=countOf(selectionText,expectingQuantity);
    // «2 cajas (8 unidades)» selecciona el paquete que INCLUYE 8 unidades.
    // El «2» es el número de cajas, no una cantidad adicional para recalcular
    // el precio oficial del paquete. No pisar quantity de product_prices.
    const chosePackage = Boolean(chosen && /\b(?:caja(?:s)?|pack(?:s)?|combo(?:s)?)\b/.test(norm(chosen.label)) && chosen.quantity > 1);
    // Si eligió por precio («la de 98.000»), ese número es el precio, no una cantidad.
    if(q && !s.cartLines?.length && !s.multiProductLines?.length && !chosePackage && !chosenByPrice)s.quantity=q;
  } else {
    // "uno de 5 litros" sí comunica cantidad 1 explícita.
    const match=n.match(/\b(un|uno|una|dos|tres|\d+)\s+de\s+\d+\s*(?:litros?|l|lts?)\b/);
    if(match&&!s.cartLines?.length&&!s.multiProductLines?.length)s.quantity=({un:1,uno:1,dos:2,tres:3}[match[1]]??Number(match[1]));
  }
  // «Quiero uno» cuando solo hay paquetes de 2 y 3: no existe otra opción menor,
  // así que se toma el paquete MÍNIMO (la IA le explica al cliente el cambio).
  const packOptions = variants.length > 0 && variants.every(v => /\b(?:unidad(?:es)?|piezas?)\b/.test(norm(v.label)) && v.quantity >= 1);
  // «Quiero 2» y después «ahora quiero 1 sólo»: la opción elegida antes (2 unidades)
  // ya no coincide con la cantidad nueva; si existe la opción exacta, se cambia a esa.
  const currentPack = variants.find(v => v.id === s.optionId);
  const packMismatch = Boolean(currentPack && s.quantity && currentPack.quantity !== s.quantity &&
    variants.filter(v => v.quantity === s.quantity).length === 1);
  if (packOptions && (!s.optionId || packMismatch) && !s.cartLines?.length && s.quantity && s.quantity > 0) {
    const smallest = [...variants].sort((a,b) => a.quantity - b.quantity)[0];
    const exactPack = variants.filter(v => v.quantity === s.quantity);
    if (exactPack.length === 1) s.optionId = exactPack[0].id; // «quiero 3» = paquete de 3 unidades
    else if (s.quantity < smallest.quantity && variants.filter(v => v.quantity === smallest.quantity).length === 1) {
      s.packAdjustedFrom = s.quantity;
      s.optionId = smallest.id;
      s.quantity = smallest.quantity;
    }
  }
  const nationalDestination = sellerAllowsNationwideAdvance(ctx.training) && !gpsUrl
    ? nationwideDestinationFromText(text) : null;
  // «Barrio Vista Alegre», «Avarrio…», «B° San Pablo», «Compañía…»: un barrio o
  // compañía NO es una ciudad. Se pregunta a qué ciudad corresponde antes de
  // decidir contraentrega o encomienda.
  // Ciudad REAL de Paraguay nombrada en el mensaje (aunque no esté en la lista
  // del vendedor y aunque venga con un barrio: «Concepción barrio Inmaculada»).
  // Solo identifica la ciudad: la modalidad la decide la cobertura del vendedor.
  const isWhenEarly = SCHEDULE_REF.test(n);
  // «¿Ustedes de dónde son? ¿Están en Luque?» pregunta por la tienda, no da un destino.
  const asksStore = /\b(?:ustedes|uds|su local|tienen local|donde (?:estan|quedan|queda)|de donde son)\b/.test(n);
  const geoPlace = !match && !nationalDestination && !gpsUrl && !personName && !s.cityVerified && !isWhenEarly && !asksStore &&
    (Boolean(s.productId) || s.awaiting === "city")
    ? findParaguayPlace(text) : null;
  const placeOnly = !match && !nationalDestination && !gpsUrl && !geoPlace &&
    (/\b(?:barrio|bario|varrio|avarrio|abarrio|barrios|asentamiento|loteamiento|compania|cia|zona)\b/.test(n) || /\bb\s?[°º]/i.test(text));
  // Un lugar desconocido (no está en la cobertura ni es un municipio conocido)
  // se pregunta UNA vez; si el cliente lo repite o da otro, se toma como ciudad.
  let askedPlaceNow = false;
  // «Para el sábado», «mañana a la tarde»: es un día u horario, no un lugar.
  const isWhen = SCHEDULE_REF.test(n) || /\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|manana|hoy|pasado|semana|tarde|noche|mediodia|finde|fin de semana)\b/.test(n);
  // «Sí, es una ciudad» después de preguntar: se toma el lugar indicado antes.
  // Con la pestaña «Zonas de cobertura», un lugar que no es una ciudad real de Paraguay
  // nunca se acepta «a confirmar» (se manda a encomienda por error): se sigue preguntando.
  const managedCoverage = ctx.training.some(t => t.category === COVERAGE_CATEGORY);
  if (existing.pendingPlace && !s.cityVerified && !match && !nationalDestination &&
      (!managedCoverage || Boolean(findParaguayPlace(existing.pendingPlace))) &&
      !/\b(?:barrio|bario|varrio|avarrio|abarrio|asentamiento|loteamiento|compania|cia|zona)\b/.test(norm(existing.pendingPlace)) &&
      /^(?:(?:si|sii|correcto|exacto|asi es)\b[\s,.]*)?(?:es\s+(?:una\s+|la\s+)?ciudad|es\s+(?:un\s+)?(?:distrito|municipio|pueblo))\b|^(?:si|sii|correcto|exacto|asi es)$/.test(n)) {
    s.city = existing.pendingPlace.replace(/\s+/g," ").replace(/(^|\s)(\p{L})/gu, (_m, sp, ch) => sp + ch.toUpperCase());
    s.department = s.department || "A confirmar";
    s.cityVerified = true; s.coverageStatus = "uncovered";
    if (sellerAllowsNationwideAdvance(ctx.training)) s.paymentMethod = "anticipado";
  }
  // Se preguntó por un lugar y el cliente contesta el DEPARTAMENTO: el lugar
  // anterior es la ciudad de ese departamento (no volver a preguntar).
  if (existing.pendingPlace && !s.cityVerified && !match && !geoPlace && !nationalDestination && !gpsUrl &&
      !/\b(?:barrio|bario|varrio|avarrio|abarrio|asentamiento|loteamiento|compania|cia|zona)\b/.test(norm(existing.pendingPlace))) {
    const dep = departmentIn(text);
    if (dep) {
      const fromList = findParaguayPlace(`${existing.pendingPlace} ${dep}`);
      const listed = cityIn(fromList?.city ?? existing.pendingPlace, coverage);
      s.city = listed?.city ?? fromList?.city ?? existing.pendingPlace.replace(/\s+/g," ").replace(/(^|\s)(\p{L})/gu, (_m, sp, ch) => sp + ch.toUpperCase());
      s.department = listed?.department ?? fromList?.department ?? dep;
      s.cityVerified = true; s.coverageStatus = listed?.active ? "covered" : "uncovered";
      if (!listed?.active && sellerAllowsNationwideAdvance(ctx.training)) s.paymentMethod = "anticipado";
    }
  }
  const hasAddressWords=/\b(?:calle|esquina|casi|barrio|referencia|avenida|avda|av|cuadras?|direccion)\b/.test(n);
  // Mensaje completo: «Estoy en la ciudad de X … Mi dirección es …». Tomar
  // ciudad Y dirección del mismo mensaje en lugar de quedarse sin responder.
  // «En Fernando de la Mora, zona sur, … esquina …»: la ciudad viene al inicio,
  // antes de la primera coma/punto, aunque después haya palabras de dirección.
  const leadSegment = text.split(/[,.;\n]/)[0] ?? "";
  const leadCity = match ? cityIn(leadSegment, coverage) : null;
  const explicitCity=/\b(?:ciudad de|vivo en|soy de|estoy (?:en|n) (?:la ciudad de )?|departamento|depto)\b/.test(n) || s.awaiting==="city" ||
    Boolean(leadCity && match && norm(leadCity.city)===norm(match.city)) || Boolean(match && !s.cityVerified && s.productId);
  if(match && !gpsUrl && (!hasAddressWords || explicitCity)){
    s.city=match.city;s.department=match.department;s.cityVerified=true;s.coverageStatus=match.active?"covered":"uncovered";
    if(hasAddressWords && (!s.street || s.street===s.locationUrl)){
      const addr=text.match(/(?:mi\s+)?direcci[oó]n\s*(?:es|:)?\s*(.{6,200})/i)?.[1]
        ?? text.match(/\b((?:calle|avenida|avda\.?|av\.?|barrio)\s.{4,200})/i)?.[1];
      if(addr)s.street=addr.trim().replace(/[.\s]+$/,"");
    }
  }
  else if(nationalDestination && !personName && !/\b(?:calle|esquina|casi|barrio|referencia)\b/.test(n)) {
    // Municipio/departamento de referencia, no disponibilidad de transporte.
    s.city=nationalDestination.city;s.department=nationalDestination.department;
    s.cityVerified=true;s.coverageStatus="uncovered";s.paymentMethod="anticipado";
  }
  else if(geoPlace) {
    const listed = cityIn(geoPlace.city, coverage) ?? verifiedCoverage(geoPlace.city, geoPlace.department, coverage);
    s.city = listed?.city ?? geoPlace.city; s.department = listed?.department ?? geoPlace.department;
    s.cityVerified = true; s.coverageStatus = listed?.active ? "covered" : "uncovered";
    if (!listed?.active && sellerAllowsNationwideAdvance(ctx.training)) s.paymentMethod = "anticipado";
  }
  else if(placeOnly && (s.awaiting==="city" || !s.cityVerified)) {
    // «Piquete cué - Limpio», «Piquete Cue, Limpio»: barrio y ciudad en el mismo mensaje.
    // Solo vale si una de las partes es EXACTAMENTE una ciudad de la cobertura.
    const parts=text.split(/\s*[-–—,/|]\s*/).map(t=>t.replace(/[().]/g,"").trim()).filter(Boolean);
    const partCity=parts.length>1 ? parts.map(part=>{
      const hit=cityIn(part,coverage);
      return hit && [hit.city,...hit.aliases].some(a=>norm(a)===norm(part)) ? hit : null;
    }).find(Boolean) ?? null : null;
    if(partCity){
      s.city=partCity.city;s.department=partCity.department;s.cityVerified=true;
      s.coverageStatus=partCity.active?"covered":"uncovered";s.pendingPlace=null;
    } else { s.pendingPlace = text.trim(); askedPlaceNow = true; }
  }
  else if(s.awaiting==="city" && !gpsUrl && !s.cityVerified && !personName) {
    // Mensaje multilínea (nombre, cédula, teléfono y ciudad juntos): la ciudad
    // es la línea que coincide con la lista de cobertura.
    const lineHit=text.split(/[\n;]+/).map(t=>t.trim()).find(line=>{
      const ln=norm(line);
      return ln.length>=3 && ln.length<=45 && /^[a-z ]+$/.test(ln) && cityIn(line,coverage);
    });
    const lineCoverage=lineHit ? cityIn(lineHit,coverage) : null;
    if(lineCoverage) {
      s.city=lineCoverage.city;s.department=lineCoverage.department;s.cityVerified=true;s.coverageStatus=lineCoverage.active?"covered":"uncovered";
    } else if(n.length>=3 && n.length<=55 && /^[a-z ]+$/.test(n) && !isNonCityPhrase(text) && !notAPlaceText(text) && !existing.pendingPlace && !isWhen && !departmentIn(text)) {
      s.pendingPlace = text.trim(); askedPlaceNow = true;
    } else if(n.length>=3 && n.length<=55 && /^[a-z ]+$/.test(n) && !isNonCityPhrase(text) && !notAPlaceText(text) && !isWhen && !departmentIn(text)) {
      // La ciudad sola no determina el departamento. Solicitar aclaración, sin inventar.
      s.city = text.trim().replace(/^(?:para|soy de|vivo en|enviar a|mandar a|a)\s+/i, "");
      s.department = null;
      s.cityVerified = false;
      s.coverageStatus="unknown";
    }
  }

  if (!match && !personName && !askedPlaceNow && sellerAllowsNationwideAdvance(ctx.training) && !gpsUrl &&
      (s.awaiting === "city" || (s.city && !s.cityVerified))) {
    const declared=declaredDestination(text);
    // «Amigo después de Cobrar, voy a hacer mi pedido» no es «Ciudad, Departamento»:
    // la ciudad declarada tiene que existir en Paraguay o en la cobertura del vendedor.
    const destination=declared && (findParaguayPlace(declared.city) || verifiedCoverage(declared.city,declared.department,coverage) || cityIn(declared.city,coverage)) ? declared : null;
    if(destination) {
      const listed=verifiedCoverage(destination.city,destination.department,coverage);
      s.city=listed?.city ?? destination.city;
      s.department=listed?.department ?? destination.department;
      s.cityVerified=true; // Ciudad/departamento declarados por el cliente; no equivale a verificación logística.
      s.coverageStatus=listed?.active ? "covered" : "uncovered";
    } else if(s.city && !s.cityVerified && !isNonCityPhrase(s.city) && !isNonCityPhrase(text) && /^[\p{L} .'-]{3,45}$/u.test(text.trim()) &&
             !/\b(?:quiero|litros|gracias|costo|pedido|precio|envio)\b/i.test(text)) {
      const candidate=verifiedCoverage(s.city,text.trim(),coverage);
      // Si repite la misma ciudad, el departamento queda por confirmar (no es el departamento).
      s.department=candidate?.department ?? (norm(text)===norm(s.city) ? "A confirmar" : text.trim());
      s.cityVerified=true; // Declarado expresamente, pendiente de confirmación logística real.
      s.coverageStatus=candidate?.active ? "covered" : "uncovered";
    }
  }
  // Regla del vendedor: una ciudad que NO figura en su cobertura de contraentrega
  // es pago anticipado (encomienda), aunque no sepamos su departamento.
  if (!s.cityVerified && !match && !gpsUrl && !personName && !placeOnly && !askedPlaceNow && sellerAllowsNationwideAdvance(ctx.training)) {
    const trimmed = text.trim();
    const directed = trimmed.match(/^(?:para|soy de|vivo en|enviar a|enviame a|envialo a|mandar a|mandalo a|a)\s+(.+)$/i)?.[1]
      ?? trimmed.match(/\b(?:quiero|llevo|dame|pido|necesito)\b.*?\bpara\s+(.{3,40})$/i)?.[1];
    const rawText = (directed ?? (s.awaiting === "city" ? trimmed : "")).replace(/[.!¡]+$/,"").trim();
    const raw = notAPlaceText(rawText) || notAPlaceText(trimmed) ? "" : rawText;
    if (raw.length >= 3 && raw.length <= 40 && /^[\p{L}0-9 .'-]+$/u.test(raw) && !isNonCityPhrase(raw) &&
        !/\b(?:calle|barrio|casi|esquina|ruta|direccion|casa|unidad|unidades|caja|cajas)\b/i.test(raw) && !existing.pendingPlace && !isWhen) {
      // Primera vez: preguntar a qué ciudad corresponde (puede ser un barrio).
      s.pendingPlace = raw; askedPlaceNow = true;
    } else if (raw.length >= 3 && raw.length <= 40 && /^[\p{L}0-9 .'-]+$/u.test(raw) && !isNonCityPhrase(raw) &&
        !/\b(?:calle|barrio|casi|esquina|ruta|direccion|casa|unidad|unidades|caja|cajas)\b/i.test(raw) && existing.pendingPlace && !isWhen &&
        // «Del departamento de Paraguarí» no es una ciudad: falta el distrito.
        !departmentIn(raw) && (!managedCoverage || Boolean(findParaguayPlace(raw)))) {
      s.city = raw.replace(/\s+/g," ").replace(/(^|\s)(\p{L})/gu, (_m, sp, ch) => sp + ch.toUpperCase());
      s.department = s.department || "A confirmar";
      s.cityVerified = true; s.coverageStatus = "uncovered"; s.paymentMethod = "anticipado";
    }
  }
  if (s.cityVerified) s.pendingPlace = null;
  // Un comprobante aceptado puede dejar el estado anterior en `receipt`.
  // La respuesta al pedido explícito de nombre también debe capturarse aquí.
  const receiptDocumented = Boolean(s.receiptPath && !s.receiptReview && s.receiptDocuments?.length);
  const expectingRecipientName = s.awaiting==="name" || (s.awaiting==="receipt" && receiptDocumented);
  if(s.cityVerified && (s.awaiting==="details" || s.awaiting==="address" || expectingRecipientName || s.awaiting==="city")) {
    const details=extractCheckoutDetails(text,true,s.city);
    // El texto que se usó como ciudad («fdo de la mora») nunca es el nombre.
    if(details.name && !s.customerName && isValidCustomerName(details.name) && !match && !cityIn(details.name,coverage))s.customerName=details.name;
    // Con GPS la ubicación queda en locationUrl; el texto «📍 Ubicación compartida» no es una calle.
    if(details.street && !gpsUrl && (!s.street || s.street === s.locationUrl) && isValidDeliveryAddress(details.street))s.street=details.street;
    if(details.alternatePhone && !s.alternatePhone)s.alternatePhone=details.alternatePhone;
  }
  // «Gracias, Che Varea» → el cliente responde «Gustavo Rojas»: corrige su nombre.
  if(s.cityVerified && s.customerName) {
    const lastBotLine=[...(ctx.history ?? [])].reverse().find(h=>h.role==="assistant")?.content ?? "";
    const echoed=norm(lastBotLine).includes(norm(s.customerName));
    const onlyName=text.trim().replace(/[.!]+$/,"");
    if(echoed && /^[\p{L}]+(?:[ '-]+[\p{L}]+){1,3}$/u.test(onlyName) && norm(onlyName)!==norm(s.customerName) &&
       isValidCustomerName(onlyName) && !cityIn(onlyName,coverage) && !isValidDeliveryAddress(onlyName))s.customerName=onlyName;
  }
  if(s.cityVerified && (expectingRecipientName || /^\s*(?:me llamo|mi nombre es)\b/i.test(text))) {
    const name=humanName(text,expectingRecipientName);if(name && isValidCustomerName(name) && !cityIn(name,coverage))s.customerName=name;
  }
  // «quiero uno para San Lorenzo, me llamo David Alcaraz»: el nombre declarado
  // en medio de la frase también vale, en cualquier etapa de la compra.
  if(!s.customerName) {
    const declared=text.match(/\b(?:me\s+llamo|mi\s+nombre\s+es)\s+([A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+(?:[ '-]+[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+){1,4})/i)?.[1];
    const name=declared ? humanName(`me llamo ${declared.trim()}`,false) : null;
    if(name && isValidCustomerName(name))s.customerName=name;
  }
  // Horario de entrega: se guarda aparte y nunca reemplaza la dirección.
  if(s.cityVerified && SCHEDULE_REF.test(n)) {
    const note=text.trim().slice(0,200);
    if(!(s.deliveryNotes??"").includes(note)) s.deliveryNotes=[s.deliveryNotes,note].filter(Boolean).join(" · ");
  }
  // Lugar de entrega dicho en cualquier momento («Estoy en el aeropuerto…», «traémelo a mi trabajo…»).
  if(s.cityVerified && !gpsUrl && isPlaceReference(text) && !/[¿?]/.test(text) && (!s.street || s.street===s.locationUrl)) {
    const placeCandidate=text.trim().replace(/[,;.]?\s*(?:me\s+avis\w*|avisame|avisas)\b.*$/i,"").replace(/^(?:y\s+)?(?:estoy\s+en|quiero\s+que\s+me\s+traigas\s+(?:en|a))\s+/i,"").trim() || text.trim();
    if (isValidDeliveryAddress(placeCandidate)) s.street=placeCandidate;
  }
  if(s.cityVerified && s.awaiting==="address" && !isScheduleOnly(text) && !match && !gpsUrl && !/ubicaci[oó]n compartida/i.test(text) && n.length>=6 && !/^(?:si|no|hola|gracias|si por favor|dale|ok)$/.test(n) && !/\b(?:ubicacion|maps|pedido|precio|llega|ya te|ya le|pase|comparti|envie|mand[eé])\b/.test(n) && isValidDeliveryAddress(text.trim()))s.street=text.trim();
  if(/\b(?:transferencia|transferir|anticipado|deposito|giro)\b/.test(n))s.paymentMethod="anticipado";
  // El mensaje del cliente no puede cambiar la política logística de la ciudad.
  // Mantener la modalidad oficial incluso si el estado previo traía un dato incorrecto.
  if (s.cityVerified) {
    const policy = deliveryPolicyForCity(s.city,s.department,ctx.training);
    if (policy?.paymentMethod) s.paymentMethod = policy.paymentMethod;
  }
  if(mediaPath && /^\s*(?:\[imagen\]\s*)?COMPROBANTE\b/i.test(text) &&
     (s.awaiting==="receipt" || s.paymentMethod==="anticipado")) s.receiptPath=mediaPath;
  // Usar la primera promoción solo si ESTA tienda lo instruyó, sin pisar una
  // elección explícita, capacidad/modelo ni una cantidad previa.
  if (sellerUsesFirstOffer(ctx) && !s.optionId && !s.cartLines?.length && !s.quantity && variants.length > 0 &&
      !variants.some(v => Boolean(units(norm(v.label))))) {
    const first=variants[0];
    s.optionId=first.id;
    s.quantity=first.quantity;
  }
  // BOT SKY: el código únicamente extrae y conserva datos. El TEXTO de cada
  // consulta y pregunta de venta lo genera la IA usando el entrenamiento.
  if (variants.length === 1 && !s.optionId) s.optionId=variants[0].id;
  // Una sola opción («1 caja») + intención de compra sin número: es esa opción.
  // Si ya dio la ciudad u otro dato de compra, una sola opción no requiere preguntar cantidad.
  if (variants.length === 1 && !s.quantity && !s.cartLines?.length &&
      (/\b(?:quiero|lo quiero|la quiero|me llevo|lo llevo|la llevo|dale|comprar|pedir|me interesa comprar)\b/.test(n) || s.city || s.customerName))
    s.quantity = variants[0].quantity || 1;
  const selected=variants.find(o=>o.id===s.optionId)??null;
  const location=s.city && s.department ? verifiedCoverage(s.city,s.department,coverage):null;
  const national=s.cityVerified && Boolean(s.city && s.department) &&
    sellerAllowsNationwideAdvance(ctx.training) && !location?.active;
  if(location?.active && /contra entrega|contraentrega/i.test(norm(location.method)))s.paymentMethod="contraentrega";
  else if(s.cityVerified && (national || (location && /encomienda|anticipado|transferencia/i.test(norm(location.method)))))s.paymentMethod="anticipado";
  const encomienda=isEncomiendaAdvanceOrder(ctx.training,s.city,s.department,s.paymentMethod);
  // La cédula exigida por el vendedor se reúne antes del INSERT, no después.
  const needsAddress=s.paymentMethod==="contraentrega" && location?.addressRequired!==false;
  // La misma validación que exige el INSERT: un barrio suelto no es dirección.
  const hasValidAddress=isValidDeliveryAddress(s.street) || isValidDeliveryAddress(s.locationUrl);
  const multiCart = s.multiProductLines?.length ? resolveCartPricing(s.multiProductLines,ctx.products) : null;
  const cartTotal=s.cartLines?.length
    ? s.cartLines.reduce<number|null>((sum,line)=>{
        const opt=variants.find(o=>o.id===line.optionId);
        return sum===null || !opt ? null : sum+opt.price*line.quantity;
      },0)
    : null;
  const expectedTotal=multiCart?.length ? multiCart.reduce((sum,line)=>sum+line.total,0) : cartTotal ?? (selected ? priceFor(p,selected,s.quantity??0)
    : variants.length===0 && s.quantity ? priceFor(p,null,s.quantity) : null);
  const validPrice=Boolean(expectedTotal && expectedTotal>0);
  // Nunca usar un comprobante simplemente adjunto como validación del importe:
  // el monto documentado debe cubrir el total oficial, como exige el INSERT.
  const documentedTotal=(s.receiptDocuments??[]).reduce((sum,r)=>sum+r.amountGs,0);
  const receiptVerified=Boolean(s.receiptPath && !s.receiptReview && s.receiptDocuments?.length &&
    expectedTotal && documentedTotal>=expectedTotal);
  if (s.multiProductLines?.length && !multiCart) s.awaiting="variant";
  else if (variants.length>1 && !selected && !s.cartLines?.length && !s.multiProductLines?.length) s.awaiting="variant";
  else if (!s.city || !s.cityVerified || !s.department) s.awaiting="city";
  else if (!s.quantity || s.quantity<1 || !validPrice) s.awaiting="quantity";
  else if (!s.paymentMethod) s.awaiting="payment";
  else if (s.paymentMethod==="anticipado" && !receiptVerified) s.awaiting="receipt";
  else if (!isValidCustomerName(s.customerName)) s.awaiting="name";
  else if (encomienda && sellerRequiresEncomiendaCi(ctx.training) && !isValidRecipientCi(s.recipientCi)) s.awaiting="recipient_ci";
  else if (needsAddress && !hasValidAddress) s.awaiting="address";
  else s.awaiting=null;
  const complete=Boolean(s.awaiting===null && s.cityVerified &&
    (location?.active || national || Boolean(location && /encomienda|anticipado|transferencia/i.test(norm(location.method)))));
  return {reply:"",state:s,productId:p.id,complete,needsAi:true};
}


/** Detecta marcadores de plantilla que la IA nunca debe enviar al cliente. */
export function hasTemplatePlaceholder(reply: string): boolean {
  return /\[(?:PRECIO|URL|NOMBRE|TOTAL|MONTO|CIUDAD|PRODUCTO)[^\]]*\]|URL_DE_LA_IMAGEN|\(URL[^)]*\)/i.test(reply);
}

/**
 * Depura un texto de la IA quitando SOLO las líneas que contradicen la modalidad
 * verificada (no agrega texto fijo). Contraentrega: sin encomienda, anticipo,
 * transferencia ni datos bancarios. Anticipado: sin promesas de pago al recibir.
 */
export function cleanReplyForPolicy(reply: string, paymentMethod: "contraentrega" | "anticipado" | null | undefined): string {
  if (!paymentMethod) return reply.trim();
  const bad = paymentMethod === "contraentrega"
    ? /(?:encomienda|pago anticipado|anticipad|transfer|banco|titular|c[eé]dula|cuenta|alias|eko|comprobante|realices el pago)/i
    : /(?:pago al recibir|pag[aá]s al recibir|contra ?entrega|cuando (?:te )?llegue)/i;
  // Datos bancarios reales: siempre se quitan en contraentrega.
  const bankData = /(?:\bbanco\b|titular|\balias\b|\beko\b|n[uú]mero de cuenta|cuenta (?:n[º°o.]|corriente|de ahorro)|realices el pago|total a transferir)/i;
  // Una línea que CONFIRMA el pago al recibir («no hace falta transferir, pagás
  // al recibir») es justamente la respuesta correcta: no borrarla, porque si no
  // el mensaje queda vacío y el cliente no recibe respuesta.
  const affirmsCod = /(?:al recibir|contra ?entrega|en efectivo|cuando (?:te )?llegue)/i;
  return reply.split("\n").filter(line => paymentMethod === "contraentrega"
    ? !bankData.test(line) && (!bad.test(line) || affirmsCod.test(line))
    : !bad.test(line)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Respaldo determinista: en ciudades con pago al recibir, quitar datos bancarios y pedido de comprobante. */
export function stripBankDetailsForCod(reply: string): string {
  return reply.split("\n")
    .filter(l => !/(?:banco|titular|c[eé]dula|cuenta desde|alias|eko|comprobante|realices el pago|transferencia)/i.test(l))
    .join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
