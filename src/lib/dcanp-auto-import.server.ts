import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * Carga automática a DCANP: para cada vendedor con el interruptor activo y su
 * cuenta de DCANP vinculada (la vincula el administrador), manda los pedidos
 * «Nuevo»/«Confirmado» todavía no cargados. DCANP aplica las mismas revisiones
 * que la carga manual y solo carga si el vendedor abrió DCANP ese día.
 */
const DCANP_IMPORT_URL = process.env.DCANP_IMPORT_URL || "https://mnpbwoknqwsjtiyrrxbm.supabase.co/functions/v1/botsky-import";
// Pedidos de hasta 3 días antes de activar la carga automática; los más viejos se cargan a mano.
const BACKLOG_MS = 3 * 24 * 60 * 60 * 1000;
// Un pedido que DCANP rechazó se reintenta cada 30 minutos (por si se corrigió el catálogo o las tarifas).
const RETRY_MS = 30 * 60 * 1000;
const BATCH = 50;

type DcanpResult = { source_order_id: string; status: "created" | "already_exists" | "error"; message?: string };
type WorkspaceRow = { id: string; dcanp_email: string; dcanp_auto_since: string | null };

function isAdvancePayment(order: { payment_method?: string | null; payment_status?: string | null; tags?: string[] | null }): boolean {
  const method = String(order.payment_method ?? "").toLowerCase();
  return order.payment_status === "anticipado" ||
    /anticip|transfer|dep[oó]sito|giro|encomienda/.test(method) ||
    (order.tags ?? []).some(tag => /pago anticipado/i.test(tag));
}

async function callDcanp(body: unknown): Promise<{ status: number; data: any }> {
  const secret = process.env.DCANP_IMPORT_SECRET;
  if (!secret) throw new Error("Falta DCANP_IMPORT_SECRET");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(DCANP_IMPORT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-botsky-secret": secret },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  } finally {
    clearTimeout(timeout);
  }
}

/** Verifica UNA vez el correo y la contraseña de DCANP (DCANP los comprueba; no se guardan). */
export async function linkDcanpAccount(email: string, password: string): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  const response = await callDcanp({ seller_email: email, action: "link", password });
  if (response.status === 200 && response.data?.linked) return { ok: true };
  const message = String(response.data?.message ?? "No se pudo verificar la cuenta de DCANP.");
  return { ok: false, status: response.status === 401 || response.status === 403 || response.status === 404 ? response.status : 502, message };
}

async function setWorkspaceStatus(workspaceId: string, status: string) {
  await supabaseAdmin.from("workspaces")
    .update({ dcanp_auto_status: status.slice(0, 300), dcanp_auto_checked_at: new Date().toISOString() } as never)
    .eq("id", workspaceId);
}

