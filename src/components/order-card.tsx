import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Copy,
  Download,
  Eye,
  FileText,
  History,
  MessageSquare,
  Pencil,
  ShoppingCart,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { getSignedUrl } from "@/lib/storage";
import { formatDate, formatGs, formatTime } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ContactInfoDialog } from "@/components/contact-info-dialog";
import { OrderEditDialog } from "@/components/order-edit-dialog";
import { ORDER_STATES, ORDER_TAGS, orderStateLabel, buildEcommerceUrl } from "@/lib/orders";
import type { Tables } from "@/integrations/supabase/types";

type Order = Tables<"orders"> & {order_items?: Array<{id:string;title:string;sku:string|null;quantity:number;price:number}>};

function Field({ label, value }: { label: string; value?: string | number | null }) {
  return (
    <div className="min-w-0">
      <p className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="truncate text-sm">{value === null || value === undefined || value === "" ? "—" : value}</p>
    </div>
  );
}

export function OrderCard({ order }: { order: Order }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [editOpen, setEditOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [receiptUrl, setReceiptUrl] = useState<string | null>(null);
  // Una compra con varias presentaciones no puede exportarse como un SKU único.
  const lineItems=order.order_items??[];
  const hasSeveralItems=lineItems.length>1;
  const isMixedVariantOrder = lineItems.length===0 && String(order.observations ?? "").includes(
    "MULTIVARIANTE (MISMO PRODUCTO)",
  );

  const { data: preview } = useQuery({
    queryKey: ["order-chat-preview", order.conversation_id],
    enabled: chatOpen && Boolean(order.conversation_id),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("messages")
        .select("id, body, sender, direction, created_at")
        .eq("conversation_id", order.conversation_id!)
        .order("created_at", { ascending: false })
        .limit(30);
      if (error) throw error;
      return data.reverse();
    },
  });

  const changeStatus = useMutation({
    mutationFn: async (value: string) => {
      const { error } = await supabase
        .from("orders")
        .update({ status: value as Order["status"] })
        .eq("id", order.id);
      if (error) throw error;
      await supabase.from("order_status_history").insert({
        workspace_id: order.workspace_id,
        order_id: order.id,
        user_id: order.user_id,
        status: value as Order["status"],
      });
    },
    onSuccess: () => {
      toast.success("Estado actualizado");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const toggleTag = useMutation({
    mutationFn: async (tag: string) => {
      const tags = order.tags.includes(tag)
        ? order.tags.filter((t) => t !== tag)
        : [...order.tags, tag];
      const { error } = await supabase.from("orders").update({ tags }).eq("id", order.id);
      if (error) throw error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["orders"] }),
    onError: (e: Error) => toast.error(e.message),
  });

  async function openReceipt(download = false) {
    if (!order.receipt_url) {
      toast.error("Este pedido no tiene comprobante");
      return;
    }
    try {
      let url: string;

      if (order.receipt_url.startsWith("http")) {
        url = order.receipt_url;
      } else {
        /*
         * Los comprobantes recibidos por WhatsApp quedan guardados en chat-media.
         * Mantenemos fallback a receipts para comprobantes antiguos/subidos manualmente.
         */
        try {
          const { data, error } = await supabase.storage
            .from("chat-media")
            .createSignedUrl(order.receipt_url, 60 * 60);

          if (error || !data?.signedUrl) {
            throw error ?? new Error("No se pudo generar la URL del comprobante");
          }

          url = data.signedUrl;
        } catch {
          url = await getSignedUrl("receipts", order.receipt_url);
        }
      }
      if (download) {
        const a = document.createElement("a");
        a.href = url;
        a.download = `comprobante-${order.order_number}`;
        a.target = "_blank";
        a.click();
      } else {
        setReceiptUrl(url);
      }
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  function copyData() {
    const text = [
      `Pedido: ${order.order_number}`,
      `Cliente: ${order.customer_name}`,
      `Teléfono: ${order.phone}`,
      `Ciudad: ${order.city ?? "—"} / ${order.departamento ?? "—"}`,
      `Dirección: ${order.street ?? "—"}, ${order.district ?? "—"}`,
      `Referencia: ${order.reference ?? "—"}`,
      ...(lineItems.length ? lineItems.map((item,i)=>`${i+1}. ${item.title} (${item.sku??"s/ SKU"}) x${item.quantity} = ${formatGs(Number(item.quantity)*Number(item.price))}`)
        : [`Producto: ${order.product_title ?? "—"} (${order.sku ?? "s/ SKU"}) x${order.quantity}`]),
      `Precio: ${formatGs(order.price)}`,
      `Total: ${formatGs(order.total)}`,
      `Pago: ${order.payment_method ?? "—"} (${order.payment_status})`,
      `Observaciones: ${order.observations ?? "—"}`,
    ].join("\n");
    navigator.clipboard.writeText(text);
    toast.success("Datos copiados");
  }

  function sendToEcommerce() {
    if (hasSeveralItems || isMixedVariantOrder) {
      toast.error("Este pedido contiene varias presentaciones. Cargá cada variante por separado en E-commerce para evitar productos o cantidades incorrectos.");
      return;
    }
    const url = buildEcommerceUrl(order);
    const a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast.success("Abriendo Ecommerce con los datos del pedido");
    if (!order.tags.includes("Ecommerce")) toggleTag.mutate("Ecommerce");
  }

  return (
    <Card className="overflow-hidden">
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="font-display text-base font-semibold">{order.order_number}</p>
            <p className="text-xs text-muted-foreground">
              {formatDate(order.created_at)} · {formatTime(order.created_at)}
            </p>
          </div>
          <div className="text-right">
            <p className="font-display text-lg font-bold">{formatGs(order.total)}</p>
            <Badge variant={order.payment_status === "pagado" ? "default" : "outline"}>
              {order.payment_status}
            </Badge>
          </div>
        </div>

        <Separator />

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <Field label="Cliente" value={order.customer_name} />
          <Field label="Teléfono" value={order.phone} />
          <Field label="Ciudad" value={order.city} />
          <Field label="Departamento" value={order.departamento} />
          <Field label="Calle" value={order.street} />
          <Field label="Barrio" value={order.district} />
          <Field label="Referencia" value={order.reference} />
          <Field label="Producto" value={hasSeveralItems?"Varios artículos":order.product_title} />
          {!hasSeveralItems && <Field label="SKU" value={order.sku} />}
          <Field label="Cantidad total" value={lineItems.length?lineItems.reduce((sum,line)=>sum+line.quantity,0):order.quantity} />
          {!hasSeveralItems && <Field label="Precio" value={formatGs(order.price)} />}
          <Field label="Forma de pago" value={order.payment_method} />
          <Field label="Anuncio" value={order.ad_id} />
          <Field label="Comprobante" value={order.receipt_url ? "Sí" : "No"} />
        </div>

        {lineItems.length>0 && (
          <div className="space-y-2 rounded-lg border p-3">
            <p className="text-xs font-semibold">Artículos del pedido · {lineItems.length} línea(s)</p>
            {lineItems.map((item,i)=>(
              <div key={item.id??i} className="flex flex-wrap justify-between gap-2 rounded-md bg-muted/40 p-2 text-sm">
                <div className="min-w-0">
                  <p className="font-medium">{i+1}. {item.title}</p>
                  <p className="text-xs text-muted-foreground">SKU: {item.sku||"Sin SKU"} · Cantidad: {item.quantity} · Unitario: {formatGs(item.price)}</p>
                </div>
                <span className="font-semibold">{formatGs(item.quantity*item.price)}</span>
              </div>
            ))}
            <p className="text-right text-sm font-semibold">Total: {formatGs(order.total)}</p>
          </div>
        )}
        {order.observations && (
          <div className="rounded-lg border border-border bg-muted/30 p-3">
            <p className="mb-1 text-xs font-semibold text-foreground">Observaciones y detalle del pedido</p>
            <p className="whitespace-pre-wrap break-words text-sm text-foreground">{order.observations}</p>
          </div>
        )}
        {isMixedVariantOrder && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            Este pedido contiene más de una presentación: cargá cada variante manualmente en E-commerce.
          </p>
        )}

        <div className="flex flex-wrap gap-1">
          {ORDER_TAGS.map((t) => {
            const on = order.tags.includes(t);
            return (
              <button
                key={t}
                onClick={() => toggleTag.mutate(t)}
                className={
                  on
                    ? "rounded-full bg-primary px-2 py-0.5 text-[10px] text-primary-foreground"
                    : "rounded-full border border-border px-2 py-0.5 text-[10px] text-muted-foreground hover:bg-accent"
                }
              >
                {t}
              </button>
            );
          })}
        </div>

        <Separator />

        <div className="flex flex-wrap items-center gap-2">
          <Select value={order.status} onValueChange={(v) => changeStatus.mutate(v)}>
            <SelectTrigger className="h-8 w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ORDER_STATES.map((s) => (
                <SelectItem key={s} value={s}>
                  {orderStateLabel(s)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {["nuevo", "confirmado"].includes(order.status) && (order as Order & { ecommerce_sync_error?: string | null }).ecommerce_sync_error && (
            <span
              className="inline-flex min-h-8 max-w-full items-center rounded-md border border-amber-500/40 bg-amber-500/10 px-2 text-xs text-amber-700 dark:text-amber-300"
              title="La carga automática a DCANP no aceptó este pedido. Corregilo o cargalo a mano."
            >
              DCANP: {(order as Order & { ecommerce_sync_error?: string | null }).ecommerce_sync_error}
            </span>
          )}

          {(() => {
            // Seguimiento en DCANP: número de pedido/guía y estado (se actualiza solo cada pocos minutos).
            const d = order as Order & { dcanp_order_number?: string | null; dcanp_status?: string | null; dcanp_guide_at?: string | null };
            if (!d.dcanp_order_number) return null;
            return (
              <span
                className="inline-flex min-h-8 max-w-full items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/10 px-2 text-xs text-sky-700 dark:text-sky-300"
                title={d.dcanp_guide_at ? `Guía generada el ${new Date(d.dcanp_guide_at).toLocaleString("es-PY")}` : "Pedido cargado en DCANP"}
              >
                🚚 DCANP Nº {d.dcanp_order_number}{d.dcanp_status ? ` · ${d.dcanp_status}` : ""}
              </span>
            );
          })()}

          {(() => {
            // «Ventas a Meta»: estado del aviso de esta venta (pestaña Configuraciones → Ventas a Meta).
            const raw = (order as Order & { meta_capi_events?: unknown }).meta_capi_events;
            const meta = (Array.isArray(raw) ? raw[0] : raw) as { status?: string; detail?: string | null } | null | undefined;
            if (!meta?.status) return null;
            const look = meta.status === "enviado"
              ? { text: "✅ Enviado a Meta", cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300", title: "Meta recibió esta venta y la atribuye al anuncio del que vino el cliente." }
              : meta.status === "enviado_sin_anuncio"
              ? { text: "✅ Enviado a Meta (sin clic)", cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300", title: "Meta recibió esta venta. No trae el código del clic del anuncio: Meta la une con el cliente por su teléfono." }
              : meta.status === "error"
                ? { text: "⚠️ Meta: error", cls: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300", title: meta.detail ?? "Meta no aceptó la venta." }
                : { text: "Meta: pendiente", cls: "border-dashed text-muted-foreground", title: "Se reenvía sola con la próxima venta de la tienda." };
            return <span className={`inline-flex h-8 items-center rounded-full border px-3 text-xs ${look.cls}`} title={look.title}>{look.text}</span>;
          })()}

          {(order as Order & { ecommerce_status?: string | null }).ecommerce_status && (
            <span
              className="inline-flex h-8 items-center rounded-full border border-dashed px-3 text-xs text-muted-foreground"
              title="Estado actual del pedido en el E-commerce (se actualiza solo)"
            >
              E-commerce: <span className="ml-1 font-semibold text-foreground">{(order as Order & { ecommerce_status?: string | null }).ecommerce_status}</span>
            </span>
          )}

          <Button size="sm" className="rounded-full shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md border-0 bg-gradient-to-r from-primary to-cyan-500 text-primary-foreground hover:opacity-95" onClick={sendToEcommerce} disabled={isMixedVariantOrder || hasSeveralItems} title={hasSeveralItems ? "Usá la carga por lote de Pedidos para importar todos los artículos" : isMixedVariantOrder ? "Variantes antiguas: revisar manualmente" : "Cargar a E-commerce"}>
            <ShoppingCart className="mr-1 h-4 w-4" /> Ecommerce
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="rounded-full shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md border-sky-500/40 bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
            onClick={() =>
              order.conversation_id
                ? navigate({ to: "/inbox", search: { c: order.conversation_id } })
                : toast.error("Este pedido no tiene chat asociado")
            }
          >
            <MessageSquare className="mr-1 h-4 w-4" /> Abrir chat
          </Button>
          <Button size="sm" variant="outline" className="rounded-full shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md border-violet-500/40 bg-violet-500/10 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300" onClick={() => setChatOpen(true)}>
            <Eye className="mr-1 h-4 w-4" /> Vista previa
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => openReceipt(false)}
            className={
              order.receipt_url
                ? "rounded-full shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md border-emerald-600 bg-emerald-600 text-white hover:border-emerald-700 hover:bg-emerald-700 hover:text-white"
                : "rounded-full shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md"
            }
          >
            <FileText className="mr-1 h-4 w-4" /> Comprobante
          </Button>
          <Button size="sm" variant="outline" className="rounded-full shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md" onClick={() => openReceipt(true)}>
            <Download className="mr-1 h-4 w-4" /> Descargar
          </Button>
          <Button size="sm" variant="outline" className="rounded-full shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300" onClick={() => setEditOpen(true)}>
            <Pencil className="mr-1 h-4 w-4" /> Editar
          </Button>
          <Button size="sm" variant="outline" className="rounded-full shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md" onClick={copyData}>
            <Copy className="mr-1 h-4 w-4" /> Copiar datos
          </Button>
          <Button size="sm" variant="outline" className="rounded-full shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md" onClick={() => setInfoOpen(true)}>
            <History className="mr-1 h-4 w-4" /> Historial
          </Button>
        </div>
      </CardContent>

      <OrderEditDialog order={order} open={editOpen} onOpenChange={setEditOpen} />
      <ContactInfoDialog contactId={order.contact_id} open={infoOpen} onOpenChange={setInfoOpen} />

      <Dialog open={chatOpen} onOpenChange={setChatOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Conversación de origen</DialogTitle>
            <DialogDescription>
              {order.customer_name} · {order.phone}
            </DialogDescription>
          </DialogHeader>
          <ScrollArea className="max-h-96 pr-2">
            <div className="flex flex-col gap-2">
              {!preview?.length && (
                <p className="text-sm text-muted-foreground">Sin mensajes para mostrar.</p>
              )}
              {preview?.map((m) => (
                <div
                  key={m.id}
                  className={
                    m.direction === "inbound"
                      ? "max-w-[85%] self-start rounded-2xl rounded-bl-sm bg-muted px-3 py-2 text-sm"
                      : "max-w-[85%] self-end rounded-2xl rounded-br-sm bg-primary px-3 py-2 text-sm text-primary-foreground"
                  }
                >
                  <p className="whitespace-pre-wrap break-words">{m.body}</p>
                  <p className="mt-1 text-[10px] opacity-70">{formatTime(m.created_at)}</p>
                </div>
              ))}
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(receiptUrl)} onOpenChange={(o) => !o && setReceiptUrl(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Comprobante</DialogTitle>
            <DialogDescription>Pedido {order.order_number}</DialogDescription>
          </DialogHeader>
          {receiptUrl && (
            receiptUrl.toLowerCase().includes(".pdf") ? (
              <iframe
                src={receiptUrl}
                title={`Comprobante del pedido ${order.order_number}`}
                className="h-[70vh] w-full rounded-lg border"
              />
            ) : (
              <img
                src={receiptUrl}
                alt={`Comprobante del pedido ${order.order_number}`}
                className="max-h-[70vh] w-full rounded-lg object-contain"
              />
            )
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
