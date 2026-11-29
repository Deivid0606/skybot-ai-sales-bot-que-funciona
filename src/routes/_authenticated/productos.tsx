import { useState } from "react";
import { formatGs } from "@/lib/format";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Download, ExternalLink, Link as LinkIcon, Loader2, Mail, Pencil, Phone, Plus, Search, Share2, Trash2, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { PageHeader, PageShell, EmptyState } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { packQuantityFromLabel } from "@/lib/pack-quantity";
import { useAuth } from "@/lib/auth";
import { StoreScopeToggle, useStoreDirectory, useStoreScope } from "@/lib/admin-scope";
import { guessMediaType, MAX_PRODUCT_MEDIA_BYTES, uploadWorkspaceFile } from "@/lib/storage";
import {
  MEDIA_LIMITS,
  ProductMediaManager,
  type ExistingMedia,
} from "@/components/product-media-manager";
import { ProductPreview } from "@/components/product-preview";
import { listMyProductShares, setProductSharing, importProductByCode, retryAfterProductSkuSave } from "@/lib/product-share.functions";

/** Textos de seguimiento genéricos de siempre: se muestran vacíos (la IA escribe el mensaje). */
function isGenericFollowup(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  return !t || /^¡hola( de nuevo)?! 😊 ¿(te gustar[ií]a continuar con tu pedido|todav[ií]a te interesa el producto que consultaste)/i.test(t);
}

export const Route = createFileRoute("/_authenticated/productos")({
  head: () => ({
    meta: [
      { title: "Productos — BOT SKY" },
      { name: "description", content: "Administra tu catálogo, copys, archivos y palabras clave." },
      { property: "og:title", content: "Productos — BOT SKY" },
      { property: "og:description", content: "Catálogo de productos conectado a tu IA de ventas." },
    ],
  }),
  component: ProductsPage,
});

type ProductPriceForm = {
  id?: string;
  label: string;
  quantity: string;
  price: string;
  /** Delivery de esta opción (₲). Vacío o 0 = envío gratis. */
  delivery_fee?: string;
};

type ProductForm = {
  id?: string;
  name: string;
  sku: string;
  description: string;
  sales_copy: string;
  prices: ProductPriceForm[];
  stock: string;
  is_active: boolean;
  delivery_info: string;
  /** % de descuento si en una ciudad con pago al recibir paga antes por transferencia. */
  advance_discount_percent: string;
  /** Problema del cliente que resuelve (venta consultiva). */
  pain_point: string;
  /** Pregunta para conocer al cliente; el bot la hace después del precio. */
  discovery_question: string;
  ai_instructions: string;
  followup_message: string;
  followup_second_message: string;
  followup_second_minutes: string;
  followup_minutes: string;
  followup_enabled: boolean;
  no_repeat_template: boolean;
  keywords: string;
};

function createEmptyForm(): ProductForm {
  return {
    name: "",
    sku: "",
    description: "",
    sales_copy: "",
    prices: [{ label: "1 unidad", quantity: "1", price: "" }],
    stock: "0",
    is_active: true,
    delivery_info: "",
    advance_discount_percent: "",
    pain_point: "",
    discovery_question: "",
    ai_instructions: "",
    // Vacío = la IA escribe un seguimiento personalizado para cada cliente.
    followup_message: "",
    followup_second_message: "",
    followup_second_minutes: "1380",
    followup_minutes: "120",
    followup_enabled: false,
    no_repeat_template: true,
    keywords: "",
  };
}