async function importWorkspace(ws: WorkspaceRow, onlyProductId?: string, onlyOrderIds?: string[]) {
  const since = new Date(new Date(ws.dcanp_auto_since ?? Date.now()).getTime() - BACKLOG_MS).toISOString();
  const retryBefore = new Date(Date.now() - RETRY_MS).toISOString();
  // A corrected SKU may unlock a previously skipped sale. For an explicit
  // SKU-edit retry, inspect only that product, even if it predates normal backlog.
  let pendingQuery = supabaseAdmin.from("orders")
    .select("id,order_number,customer_name,phone,city,departamento,street,district,sku,product_title,quantity,total,payment_method,payment_status,receipt_url,observations,status,tags,ecommerce_sync_error,ecommerce_sync_attempted_at" as never)
    .eq("workspace_id", ws.id)
    .in("status", ["nuevo", "confirmado"])
    .is("ecommerce_synced_at", null);
  if (onlyOrderIds?.length) pendingQuery = pendingQuery.in("id",onlyOrderIds);
  else if (onlyProductId) pendingQuery = pendingQuery.eq("product_id", onlyProductId);
  else pendingQuery = pendingQuery.gte("created_at", since);
  const { data: orders, error } = await pendingQuery
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) throw error;
  const orderIds = (orders ?? []).map(o=>o.id);
  const { data: lineRows, error: lineError } = orderIds.length
    ? await supabaseAdmin.from("order_items").select("order_id,title,sku,quantity,price")
        .eq("workspace_id",ws.id).in("order_id",orderIds)
    : {data:[],error:null};
  if (lineError) throw lineError;
  const linesByOrder = new Map<string,Array<{sku:string|null;title:string;quantity:number;price:number}>>();
  for(const line of lineRows ?? []){
    const found=linesByOrder.get(line.order_id)??[];
    found.push({sku:line.sku,title:line.title,quantity:Number(line.quantity),price:Number(line.price)});
    linesByOrder.set(line.order_id,found);
  }
  const linesFor=(order:any)=>linesByOrder.get(order.id) ?? [];
  // A DCANP el producto va con el PRECIO FINAL que paga el cliente: el costo de
  // envío de la ciudad (incluido en el total) se suma al precio del último artículo.
  const finalLinesFor=(order:any)=>{
    const lines=linesFor(order).map(line=>({...line}));
    if(!lines.length)return lines;
    const sum=lines.reduce((acc,line)=>acc+line.quantity*line.price,0);
    // Envío (+) o descuento por pago anticipado (−): el precio final del último artículo lo absorbe.
    const fee=Number(order.total)-sum;
    if(Math.abs(fee)>0.01 && lines[lines.length-1].price*lines[lines.length-1].quantity+fee>0){
      const last=lines[lines.length-1];
      last.price=Math.round(((last.price*last.quantity+fee)/last.quantity)*100)/100;
    }
    return lines;
  };
  const rows = ((orders ?? []) as any[]).filter(order =>
    // No van en la carga automática (quedan para cargar a mano):
    // - pagos anticipados;
    // - pedidos sin SKU;
    // - varias presentaciones del mismo producto (artículos separados).
    !isAdvancePayment(order) &&
    (linesFor(order).length
      ? linesFor(order).every(line=>String(line.sku??"").trim()&&Number(line.quantity)>0&&Number(line.price)>0)
      : String(order.sku??"").trim()!=="" && !String(order.observations??"").includes("MULTIVARIANTE (MISMO PRODUCTO)")) &&
    (Boolean(onlyProductId) || Boolean(onlyOrderIds?.length) || !order.ecommerce_sync_error || !order.ecommerce_sync_attempted_at || order.ecommerce_sync_attempted_at < retryBefore))
    .slice(0, BATCH);

  if (!rows.length) {
    // Igual se informa si el vendedor abrió DCANP hoy, para mostrarlo en Pedidos.
    const check = await callDcanp({ seller_email: ws.dcanp_email, check_only: true, linked: true });
    await setWorkspaceStatus(ws.id, check.status === 200
      ? "Activa: no hay pedidos nuevos para cargar."
      : String(check.data?.message ?? `DCANP respondió ${check.status}`));
    return { workspace: ws.id, sent: 0 };
  }

  const response = await callDcanp({
    seller_email: ws.dcanp_email,
    linked: true,
    orders: rows.map(o => ({
      source_order_id: o.id, order_number: o.order_number, customer_name: o.customer_name, phone: o.phone,
      city: o.city, departamento: o.departamento, street: o.street, district: o.district, email: "",
      // Enviar solo las indicaciones logísticas, nunca mensajes internos de IA.
      obs: String(o.observations ?? "").split(" | ")
        .filter((note: string) => /^(?:NUMERO DE CASA:|CASA SIN NUMERO|DIRECCIÓN\/REFERENCIA del cliente|ENTREGA:)/i.test(note))
        .join(" | ").slice(0,800),
      sku: o.sku, product_title: o.product_title, quantity: o.quantity, total: o.total,
      ...(linesFor(o).length ? {items:finalLinesFor(o)} : {}),
      payment_method: o.payment_method, payment_status: o.payment_status, receipt_url: o.receipt_url,
    })),
  });
  if (response.status !== 200 || !Array.isArray(response.data?.results)) {
    // Vendedor sin abrir DCANP hoy, sin permisos o error: no se toca ningún pedido.
    await setWorkspaceStatus(ws.id, String(response.data?.message ?? response.data?.error ?? `DCANP respondió ${response.status}`));
    return { workspace: ws.id, sent: 0, status: response.status };
  }

  const now = new Date().toISOString();
  let loaded = 0, failed = 0;
  for (const result of response.data.results as DcanpResult[]) {
    if (!rows.some(o => o.id === result.source_order_id)) continue;
    if (result.status === "created" || result.status === "already_exists") {
      loaded++;
      await supabaseAdmin.from("orders").update({
        status: "cargado", ecommerce_synced_at: now, ecommerce_sync_error: null, ecommerce_sync_attempted_at: now,
      } as never).eq("workspace_id", ws.id).eq("id", result.source_order_id).in("status", ["nuevo", "confirmado"]);
    } else {
      failed++;
      await supabaseAdmin.from("orders").update({
        ecommerce_sync_error: String(result.message ?? "No se pudo cargar en DCANP").slice(0, 500), ecommerce_sync_attempted_at: now,
      } as never).eq("workspace_id", ws.id).eq("id", result.source_order_id);
    }
  }
  await setWorkspaceStatus(ws.id, `Activa: ${loaded} cargado${loaded === 1 ? "" : "s"} en la última revisión${failed ? `, ${failed} con observaciones (cargar a mano)` : ""}.`);
  console.info("[BOT_SKY_DCANP_AUTO]", JSON.stringify({ workspace: ws.id, sent: rows.length, loaded, failed }));
  return { workspace: ws.id, sent: rows.length, loaded, failed };
}

