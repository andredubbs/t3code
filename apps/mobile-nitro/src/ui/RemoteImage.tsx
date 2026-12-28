import { memo } from "react";
import { Image } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { platformFetch } from "../platform/globals.ts";
import { decodeDataImageUri, decodeInlineSvgDataUrl, isInlineSvgDataUrl } from "./dataImageUri.ts";
import { rasterizeSvg } from "./uikit.ts";

// Nitro's Image takes no URL, only bytes or bundled images, so remote and data URLs are loaded here.
// One loader per URL: rows that scroll back in reuse it, and native code caches its decode.
type LoaderCache = Map<string, { loader: ImageLoader; load: () => Promise<ArrayBuffer> }>;
const loaders: LoaderCache = new Map();
const svgLoaders: LoaderCache = new Map();
const ICO_URL =
  /^data:image\/(?:x-icon|vnd\.microsoft\.icon|ico)[;,]|^https?:[^?#]*\.ico(?:$|[?#])/i;
const MAX_LOADERS = 300;
const MAX_SVG_LOADERS = 100;
// Enough for a full-width inline embed at 3x without blowing memory.
const SVG_PIXEL_SIZE = 960;

const layoutBySize = new Map<
  number,
  { readonly width: number; readonly height: number; readonly overflow: "hidden" }
>();
const styleByRadius = new Map<number, { readonly cornerRadius: number }>();

function imageLayout(size: number) {
  let layout = layoutBySize.get(size);
  if (layout === undefined) {
    layout = { width: size, height: size, overflow: "hidden" };
    layoutBySize.set(size, layout);
  }
  return layout;
}

function imageStyle(radius: number) {
  let style = styleByRadius.get(radius);
  if (style === undefined) {
    style = { cornerRadius: radius };
    styleByRadius.set(radius, style);
  }
  return style;
}

export async function downloadImage(url: string): Promise<ArrayBuffer> {
  const response = await platformFetch(url);
  if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
  return response.arrayBuffer();
}

function cachedLoader(
  cache: LoaderCache,
  key: string,
  limit: number,
  load: () => Promise<ArrayBuffer>,
  decodeOnLoad = true,
): ImageLoader {
  const cached = cache.get(key);
  if (cached !== undefined) return cached.loader;
  if (cache.size >= limit) cache.delete(cache.keys().next().value!);
  const loader = new ImageLoader(
    async () => {
      try {
        return await load();
      } catch (error) {
        // Compare callbacks so the native loader never holds a reference to itself.
        if (cache.get(key)?.load === load) cache.delete(key);
        throw error;
      }
    },
    { allowCaching: true, decodeOnLoad },
  );
  cache.set(key, { loader, load });
  return loader;
}

export function imageLoaderFor(url: string): ImageLoader {
  return cachedLoader(
    loaders,
    url,
    MAX_LOADERS,
    async () => {
      if (!/^data:/i.test(url)) return downloadImage(url);
      const bytes = decodeDataImageUri(url);
      if (bytes === null || bytes.byteLength === 0) throw new Error("Invalid data image URI");
      return bytes;
    },
    // iOS can't prepare a palette .ico off the main thread, and the loader then fails; it does draw.
    !ICO_URL.test(url),
  );
}

/** UIImage and Android BitmapFactory cannot decode SVG, so SVG sources are rasterized first. */
export function svgImageLoaderFor(url: string, pixelSize = SVG_PIXEL_SIZE): ImageLoader {
  return cachedLoader(svgLoaders, `${pixelSize}:${url}`, MAX_SVG_LOADERS, async () => {
    if (isInlineSvgDataUrl(url)) {
      const svg = decodeInlineSvgDataUrl(url);
      if (svg === null || svg.trim().length === 0) throw new Error("Invalid inline SVG data URI");
      return rasterizeSvg(svg, pixelSize);
    }
    const response = await platformFetch(url);
    if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
    return rasterizeSvg(await response.text(), pixelSize);
  });
}

/** A remote image, e.g. an avatar, as a round square of `size`. */
export const RemoteImage = memo(function RemoteImage(props: {
  readonly url: string;
  readonly size: number;
  readonly cornerRadius?: number;
}) {
  return (
    <Image
      image={imageLoaderFor(props.url)}
      resizeMode="cover"
      layout={imageLayout(props.size)}
      style={imageStyle(props.cornerRadius ?? props.size / 2)}
    />
  );
});