function ProductsPage() {
  const { profile, user } = useAuth();
  const workspaceId = profile?.workspace_id ?? null;
  const { allStores } = useStoreScope();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<ProductForm>(createEmptyForm());
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [uploadingFor, setUploadingFor] = useState<string | null>(null);
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [editingMedia, setEditingMedia] = useState<ExistingMedia[]>([]);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [productSearch, setProductSearch] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importCode, setImportCode] = useState("");
  const [phoneValue, setPhoneValue] = useState("");
  // Tienda y usuario dueños del producto que se edita (el administrador puede editar productos de otros).
  const [editOwner, setEditOwner] = useState<{ workspace_id: string; user_id: string } | null>(null);

  const { data: waConn } = useQuery({
    queryKey: ["catalog-phone", workspaceId],
    enabled: Boolean(workspaceId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("whatsapp_connections")
        .select("id, display_phone")
        .eq("workspace_id", workspaceId!)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });
  const catalogPhone = (waConn?.display_phone ?? "").replace(/[^0-9]/g, "");

  const savePhone = useMutation({
    mutationFn: async (raw: string) => {
      const digits = raw.replace(/[^0-9]/g, "");
      if (digits.length < 8) throw new Error("Ingresá el número con código de país (ej. 595981123456)");
      if (!workspaceId || !user) throw new Error("Sesión no válida");
      if (waConn?.id) {
        const { error } = await supabase
          .from("whatsapp_connections")
          .update({ display_phone: digits })
          .eq("id", waConn.id);
        if (error) throw error;
      } else {
        const { error } = await supabase
          .from("whatsapp_connections")
          .insert({ workspace_id: workspaceId, user_id: user.id, display_phone: digits });
        if (error) throw error;
      }
      return digits;
    },
    onSuccess: () => {
      toast.success("Número de WhatsApp guardado");
      setPhoneOpen(false);
      queryClient.invalidateQueries({ queryKey: ["catalog-phone", workspaceId] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const { data: products, isLoading } = useQuery({
    queryKey: ["products", allStores ? "todas" : workspaceId],
    enabled: Boolean(workspaceId),
    queryFn: async () => {
      const select = "*, product_keywords(id, keyword), product_media(id, media_type, storage_path), product_prices(id, label, quantity, price, sort_order, delivery_fee)";
      if (allStores) {
        // Administrador: productos de todas las tiendas (editables).
        const all = [];
        for (let page = 0; page < 20; page++) {
          const { data, error } = await supabase.from("products").select(select)
            .order("name").range(page * 1000, page * 1000 + 999);
          if (error) throw error;
          all.push(...(data ?? []));
          if (!data || data.length < 1000) break;
        }
        return all;
      }
      const { data, error } = await supabase
        .from("products")
        .select(select)
        .eq("workspace_id", workspaceId!)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data;
    },
  });
  const { data: storeDirectory } = useStoreDirectory(allStores);
  const { data: sharedProducts } = useQuery({
    queryKey:["product-sharing",workspaceId],
    enabled:Boolean(workspaceId),
    queryFn:() => listMyProductShares(),
  });
  const shareByProduct = new Map((sharedProducts ?? []).map(p => [p.product_id,p]));
  const sharingMutation = useMutation({
    mutationFn:(values:{productId:string;enabled:boolean}) => setProductSharing({data:values}),
    onSuccess:(result) => {
      toast.success(result.enabled ? "Producto habilitado para compartir" : "Producto privado");
      queryClient.invalidateQueries({queryKey:["product-sharing",workspaceId]});
    },
    onError:(err:Error)=>toast.error(err.message),
  });
  const importMutation = useMutation({
    mutationFn:(code:string)=>importProductByCode({data:{code}}),
    onSuccess:(result)=>{
      toast.success(result.existing ? "Ya importaste este producto; archivos actualizados" : "Producto importado a tu tienda");
      setImportOpen(false);setImportCode("");
      queryClient.invalidateQueries({queryKey:["products"]});
      queryClient.invalidateQueries({queryKey:["product-sharing",workspaceId]});
    },
    onError:(err:Error)=>toast.error(err.message),
  });
  // Grupos por vendedor (solo en «Todas las tiendas»).
  const productGroups = (() => {
    const q = productSearch.trim().toLowerCase();
    if (!allStores) return [{ id: workspaceId ?? "propia", rows: (products ?? []).filter(p =>
      !q || `${p.name} ${p.sku ?? ""} ${shareByProduct.get(p.id)?.share_code ?? ""}`.toLowerCase().includes(q)) }];
    const map = new Map<string, NonNullable<typeof products>>();
    for (const p of products ?? []) {
      const store = storeDirectory?.get(p.workspace_id);
      if (q && !`${p.name} ${p.sku ?? ""} ${shareByProduct.get(p.id)?.share_code ?? ""} ${store?.email ?? ""} ${store?.name ?? ""}`.toLowerCase().includes(q)) continue;
      map.set(p.workspace_id, [...(map.get(p.workspace_id) ?? []), p]);
    }
    return [...map.entries()]
      .map(([id, rows]) => ({ id, rows }))
      .sort((a, b) => (storeDirectory?.get(a.id)?.email ?? "").localeCompare(storeDirectory?.get(b.id)?.email ?? ""));
  })();

  const save = useMutation({
    mutationFn: async (values: ProductForm) => {
      if (!workspaceId || !user) throw new Error("Sesión no válida");
      // Al editar, todo queda en la tienda del producto; un producto nuevo va a la tienda propia.
      const targetWorkspace = values.id && editOwner ? editOwner.workspace_id : workspaceId;
      const targetUser = values.id && editOwner ? editOwner.user_id : user.id;
      const payload = {
        workspace_id: targetWorkspace,
        user_id: targetUser,
        created_by: user.id,
        name: values.name.trim(),
        sku: values.sku.trim() || null,
        description: values.description.trim() || null,
        sales_copy: values.sales_copy.trim() || null,
        // Las opciones se guardan exclusivamente en product_prices.
        // Se mantienen las columnas heredadas en cero/null solo por compatibilidad del esquema.
        price: 0,
        promo_price: null,
        stock: Number(values.stock) || 0,
        is_active: values.is_active,
        delivery_info: values.delivery_info.trim() || null,
        pain_point: values.pain_point.trim() || null,
        discovery_question: values.discovery_question.trim() || null,
        advance_discount_percent: Number(values.advance_discount_percent) > 0
          ? Math.min(50, Number(values.advance_discount_percent)) : null,
        ai_instructions: values.ai_instructions.trim() || null,
        followup_message: values.followup_message.trim() || null,
        followup_second_message: values.followup_second_message.trim() || null,
        followup_second_minutes: Math.min(1400, Math.max(1, Number(values.followup_second_minutes) || 1380)),
        followup_minutes: Math.min(1360, Math.max(1, Number(values.followup_minutes) || 120)),
        followup_enabled: values.followup_enabled,
        no_repeat_template: values.no_repeat_template,
      };
      // Palabras clave ÚNICAS por tienda: si otro producto ya usa la misma palabra, el bot no sabe
      // cuál mandar (caso real: «cortador» en el cortador de verduras y en el adaptador para taladro).
      {
        const simple = (k: string) => k.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ");
        const wanted = [...new Set(values.keywords.split(",").map(simple).filter(Boolean))];
        if (wanted.length) {
          const { data: others, error: othersError } = await (supabase as any).from("product_keywords")
            .select("keyword, product_id, products!inner(name)")
            .eq("workspace_id", targetWorkspace);
          if (othersError) throw othersError;
          const taken = new Map<string, string>();
          for (const row of (others ?? []) as Array<{ keyword: string | null; product_id: string; products: { name: string | null } | null }>) {
            if (row.product_id === values.id) continue;
            taken.set(simple(String(row.keyword ?? "")), String(row.products?.name ?? "otro producto"));
          }
          const clashes = wanted.filter(k => taken.has(k));
          if (clashes.length) {
            throw new Error(clashes.map(k => `«${k}» ya es palabra clave de «${taken.get(k)}»`).join(" · ") +
              ". Usá palabras que sean solo de este producto, o quitásela al otro primero.");
          }
        }
      }
      let productId = values.id;
      const oldSku = productId ? String((products ?? []).find(p=>p.id===productId)?.sku ?? "").trim() : "";
      // Con SKU se revisan siempre los pedidos pendientes que no lo tengan o tengan uno viejo.
      const shouldRetrySku = Boolean(productId && payload.sku);
      void oldSku;
      if (productId) {
        // Editar nunca cambia la tienda ni el dueño del producto.
        const { workspace_id: _w, user_id: _u, created_by: _c, ...updatePayload } = payload;
        const { error } = await supabase.from("products").update(updatePayload).eq("id", productId);
        if (error) throw error;
      } else {
        const { data, error } = await supabase.from("products").insert(payload).select("id").single();
        if (error) throw error;
        productId = data.id;
      }

      const normalizedPrices = values.prices
        .map((item, index) => ({
          id: item.id,
          label: item.label.trim(),
          // «2 unidades» con cantidad 1 se corrige sola a 2.
          quantity: packQuantityFromLabel(item.label, item.quantity),
          price: Number(item.price) || 0,
          delivery_fee: Math.max(0, Math.round(Number(item.delivery_fee) || 0)),
          sort_order: index,
        }))
        .filter((item) => item.label && item.price > 0);

      // Las opciones que ya existían se ACTUALIZAN conservando su código: las ventas en curso
      // del bot guardan ese código y, si se borra y se crea de nuevo, quedan trabadas.
      const { data: currentPrices, error: currentPricesError } = await (supabase as any)
        .from("product_prices").select("id").eq("product_id", productId!);
      if (currentPricesError) throw currentPricesError;
      const currentIds = new Set(((currentPrices ?? []) as Array<{ id: string }>).map((row) => row.id));
      const keptIds = new Set(normalizedPrices.map((item) => item.id).filter((id): id is string => Boolean(id && currentIds.has(id))));
      const removedIds = [...currentIds].filter((id) => !keptIds.has(id));
      if (removedIds.length) {
        const { error } = await (supabase as any).from("product_prices").delete().in("id", removedIds);
        if (error) throw error;
      }
      for (const { id, ...item } of normalizedPrices) {
        if (id && keptIds.has(id)) {
          const { error } = await (supabase as any).from("product_prices").update(item).eq("id", id);
          if (error) throw error;
        } else {
          const { error } = await (supabase as any).from("product_prices").insert({
            workspace_id: targetWorkspace, user_id: targetUser, product_id: productId!, ...item,
          });
          if (error) throw error;
        }
      }

      const keywords = values.keywords
        .split(",")
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean);
      await supabase.from("product_keywords").delete().eq("product_id", productId!);
      if (keywords.length) {
        const { error } = await supabase.from("product_keywords").insert(
          keywords.map((keyword) => ({
            workspace_id: targetWorkspace,
            user_id: targetUser,
            product_id: productId!,
            keyword,
          })),
        );
        if (error) throw error;
      }
      if (pendingFiles.length) {
        for (const file of pendingFiles) {
          const path = await uploadWorkspaceFile("product-media", targetWorkspace, file, productId!);
          const { error } = await supabase.from("product_media").insert({
            workspace_id: targetWorkspace,
            user_id: targetUser,
            product_id: productId!,
            media_type: guessMediaType(file),
            url: path,
            storage_path: path,
          });
          if (error) throw error;
        }
      }
      // Do not make the catalog save fail when the external importer is unavailable.
      // A corrected SKU must trigger the retry immediately, not await the cron.
      let retryResult: { enabled:boolean; updated:number; sent:number; loaded:number; failed:number } | null = null;
      let retryError: string | null = null;
      if (shouldRetrySku && productId && payload.sku) {
        try {
          retryResult = await retryAfterProductSkuSave({data:{productId,sku:payload.sku}});
        } catch (e) {
          retryError = e instanceof Error ? e.message : "No se pudo ejecutar el reintento";
        }
      }
      return {productId,retryResult,retryError,shouldRetrySku};
    },
    onSuccess: ({retryResult,retryError,shouldRetrySku}) => {
      if (retryError) toast.warning("SKU guardado, pero no se pudo reintentar la carga automática: "+retryError);
      else if (shouldRetrySku && retryResult?.enabled)
        toast.success(`SKU guardado en ${retryResult.updated} pedido(s). Carga al E-commerce: ${retryResult.loaded} cargado(s), ${retryResult.failed} con observaciones.`);
      else if (shouldRetrySku && retryResult && !retryResult.enabled)
        toast.success(retryResult.updated ? `Producto guardado. SKU agregado a ${retryResult.updated} pedido(s) pendiente(s).` : "Producto guardado");
      else toast.success("Producto guardado");
      queryClient.invalidateQueries({queryKey:["product-sharing",workspaceId]});
      setOpen(false);
      setForm(createEmptyForm());
      setPendingFiles([]);
      setEditingMedia([]);
      queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function removeMedia(media: ExistingMedia) {
    try {
      if (media.storage_path) {
        await supabase.storage.from("product-media").remove([media.storage_path]);
      }
      const { error } = await supabase.from("product_media").delete().eq("id", media.id);
      if (error) throw error;
      setEditingMedia((prev) => prev.filter((m) => m.id !== media.id));
      queryClient.invalidateQueries({ queryKey: ["products"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "No se pudo eliminar el archivo");
    }
  }



  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("products").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Producto eliminado");
      queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function handleUpload(productId: string, files: FileList | null, owner?: { workspace_id: string; user_id: string }) {
    if (!files?.length || !workspaceId || !user) return;
    const targetWorkspace = owner?.workspace_id ?? workspaceId;
    const targetUser = owner?.user_id ?? user.id;
    setUploadingFor(productId);
    try {
      for (const file of Array.from(files)) {
        if (file.size > MAX_PRODUCT_MEDIA_BYTES) {
          toast.error(`${file.name} supera 50 MB`);
          continue;
        }
        const path = await uploadWorkspaceFile("product-media", targetWorkspace, file, productId);
        const { error } = await supabase.from("product_media").insert({
          workspace_id: targetWorkspace,
          user_id: targetUser,
          product_id: productId,
          media_type: guessMediaType(file),
          url: path,
          storage_path: path,
        });
        if (error) throw error;
      }
      toast.success("Archivos subidos");
      queryClient.invalidateQueries({ queryKey: ["products"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Error al subir");
    } finally {
      setUploadingFor(null);
    }
  }

  function editProduct(p: {
    id: string;
    workspace_id: string;
    user_id: string;
    name: string;
    sku: string | null;
    description: string | null;
    sales_copy: string | null;
    product_prices: {
      id: string;
      label: string;
      quantity: number;
      price: number;
      sort_order: number;
      delivery_fee?: number | null;
    }[];
    advance_discount_percent?: number | null;
    pain_point?: string | null;
    discovery_question?: string | null;
    stock: number;
    is_active: boolean;
    delivery_info: string | null;
    ai_instructions: string | null;
    followup_message: string | null;
    followup_second_message: string | null;
    followup_second_minutes: number | null;
    followup_minutes: number;
    followup_enabled: boolean;
    no_repeat_template: boolean;
    product_keywords: { keyword: string }[];
    product_media: ExistingMedia[];
  }) {
    setEditOwner({ workspace_id: p.workspace_id, user_id: p.user_id });
    setForm({
      id: p.id,
      name: p.name,
      sku: p.sku ?? "",
      description: p.description ?? "",
      sales_copy: p.sales_copy ?? "",
      prices: [...(p.product_prices ?? [])]
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((item) => ({
          id: item.id,
          label: item.label,
          quantity: String(item.quantity),
          price: String(item.price),
          delivery_fee: Number(item.delivery_fee) > 0 ? String(item.delivery_fee) : "",
        }))
        .concat((p.product_prices ?? []).length ? [] : [{ label: "1 unidad", quantity: "1", price: "" }]),
      stock: String(p.stock ?? 0),
      is_active: p.is_active,
      delivery_info: p.delivery_info ?? "",
      advance_discount_percent: Number(p.advance_discount_percent) > 0 ? String(p.advance_discount_percent) : "",
      pain_point: p.pain_point ?? "",
      discovery_question: p.discovery_question ?? "",
      ai_instructions: p.ai_instructions ?? "",
      followup_message: isGenericFollowup(p.followup_message) ? "" : p.followup_message ?? "",
      followup_second_message: isGenericFollowup(p.followup_second_message) ? "" : p.followup_second_message ?? "",
      followup_second_minutes: String(p.followup_second_minutes ?? 1380),
      followup_minutes: String(p.followup_minutes ?? 120),
      followup_enabled: p.followup_enabled,
      no_repeat_template: p.no_repeat_template,
      keywords: p.product_keywords.map((k) => k.keyword).join(", "),
    });
    setPendingFiles([]);
    setEditingMedia(p.product_media ?? []);
    setOpen(true);
  }


  return (
    <PageShell>
      <PageHeader
        title="Productos"
        description="Tu catálogo alimenta directamente las respuestas de la IA."
        actions={
          <div className="flex flex-wrap gap-2">
            <StoreScopeToggle />
            <Button
              variant={catalogPhone ? "outline" : "default"}
              disabled={!workspaceId}
              onClick={() => {
                setPhoneValue(catalogPhone);
                setPhoneOpen(true);
              }}
            >
              <Phone className="mr-1 h-4 w-4" />
              {catalogPhone ? `WhatsApp: ${catalogPhone}` : "Agregar número de WhatsApp"}
            </Button>
            <Button
              variant="outline"
              disabled={!workspaceId}
              onClick={() => {
                if (!workspaceId) return;
                navigator.clipboard.writeText(`${window.location.origin}/c/${workspaceId}`);
                toast.success("Link del catálogo copiado");
              }}
            >
              <LinkIcon className="mr-1 h-4 w-4" /> Copiar link del catálogo
            </Button>
            <Button
              variant="outline"
              disabled={!workspaceId}
              onClick={() => window.open(`/c/${workspaceId}`, "_blank", "noopener")}
            >
              <ExternalLink className="mr-1 h-4 w-4" /> Ver catálogo
            </Button>
            <Button variant="outline" disabled={!workspaceId}
              onClick={() => {setImportOpen(true);setImportCode("");}}>
              <Download className="mr-1 h-4 w-4" /> Importar por ID
            </Button>
            <Button
              onClick={() => {
                setEditOwner(null);
                setForm(createEmptyForm());
                setPendingFiles([]);
                setEditingMedia([]);
                setOpen(true);
              }}
            >
              <Plus className="mr-1 h-4 w-4" /> Nuevo producto
            </Button>
          </div>
        }

      />

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-xl">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input className="pl-9 pr-9" placeholder={allStores ? "Buscar producto, SKU, ID o vendedor..." : "Buscar producto por nombre, SKU o ID..."}
            value={productSearch} onChange={e=>setProductSearch(e.target.value)} />
          {productSearch && <button type="button" aria-label="Limpiar búsqueda" onClick={()=>setProductSearch("")}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"><X className="h-4 w-4"/></button>}
        </div>
        <p className="text-sm text-muted-foreground">{productGroups.reduce((sum,g)=>sum+g.rows.length,0)} productos encontrados</p>
      </div>
      {isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-52 w-full" />
          ))}
        </div>
      ) : !products?.length ? (
        <EmptyState
          title="Todavía no tienes productos"
          description="Crea tu primer producto con su copy de venta y palabras clave para que la IA pueda detectarlo."
          action={
            <Button
              onClick={() => {
                setEditOwner(null);
                setForm(createEmptyForm());
                setPendingFiles([]);
                setEditingMedia([]);
                setOpen(true);
              }}
            >
              <Plus className="mr-1 h-4 w-4" /> Crear producto
            </Button>
          }
        />
      ) : (
        <div className="space-y-6">
        {productGroups.every(g=>g.rows.length===0) && (
          <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">No encontramos productos con esa búsqueda.</p>
        )}
        {productGroups.map((group) => (
        <section key={group.id} className="space-y-3">
          {allStores && (
            <div className="sticky top-14 z-[5] flex flex-wrap items-center gap-2 rounded-lg border bg-background/95 px-3 py-2 backdrop-blur">
              <Mail className="h-4 w-4 text-primary" />
              <span className="font-semibold">{storeDirectory?.get(group.id)?.email ?? "sin correo"}</span>
              <span className="text-sm text-muted-foreground">· {storeDirectory?.get(group.id)?.name ?? "Tienda"}</span>
              <Badge variant="secondary" className="ml-auto">{group.rows.filter((r) => r.is_active).length} activos / {group.rows.length}</Badge>
            </div>
          )}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {group.rows.map((p) => (
            <Card key={p.id} className="flex flex-col">
              <CardContent className="flex flex-1 flex-col gap-3 p-5">
                {p.workspace_id === workspaceId && shareByProduct.get(p.id) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/50 px-2.5 py-2">
                    <div className="min-w-0">
                      <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">ID para compartir</p>
                      <p className="font-mono text-xs font-semibold">{shareByProduct.get(p.id)!.share_code}</p>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button size="icon" variant="ghost" aria-label="Copiar ID del producto"
                        onClick={async()=>{
                          await navigator.clipboard.writeText(shareByProduct.get(p.id)!.share_code);
                          toast.success("ID copiado");
                        }}><Copy className="h-3.5 w-3.5"/></Button>
                      <Button size="sm" variant={shareByProduct.get(p.id)!.enabled ? "secondary" : "outline"}
                        disabled={sharingMutation.isPending}
                        onClick={()=>sharingMutation.mutate({productId:p.id,enabled:!shareByProduct.get(p.id)!.enabled})}>
                        <Share2 className="mr-1 h-3.5 w-3.5"/>
                        {shareByProduct.get(p.id)!.enabled ? "Compartido" : "Habilitar compartir"}
                      </Button>
                    </div>
                  </div>
                )}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="truncate font-semibold">{p.name}</h3>
                    <p className="text-xs text-muted-foreground">{p.sku || "Sin SKU"}</p>
                  </div>
                  <Badge variant={p.is_active ? "default" : "secondary"}>
                    {p.is_active ? "Activo" : "Inactivo"}
                  </Badge>
                </div>
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">Opciones de precio</span>
                    <span className="text-xs text-muted-foreground">Stock {p.stock}</span>
                  </div>
                  {p.product_prices?.length > 0 ? (
                    <div className="space-y-1.5">
                      {[...p.product_prices]
                        .sort((a, b) => a.sort_order - b.sort_order)
                        .slice(0, 3)
                        .map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between gap-3 rounded-md bg-muted/50 px-2.5 py-1.5 text-sm"
                          >
                            <span className="truncate">{item.label}</span>
                            <span className="shrink-0 font-semibold">{formatGs(item.price)}</span>
                          </div>
                        ))}
                      {p.product_prices.length > 3 && (
                        <p className="text-xs text-muted-foreground">
                          +{p.product_prices.length - 3} precios más
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="text-sm text-destructive">Sin precios cargados</p>
                  )}
                </div>
                <p className="line-clamp-2 text-sm text-muted-foreground">
                  {p.sales_copy || p.description || "Sin copy de venta"}
                </p>
                <div className="flex flex-wrap gap-1">
                  {p.product_keywords.slice(0, 6).map((k) => (
                    <Badge key={k.id} variant="outline" className="text-[10px]">
                      {k.keyword}
                    </Badge>
                  ))}
                </div>
                <div className="mt-auto flex items-center gap-2 pt-2">
                  <Button size="sm" variant="outline" onClick={() => editProduct(p)}>
                    <Pencil className="mr-1 h-3.5 w-3.5" /> Editar
                  </Button>
                  <label className="inline-flex">
                    <input
                      type="file"
                      multiple
                      className="hidden"
                      onChange={(e) => handleUpload(p.id, e.target.files, { workspace_id: p.workspace_id, user_id: p.user_id })}
                    />
                    <span className="inline-flex h-8 cursor-pointer items-center rounded-md border border-input px-3 text-xs font-medium hover:bg-accent">
                      {uploadingFor === p.id ? (
                        <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Upload className="mr-1 h-3.5 w-3.5" />
                      )}
                      Archivos ({p.product_media.length})
                    </span>
                  </label>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="ml-auto"
                    onClick={() => setDeleteId(p.id)}
                    aria-label="Eliminar"
                  >
                    <Trash2 className="h-4 w-4 text-destructive" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
        </section>
        ))}
        </div>
      )}

      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Importar producto por ID</DialogTitle>
            <DialogDescription>Ingresá el código que otro vendedor habilitó para compartir. Se creará una copia independiente en tu tienda, con precios, fotos y textos; tus pedidos, bancos y entrenamiento no cambian.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="share-code">ID del producto</Label>
            <Input id="share-code" placeholder="SKY-..." value={importCode}
              onChange={e=>setImportCode(e.target.value.toUpperCase().trim())}
              onKeyDown={e=>{if(e.key==="Enter" && importCode.trim() && !importMutation.isPending) importMutation.mutate(importCode.trim());}} />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={()=>setImportOpen(false)}>Cancelar</Button>
            <Button disabled={importMutation.isPending || !importCode.trim()}
              onClick={()=>importMutation.mutate(importCode.trim())}>
              {importMutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin"/> : <Download className="mr-2 h-4 w-4"/>}
              Importar producto
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-5xl">
          <DialogHeader>
            <DialogTitle>{form.id ? "Editar producto" : "Nuevo producto"}</DialogTitle>
            <DialogDescription>
              La IA usará este contenido para responder y cerrar ventas. Puedes adjuntar hasta{" "}
              {MEDIA_LIMITS.image} imágenes, {MEDIA_LIMITS.video} videos y {MEDIA_LIMITS.audio}{" "}
              audios.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <ProductMediaManager
                existing={editingMedia}
                pending={pendingFiles}
                onPendingChange={setPendingFiles}
                onRemoveExisting={removeMedia}
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Nombre</Label>
              <Input
                value={form.name}
                maxLength={140}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label>SKU</Label>
              <Input value={form.sku} onChange={(e) => setForm({ ...form, sku: e.target.value })} />
            </div>
            <div className="space-y-1.5">
              <Label>Stock</Label>
              <Input
                type="number"
                value={form.stock}
                onChange={(e) => setForm({ ...form, stock: e.target.value })}
              />
            </div>
            <div className="space-y-3 sm:col-span-2">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <Label>Opciones de precio</Label>
                  <p className="text-xs text-muted-foreground">
                    Agrega una opción por cada cantidad o presentación disponible.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setForm((current) => ({
                      ...current,
                      prices: [
                        ...current.prices,
                        { label: "", quantity: "1", price: "" },
                      ],
                    }))
                  }
                >
                  <Plus className="mr-1 h-4 w-4" /> Agregar precio
                </Button>
              </div>

              {form.prices.length === 0 ? (
                <div className="rounded-md border border-dashed p-4 text-center text-sm text-muted-foreground">
                  Debes agregar al menos una opción de precio.
                </div>
              ) : (
                <div className="space-y-2">
                  {form.prices.map((item, index) => (
                    <div
                      key={item.id ?? `new-${index}`}
                      className="grid gap-2 rounded-md border p-3 sm:grid-cols-[minmax(0,1fr)_90px_minmax(0,150px)_minmax(0,130px)_40px]"
                    >
                      <div className="space-y-1">
                        <Label className="text-xs">Nombre</Label>
                        <Input
                          placeholder="Ej. 2 unidades"
                          value={item.label}
                          onChange={(e) =>
                            setForm((current) => ({
                              ...current,
                              prices: current.prices.map((priceItem, currentIndex) =>
                                currentIndex === index
                                  ? { ...priceItem, label: e.target.value }
                                  : priceItem,
                              ),
                            }))
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs">Cantidad</Label>
                        <Input
                          type="number"
                          min="1"
                          value={item.quantity}
                          onChange={(e) =>
                            setForm((current) => ({
                              ...current,
                              prices: current.prices.map((priceItem, currentIndex) =>
                                currentIndex === index
                                  ? { ...priceItem, quantity: e.target.value }
                                  : priceItem,
                              ),
                            }))
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs">Precio total (₲)</Label>
                        <Input
                          type="number"
                          min="0"
                          placeholder="350000"
                          value={item.price}
                          onChange={(e) =>
                            setForm((current) => ({
                              ...current,
                              prices: current.prices.map((priceItem, currentIndex) =>
                                currentIndex === index
                                  ? { ...priceItem, price: e.target.value }
                                  : priceItem,
                              ),
                            }))
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs">Delivery (₲)</Label>
                        <Input
                          type="number"
                          min="0"
                          placeholder="0 = gratis"
                          title="Solo en ciudades con pago al recibir sin costo propio en Zonas de cobertura. Nunca en encomienda ni sumado al costo de la ciudad."
                          value={item.delivery_fee ?? ""}
                          onChange={(e) =>
                            setForm((current) => ({
                              ...current,
                              prices: current.prices.map((priceItem, currentIndex) =>
                                currentIndex === index
                                  ? { ...priceItem, delivery_fee: e.target.value }
                                  : priceItem,
                              ),
                            }))
                          }
                        />
                      </div>
                      <div className="flex items-end">
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          aria-label={`Eliminar precio ${index + 1}`}
                          disabled={form.prices.length === 1}
                          onClick={() =>
                            setForm((current) => ({
                              ...current,
                              prices: current.prices.filter(
                                (_, currentIndex) => currentIndex !== index,
                              ),
                            }))
                          }
                        >
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      </div>
                      {(() => {
                        // Ficha de ahorro: cuánto ahorra el cliente con esta opción frente a comprar de a 1.
                        const qty = packQuantityFromLabel(item.label, item.quantity);
                        const unit = form.prices.find(p => packQuantityFromLabel(p.label, p.quantity) === 1 && Number(p.price) > 0);
                        if (!unit || qty <= 1 || !(Number(item.price) > 0)) return null;
                        const unitTotal = (Number(unit.price) + (Number(unit.delivery_fee) || 0)) * qty;
                        const optionTotal = Number(item.price) + (Number(item.delivery_fee) || 0);
                        const saved = Math.round(unitTotal - optionTotal);
                        const pct = Math.round((saved / unitTotal) * 100);
                        return saved > 0 ? (
                          <p className="rounded-md bg-emerald-500/10 px-2 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400 sm:col-span-5">
                            💰 Ahorra ₲ {saved.toLocaleString("es-PY")} ({pct}%) frente a comprar {qty} de a 1 · sale ₲ {Math.round(optionTotal / qty).toLocaleString("es-PY")} c/u
                          </p>
                        ) : saved < 0 ? (
                          <p className="rounded-md bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-600 dark:text-amber-400 sm:col-span-5">
                            ⚠️ Esta opción sale ₲ {Math.abs(saved).toLocaleString("es-PY")} MÁS cara que comprar {qty} de a 1. Revisá el precio.
                          </p>
                        ) : null;
                      })()}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Descripción</Label>
              <Textarea
                rows={2}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Copy de venta</Label>
              <Textarea
                rows={4}
                value={form.sales_copy}
                onChange={(e) => setForm({ ...form, sales_copy: e.target.value })}
              />
            </div>
            <div className="space-y-3 sm:col-span-2 rounded-md border border-sky-500/30 bg-sky-500/5 p-3">
              <p className="text-sm font-semibold">🤝 Venta consultiva (para cerrar más ventas)</p>
              <div className="space-y-1.5">
                <Label>¿Qué problema le resuelve al cliente?</Label>
                <Textarea
                  rows={2}
                  placeholder="Ej.: no poder limpiar debajo de la heladera porque pesa mucho y se junta suciedad"
                  value={form.pain_point}
                  onChange={(e) => setForm({ ...form, pain_point: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label>Pregunta para conocer al cliente</Label>
                <Input
                  placeholder="Ej.: ¿Lo querés para la heladera o para el lavarropas? 😊"
                  value={form.discovery_question}
                  onChange={(e) => setForm({ ...form, discovery_question: e.target.value })}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                El bot hace esta pregunta después del precio (en vez de «¿Cuál te interesa?»), conecta el producto con el problema del
                cliente, lo usa para responder «está caro» o «dejame pensarlo», y en los mensajes de seguimiento.
              </p>
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Palabras clave (separadas por coma)</Label>
              <Input
                value={form.keywords}
                onChange={(e) => setForm({ ...form, keywords: e.target.value })}
                placeholder="reloj, reloj inteligente, smartwatch"
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Información de entrega</Label>
              <Textarea
                rows={2}
                value={form.delivery_info}
                onChange={(e) => setForm({ ...form, delivery_info: e.target.value })}
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2 rounded-md border p-3">
              <Label>💸 Descuento por pago anticipado (%)</Label>
              <Input
                type="number"
                min="0"
                max="50"
                className="max-w-[140px]"
                placeholder="Ej. 5"
                value={form.advance_discount_percent}
                onChange={(e) => setForm({ ...form, advance_discount_percent: e.target.value })}
              />
              <p className="text-xs text-muted-foreground">
                Solo en ciudades con pago al recibir: si el cliente paga antes por transferencia, el bot le ofrece este descuento
                y registra el pedido con el total rebajado. Vacío = sin descuento. El delivery de cada precio se cobra solo en
                ciudades con pago al recibir que no tienen costo de envío propio en Zonas de cobertura (nunca en encomienda).
              </p>
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Instrucciones específicas para la IA</Label>
              <Textarea
                rows={3}
                value={form.ai_instructions}
                onChange={(e) => setForm({ ...form, ai_instructions: e.target.value })}
              />
            </div>
            <div className="space-y-1.5 rounded-lg border border-primary/30 bg-primary/5 p-3 text-sm sm:col-span-2">
              <p className="font-medium">✨ Seguimiento inteligente</p>
              <p className="text-xs text-muted-foreground">
                La IA escribe un mensaje <strong>distinto para cada cliente</strong>: lee su chat, usa su nombre, el producto y
                «¿Qué problema le resuelve?». Ejemplo: «¡Hola Ana! 😊 ¿Pudiste ver lo del cepillo? Me contaste que las juntas
                del baño te cansan… ¿Querés que te cuente cómo se usa?». Nunca inventa precios, descuentos ni plazos de entrega.
              </p>
              <p className="text-xs text-muted-foreground">
                Dejá los campos de abajo <strong>vacíos</strong> para que la IA escriba todo. Si escribís una idea (por ejemplo
                una promo real), la IA la usa como base y la adapta a cada cliente.
              </p>
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>1.º seguimiento — idea base (opcional, se envía a las 2 horas)</Label>
              <Textarea rows={2} value={form.followup_message}
                placeholder="Vacío = la IA lo escribe para cada cliente. Ej.: «Mencioná que el envío es gratis en Asunción»"
                onChange={(e) => setForm({ ...form, followup_message: e.target.value })} />
              <p className="text-xs text-muted-foreground">El enlace del catálogo se agregará automáticamente al final del mensaje.</p>
            </div>
            <div className="space-y-1.5">
              <Label>Primer seguimiento (minutos)</Label>
              <Input type="number" min={1} max={1360} value={form.followup_minutes}
                onChange={(e) => setForm({ ...form, followup_minutes: e.target.value })} />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>2.º seguimiento — idea base del último mensaje (opcional, a las 23 horas)</Label>
              <Textarea rows={2} value={form.followup_second_message}
                placeholder="Vacío = la IA pregunta con naturalidad qué lo frenó (precio, entrega, dudas)"
                onChange={(e) => setForm({ ...form, followup_second_message: e.target.value })} />
            </div>
            <div className="space-y-1.5">
              <Label>Segundo seguimiento (minutos, máximo 1400)</Label>
              <Input type="number" min={1} max={1400} value={form.followup_second_minutes}
                onChange={(e) => setForm({ ...form, followup_second_minutes: e.target.value })} />
              <p className="text-xs text-muted-foreground">El envío se cancela si faltan menos de 20 minutos para que cierre la ventana de 24 horas.</p>
            </div>
            <div className="space-y-3 pt-6">
              <div className="flex items-center gap-2">
                <Switch
                  checked={form.followup_enabled}
                  onCheckedChange={(v) => setForm({ ...form, followup_enabled: v })}
                />
                <Label className="text-sm">Seguimiento activo</Label>
              </div>
              <div className="flex items-center gap-2">
                <Switch
                  checked={form.no_repeat_template}
                  onCheckedChange={(v) => setForm({ ...form, no_repeat_template: v })}
                />
                <Label className="text-sm">No repetir plantilla</Label>
              </div>
              <div className="flex items-center gap-2">
                <Switch
                  checked={form.is_active}
                  onCheckedChange={(v) => setForm({ ...form, is_active: v })}
                />
                <Label className="text-sm">Producto activo</Label>
              </div>
            </div>
          </div>
            <div className="lg:sticky lg:top-0 lg:self-start">
              <ProductPreview
                name={form.name}
                salesCopy={form.sales_copy}
                description={form.description}
                price={form.prices[0]?.price ?? "0"}
                promoPrice=""
                deliveryInfo={form.delivery_info}
                keywords={form.keywords}
                existing={editingMedia}
                pending={pendingFiles}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              <X className="mr-1 h-4 w-4" /> Cancelar
            </Button>
            <Button
              onClick={() => {
                if (!form.name.trim()) {
                  toast.error("El nombre es obligatorio");
                  return;
                }
                if (form.prices.length === 0) {
                  toast.error("Agrega al menos una opción de precio");
                  return;
                }
                const incompletePrice = form.prices.find(
                  (item) =>
                    !item.label.trim() ||
                    (Number(item.quantity) || 0) < 1 ||
                    (Number(item.price) || 0) <= 0,
                );
                if (incompletePrice) {
                  toast.error("Completa el nombre, la cantidad y el precio de cada opción");
                  return;
                }
                save.mutate(form);
              }}
              disabled={save.isPending}
            >
              {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Guardar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={Boolean(deleteId)} onOpenChange={(o) => !o && setDeleteId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Eliminar producto?</AlertDialogTitle>
            <AlertDialogDescription>
              Se eliminarán también sus archivos, palabras clave y seguimientos.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleteId) remove.mutate(deleteId);
                setDeleteId(null);
              }}
            >
              Eliminar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog open={phoneOpen} onOpenChange={setPhoneOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Número de WhatsApp del catálogo</DialogTitle>
            <DialogDescription>
              A este número llegan los mensajes de compra desde el botón “Tocá aquí para comprar”.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="catalog-phone">Número con código de país</Label>
            <Input
              id="catalog-phone"
              inputMode="numeric"
              placeholder="595981123456"
              value={phoneValue}
              onChange={(e) => setPhoneValue(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">Solo números, sin + ni espacios.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPhoneOpen(false)}>
              Cancelar
            </Button>
            <Button onClick={() => savePhone.mutate(phoneValue)} disabled={savePhone.isPending}>
              {savePhone.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Guardar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
