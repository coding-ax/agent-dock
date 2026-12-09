/**
 * 分享卡片 DOM → 高清 @2x PNG 光栅化、本地下载与剪贴板图片写入工具。
 * modern-screenshot 按需懒加载，不增加首屏包体。
 */

export interface RasterizeShareCardOptions {
  scale?: number;
  backgroundColor?: string | null;
}

export interface RasterizeShareCardResult {
  blob: Blob;
  width: number;
  height: number;
  scale: number;
}

export type CopyImageResult =
  | { ok: true }
  | { ok: false; reason: 'unsupported' | 'failed'; message?: string };

async function waitForFontsAndImages(root: HTMLElement): Promise<void> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await Promise.race([
      document.fonts.ready.catch(() => undefined),
      new Promise<void>(resolve => window.setTimeout(resolve, 1_500))
    ]);
  }

  const images = Array.from(root.querySelectorAll('img'));
  if (!images.length) return;

  await Promise.all(
    images.map(async img => {
      if (!img.complete) {
        await new Promise<void>(resolve => {
          const done = () => resolve();
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
          window.setTimeout(done, 2_000);
        });
      }
      if (typeof img.decode === 'function') {
        try {
          await img.decode();
        } catch {
          // 忽略个别已加载 SVG/图片 decode 告警，不阻塞整体导出
        }
      }
    })
  );
}

/**
 * 为克隆出的 SVG 补齐 xmlns 与实测像素宽高，防止 Mermaid / QRCode / Lucide 图标在
 * foreignObject 光栅化时出现零尺寸或比例漂移。
 */
function normalizeClonedSvgs(sourceRoot: HTMLElement, clonedRoot: HTMLElement): void {
  const sourceSvgs = Array.from(sourceRoot.querySelectorAll('svg'));
  const clonedSvgs = Array.from(clonedRoot.querySelectorAll('svg'));
  const count = Math.min(sourceSvgs.length, clonedSvgs.length);

  for (let i = 0; i < count; i++) {
    const srcSvg = sourceSvgs[i]!;
    const dstSvg = clonedSvgs[i]!;
    if (!dstSvg.getAttribute('xmlns')) {
      dstSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }
    const rect = srcSvg.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const w = Math.round(rect.width * 100) / 100;
      const h = Math.round(rect.height * 100) / 100;
      if (!dstSvg.getAttribute('width') || dstSvg.getAttribute('width') === '100%') {
        dstSvg.setAttribute('width', String(w));
      }
      if (!dstSvg.getAttribute('height') || dstSvg.getAttribute('height') === '100%') {
        dstSvg.setAttribute('height', String(h));
      }
    }
  }
}

export async function rasterizeShareCardToBlob(
  element: HTMLElement,
  options: RasterizeShareCardOptions = {}
): Promise<RasterizeShareCardResult> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('Image export is only available in a browser environment.');
  }

  await waitForFontsAndImages(element);

  const scale = options.scale ?? 2;
  const rect = element.getBoundingClientRect();
  const logicalWidth = Math.max(1, Math.ceil(Math.max(rect.width, element.scrollWidth)));
  const logicalHeight = Math.max(1, Math.ceil(Math.max(rect.height, element.scrollHeight)));

  const { domToBlob } = await import('modern-screenshot');

  // 在读取 computedStyle 之前先将根节点切入静态捕获态并移除焦点，彻底杜绝 hover/focus 描边与交互浮标混入成图
  const activeEl = document.activeElement;
  if (activeEl instanceof HTMLElement && element.contains(activeEl)) {
    activeEl.blur();
  }
  const prevCaptureAttr = element.getAttribute('data-export-capture');
  element.setAttribute('data-export-capture', 'true');

  let blob: Blob | null = null;
  try {
    blob = await domToBlob(element, {
      scale,
      width: logicalWidth,
      height: logicalHeight,
      type: 'image/png',
      backgroundColor: options.backgroundColor ?? null,
      maximumCanvasSize: 16_384,
      features: {
        copyScrollbar: false,
        removeAbnormalAttributes: true,
        removeControlCharacter: true,
        fixSvgXmlDecode: true,
        restoreScrollPosition: false
      },
      filter: node => {
        if (node instanceof Element && node.getAttribute('data-export-ignore') === 'true') {
          return false;
        }
        return true;
      },
      onCloneNode: cloned => {
        if (cloned instanceof HTMLElement) {
          cloned.setAttribute('data-export-capture', 'true');
          normalizeClonedSvgs(element, cloned);
        }
      }
    });
  } finally {
    if (prevCaptureAttr === null) element.removeAttribute('data-export-capture');
    else element.setAttribute('data-export-capture', prevCaptureAttr);
  }

  if (!blob) {
    throw new Error('Failed to render PNG image.');
  }

  return {
    blob,
    width: Math.round(logicalWidth * scale),
    height: Math.round(logicalHeight * scale),
    scale
  };
}

export function downloadPngBlob(blob: Blob, filename: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof URL === 'undefined') return;
  const safeName = filename.toLowerCase().endsWith('.png') ? filename : `${filename}.png`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
}

export function canCopyImageToClipboard(): boolean {
  return (
    typeof navigator !== 'undefined'
    && typeof navigator.clipboard?.write === 'function'
    && typeof ClipboardItem !== 'undefined'
  );
}

export async function copyPngBlobToClipboard(blob: Blob): Promise<CopyImageResult> {
  if (!canCopyImageToClipboard()) {
    return { ok: false, reason: 'unsupported' };
  }
  try {
    const item = new ClipboardItem({ 'image/png': blob });
    await navigator.clipboard.write([item]);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: 'failed',
      message: err instanceof Error ? err.message : undefined
    };
  }
}