export async function runDcanpAutoImport() {
  const { data: workspaces, error } = await supabaseAdmin.from("workspaces")
    .select("id,dcanp_email,dcanp_auto_since" as never)
    .eq("dcanp_auto_import" as never, true)
    .not("dcanp_email" as never, "is", null)
    .not("dcanp_verified_at" as never, "is", null);
  if (error) throw error;
  const summary = [];
  for (const ws of (workspaces ?? []) as unknown as WorkspaceRow[]) {
    if (!ws.dcanp_email?.trim()) continue;
    try {
      summary.push(await importWorkspace(ws));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("[BOT_SKY_DCANP_AUTO]", ws.id, message);
      await setWorkspaceStatus(ws.id, `Error temporal: ${message}`);
      summary.push({ workspace: ws.id, error: message });
    }
  }
  let tracking: unknown = null;
  try { tracking = await syncDcanpTracking(); }
  catch (e) { console.error("[BOT_SKY_DCANP_TRACKING]", e instanceof Error ? e.message : String(e)); }
  return { workspaces: summary.length, summary, tracking };
}

const DCANP_STATUS_URL = process.env.DCANP_STATUS_URL || DCANP_IMPORT_URL.replace(/botsky-import\/?$/, "botsky-status");
const FINAL_DCANP = /ENTREGAD|CANCEL|DEVUELT|RECHAZAD/i;

/**
 * Seguimiento en DCANP: número de pedido (guía), estado y fecha de guía de los pedidos
 * de BOT SKY de los últimos 30 días. Así en Pedidos se ve que el pedido entró a DCANP.
 */
export async function syncDcanpTracking() {
  const secret = process.env.DCANP_IMPORT_SECRET;
  if (!secret) return { checked: 0 };
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const stale = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const { data, error } = await supabaseAdmin.from("orders")
    .select("id,order_number,dcanp_status" as never)
    .gte("created_at", since).neq("status", "cancelado")
    .or(`dcanp_checked_at.is.null,dcanp_checked_at.lt.${stale}` as never)
    .order("dcanp_checked_at" as never, { ascending: true, nullsFirst: true })
    .limit(100);
  if (error) throw error;
  const rows = ((data ?? []) as unknown as Array<{ id: string; order_number: string; dcanp_status: string | null }>)
    .filter(r => !FINAL_DCANP.test(String(r.dcanp_status ?? "")) && /^BS-/i.test(String(r.order_number ?? "")));
  if (!rows.length) return { checked: 0 };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  let response: Response;
  try {
    response = await fetch(DCANP_STATUS_URL, {
      method: "POST", signal: controller.signal,
      headers: { "Content-Type": "application/json", "x-botsky-secret": secret },
      body: JSON.stringify({ orders: rows.map(r => ({ id: r.id, order_number: r.order_number })) }),
    });
  } finally { clearTimeout(timeout); }
  const payload = await response.json().catch(() => null) as { results?: Array<Record<string, any>> } | null;
  if (!response.ok || !Array.isArray(payload?.results)) throw new Error(`DCANP estado respondió ${response.status}`);
  const now = new Date().toISOString();
  let found = 0;
  for (const r of payload!.results!) {
    if (!rows.some(o => o.id === r.id)) continue;
    const update: Record<string, unknown> = { dcanp_checked_at: now };
    if (r.found) {
      found++;
      update.dcanp_order_number = String(r.guide_number || r.dcanp_order_number || "").slice(0, 80) || null;
      update.dcanp_status = String(r.status ?? "").slice(0, 120) || null;
      update.dcanp_guide_at = r.guide_generated_at ?? null;
    }
    await supabaseAdmin.from("orders").update(update as never).eq("id", r.id);
  }
  return { checked: rows.length, found };
}

