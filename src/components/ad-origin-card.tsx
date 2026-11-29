import { useState } from "react";
import {
  ExternalLink,
  ImageOff,
  Megaphone,
  Play,
} from "lucide-react";
import { formatDate } from "@/lib/format";

type Props = {
  adId: string;
  mediaUrl?: string | null;
  mediaType?: string | null;
  sourceUrl?: string | null;
  title?: string | null;
  copy?: string | null;
  date?: string | null;
};

function normalizeUrl(value?: string | null) {
  const url = value?.trim();

  if (!url) return null;

  if (/^https?:\/\//i.test(url)) {
    return url;
  }

  return `https://${url}`;
}

/**
 * Abre el anuncio en la Biblioteca de anuncios de Meta usando el mismo
 * formato de URL que Meta genera al seleccionar un anuncio por su ID.
 *
 * El source_id de Click to WhatsApp puede abrir correctamente con esta URL
 * siempre que Meta todavía tenga el anuncio disponible en la biblioteca.
 */
function buildMetaAdLibraryUrl(adId: string) {
  const cleanAdId = adId.trim();

  if (!cleanAdId) return null;

  const params = new URLSearchParams({
    active_status: "active",
    ad_type: "all",
    country: "PY",
    id: cleanAdId,
    is_targeted_country: "false",
    media_type: "all",
  });

  return `https://www.facebook.com/ads/library/?${params.toString()}`;
}

function detectVideo(
  mediaUrl?: string | null,
  mediaType?: string | null,
) {
  const normalizedType = mediaType?.trim().toLowerCase();

  if (
    normalizedType === "video" ||
    normalizedType === "video/mp4" ||
    normalizedType?.startsWith("video/")
  ) {
    return true;
  }

  return /\.(mp4|webm|ogg|mov|m4v|3gp)(?:\?.*)?$/i.test(mediaUrl ?? "");
}

export function AdOriginCard({
  adId,
  mediaUrl,
  mediaType,
  sourceUrl,
  title,
  copy,
  date,
}: Props) {
  const [showAll, setShowAll] = useState(false);
  /*
   * Si Meta envió source_url, se prioriza esa URL.
   * Si no existe, se construye la URL completa de la Biblioteca de anuncios.
   */
  const targetUrl =
    normalizeUrl(sourceUrl) ??
    buildMetaAdLibraryUrl(adId);

  // Un link a la publicación de Facebook no es un archivo: no se puede mostrar en el reproductor.
  // Y las imágenes de Meta vencen en horas: si fallan, se muestra el aviso en vez del cuadro roto.
  const [mediaBroken, setMediaBroken] = useState(false);
  const isPostLink = Boolean(mediaUrl && /^https?:\/\/(?:www\.|m\.|web\.)?facebook\.com\//i.test(mediaUrl.trim()));
  const shownMedia = !mediaBroken && !isPostLink ? mediaUrl : null;
  const isVideo = detectVideo(shownMedia, mediaType);

  const openAd = () => {
    if (!targetUrl) return;

    window.open(
      targetUrl,
      "_blank",
      "noopener,noreferrer",
    );
  };

  const handleKeyDown = (
    event: React.KeyboardEvent<HTMLElement>,
  ) => {
    if (!targetUrl) return;

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openAd();
    }
  };

  return (
    <article
      role={targetUrl ? "link" : undefined}
      tabIndex={targetUrl ? 0 : undefined}
      onClick={openAd}
      onKeyDown={handleKeyDown}
      className={[
        "mx-auto w-full max-w-3xl overflow-hidden rounded-xl border border-border bg-card shadow-sm",
        targetUrl
          ? "cursor-pointer transition-all hover:border-primary/50 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          : "",
      ].join(" ")}
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
        <Megaphone className="h-4 w-4 shrink-0 text-primary" />

        <span className="text-sm font-medium">
          Anuncio
        </span>

        <span className="ml-auto max-w-[55%] truncate text-[11px] text-muted-foreground">
          {adId}
        </span>

        {targetUrl && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              openAd();
            }}
            aria-label="Abrir anuncio en Meta"
            title="Abrir anuncio en Meta"
            className="shrink-0 text-muted-foreground transition-colors hover:text-primary"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="flex gap-3 p-3">
        <div className="relative h-28 w-28 shrink-0 overflow-hidden rounded-lg bg-muted">
          {shownMedia ? (
            isVideo ? (
              <>
                <video
                  src={shownMedia}
                  onError={() => setMediaBroken(true)}
                  controls
                  playsInline
                  preload="metadata"
                  className="h-full w-full object-cover"
                  onClick={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                />

                <span className="pointer-events-none absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/70 text-white shadow">
                  <Play className="h-3.5 w-3.5 fill-current" />
                </span>
              </>
            ) : (
              <img
                src={shownMedia}
                onError={() => setMediaBroken(true)}
                alt={
                  title
                    ? `Anuncio ${title}`
                    : "Creatividad del anuncio"
                }
                loading="lazy"
                className="h-full w-full object-cover"
              />
            )
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-muted-foreground">
              {isPostLink || (mediaBroken && /video/i.test(mediaType ?? "")) ? (
                <>
                  <Play className="h-6 w-6" />
                  <span className="px-1 text-center text-[10px] leading-tight">
                    Video del anuncio · tocá para verlo en Meta
                  </span>
                </>
              ) : (
                <>
                  <ImageOff className="h-6 w-6" />
                  <span className="text-[10px]">
                    {mediaBroken ? "Imagen vencida" : "Sin multimedia"}
                  </span>
                </>
              )}
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">
            {title || "Anuncio sin nombre"}
          </p>

          <p className={`mt-1 whitespace-pre-wrap text-sm leading-5 text-muted-foreground ${showAll ? "" : "line-clamp-5"}`}>
            {copy ||
              "El cliente inició la conversación desde este anuncio."}
          </p>
          {copy && copy.length > 220 && (
            <button type="button" className="mt-1 text-xs font-medium text-primary hover:underline"
              onClick={(event) => { event.stopPropagation(); setShowAll(v => !v); }}>
              {showAll ? "Ver menos" : "Ver todo el copy"}
            </button>
          )}

          {targetUrl && (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                openAd();
              }}
              className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              Ver anuncio en Meta
              <ExternalLink className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {date && (
        <p className="border-t border-border px-3 py-2 text-right text-[10px] text-muted-foreground">
          {formatDate(date)}
        </p>
      )}
    </article>
  );
}