/**
 * Immediate targeted retry after changing a product SKU. This reuses the same
 * DCANP importer, eligibility filters and source_order_id idempotency as cron.
 * It never enrolls a seller who did not activate and verify the integration.
 */
export async function retryDcanpForProductSku(workspaceId: string, productId: string) {
  const { data: ws, error } = await supabaseAdmin.from("workspaces")
    .select("id,dcanp_email,dcanp_auto_since,dcanp_auto_import,dcanp_verified_at" as never)
    .eq("id", workspaceId).maybeSingle();
  if (error) throw error;
  if (!ws || !(ws as any).dcanp_auto_import || !(ws as any).dcanp_verified_at || !(ws as any).dcanp_email) {
    return { enabled: false, sent: 0, loaded: 0, failed: 0 };
  }
  // The changed SKU may belong to the second/third line in a multi-product order,
  // not the legacy orders.product_id. Retry all matching line-item orders.
  const [{data:lineOrders,error:lineError},{data:primaryOrders,error:primaryError}]=await Promise.all([
    supabaseAdmin.from("order_items").select("order_id")
      .eq("workspace_id",workspaceId).eq("product_id",productId),
    supabaseAdmin.from("orders").select("id").eq("workspace_id",workspaceId)
      .eq("product_id",productId).in("status",["nuevo","confirmado"]).is("ecommerce_synced_at",null),
  ]);
  if(lineError||primaryError)throw lineError??primaryError;
  const ids=[...new Set([...(lineOrders??[]).map(x=>x.order_id),...(primaryOrders??[]).map(x=>x.id)])];
  const result = ids.length
    ? await importWorkspace(ws as unknown as WorkspaceRow, productId, ids.slice(0,200))
    : {workspace:workspaceId,sent:0,loaded:0,failed:0};
  return { enabled: true, sent: result.sent ?? 0,
    loaded: "loaded" in result ? result.loaded ?? 0 : 0,
    failed: "failed" in result ? result.failed ?? 0 : 0,
    status: "status" in result ? result.status : undefined };
}

/** Reintenta YA la carga de pedidos puntuales (p. ej. después de corregir su SKU en «Editar pedido»). */
export async function retryDcanpForOrders(workspaceId: string, orderIds: string[]) {
  const { data: ws, error } = await supabaseAdmin.from("workspaces")
    .select("id,dcanp_email,dcanp_auto_since,dcanp_auto_import,dcanp_verified_at" as never)
    .eq("id", workspaceId).maybeSingle();
  if (error) throw error;
  if (!ws || !(ws as any).dcanp_auto_import || !(ws as any).dcanp_verified_at || !(ws as any).dcanp_email || !orderIds.length) {
    return { enabled: false, sent: 0, loaded: 0, failed: 0 };
  }
  const result = await importWorkspace(ws as unknown as WorkspaceRow, undefined, orderIds.slice(0, 50));
  return { enabled: true, sent: result.sent ?? 0,
    loaded: "loaded" in result ? result.loaded ?? 0 : 0,
    failed: "failed" in result ? result.failed ?? 0 : 0 };
}
