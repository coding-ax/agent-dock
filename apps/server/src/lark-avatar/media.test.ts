import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectFileMagic,
  detectImageMagic,
  extractInlineImages,
  isLarkImageKey,
  LarkAvatarMediaError,
  resolveLarkAvatarFile,
  resolveLarkAvatarImage
} from './media.js';

const tempDirs: string[] = [];

const makeTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-dock-avatar-media-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// 1x1 valid PNG / JPEG / GIF / WebP / BMP headers
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF89_BYTES = Uint8Array.from(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary'));
const WEBP_BYTES = Uint8Array.from(Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary'));
const BMP_BYTES = Uint8Array.from([0x42, 0x4d, 0x1e, 0x00, 0x00, 0x00, 0x00, 0x00]);
const PDF_BYTES = Uint8Array.from(Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'utf8'));
const ZIP_BYTES = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const GZ_BYTES = Uint8Array.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
const MP3_BYTES = Uint8Array.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);
const WAV_BYTES = Uint8Array.from(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary'));
const MP4_BYTES = Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const ELF_BYTES = Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const PE_BYTES = (() => {
  const buf = new Uint8Array(72);
  buf[0] = 0x4d; buf[1] = 0x5a; // MZ
  buf[60] = 64; // e_lfanew = 64
  buf[64] = 0x50; buf[65] = 0x45; buf[66] = 0x00; buf[67] = 0x00; // PE\0\0
  return buf;
})();

describe('lark-avatar media validation and resolution', () => {
  it('detects all 5 supported image formats by magic bytes', () => {
    expect(detectImageMagic(PNG_BYTES)).toMatchObject({ mimeType: 'image/png', extension: 'png' });
    expect(detectImageMagic(JPEG_BYTES)).toMatchObject({ mimeType: 'image/jpeg', extension: 'jpg' });
    expect(detectImageMagic(GIF89_BYTES)).toMatchObject({ mimeType: 'image/gif', extension: 'gif' });
    expect(detectImageMagic(WEBP_BYTES)).toMatchObject({ mimeType: 'image/webp', extension: 'webp' });
    expect(detectImageMagic(BMP_BYTES)).toMatchObject({ mimeType: 'image/bmp', extension: 'bmp' });
    expect(detectImageMagic(Buffer.from('<svg></svg>'))).toBeUndefined();
    expect(detectImageMagic(PDF_BYTES)).toBeUndefined();
  });

  it('distinguishes pre-existing image keys from local file paths', () => {
    expect(isLarkImageKey('img_v3_02abc12345_xyz')).toBe(true);
    expect(isLarkImageKey('img_v2_abcdef123456')).toBe(true);
    expect(isLarkImageKey('img_123456')).toBe(true);
    expect(isLarkImageKey('img_v3_02abc.png')).toBe(false);
    expect(isLarkImageKey('./img_v3_02abc123')).toBe(false);
    expect(isLarkImageKey('/tmp/img_v3_02abc123')).toBe(false);
  });

  it('resolves image keys, local images, base64 data URIs and remote HTTP(S) URLs', async () => {
    const dir = await makeTempDir();
    const localPng = join(dir, 'chart.png');
    await writeFile(localPng, PNG_BYTES);

    const keyResult = await resolveLarkAvatarImage('img_v3_02abcdef');
    expect(keyResult).toEqual({
      kind: 'image',
      mode: 'key',
      source: 'img_v3_02abcdef',
      imageKey: 'img_v3_02abcdef',
      fileName: 'img_v3_02abcdef'
    });

    const localResult = await resolveLarkAvatarImage('chart.png', { baseDir: dir });
    expect(localResult).toMatchObject({
      kind: 'image',
      mode: 'bytes',
      fileName: 'chart.png',
      mimeType: 'image/png',
      size: PNG_BYTES.byteLength
    });

    const dataUri = `data:image/jpeg;base64,${Buffer.from(JPEG_BYTES).toString('base64')}`;
    const dataResult = await resolveLarkAvatarImage(dataUri);
    expect(dataResult).toMatchObject({
      kind: 'image',
      mode: 'bytes',
      mimeType: 'image/jpeg',
      extension: 'jpg',
      size: JPEG_BYTES.byteLength
    });

    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(WEBP_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/webp', 'content-disposition': 'inline; filename="banner.webp"' }
      })
    );
    const urlResult = await resolveLarkAvatarImage('https://example.com/assets/123?token=1', { fetcher });
    expect(urlResult).toMatchObject({
      kind: 'image',
      mode: 'bytes',
      fileName: 'banner.webp',
      mimeType: 'image/webp',
      size: WEBP_BYTES.byteLength
    });
  });

  it('explicitly rejects unsupported image types, malformed data URIs, missing/dir/empty/unreadable paths and failed URLs', async () => {
    const dir = await makeTempDir();
    const svgPath = join(dir, 'vector.svg');
    const emptyPath = join(dir, 'empty.png');
    const spoofedPng = join(dir, 'fake.png');
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    await writeFile(emptyPath, new Uint8Array());
    await writeFile(spoofedPng, '<html>login required</html>');

    await expect(resolveLarkAvatarImage(svgPath)).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', statusCode: 400 });
    await expect(resolveLarkAvatarImage(spoofedPng)).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', statusCode: 400 });
    await expect(resolveLarkAvatarImage(emptyPath)).rejects.toMatchObject({ code: 'MEDIA_EMPTY', statusCode: 400 });
    await expect(resolveLarkAvatarImage(dir)).rejects.toMatchObject({ code: 'MEDIA_IS_DIRECTORY', statusCode: 400 });
    await expect(resolveLarkAvatarImage(join(dir, 'missing.png'))).rejects.toMatchObject({ code: 'MEDIA_NOT_FOUND', statusCode: 404 });

    if (process.getuid?.() !== 0) {
      const noReadPath = join(dir, 'secret.png');
      await writeFile(noReadPath, PNG_BYTES);
      await chmod(noReadPath, 0o000);
      try {
        await expect(resolveLarkAvatarImage(noReadPath)).rejects.toMatchObject({ code: 'MEDIA_UNREADABLE', statusCode: 403 });
      } finally {
        await chmod(noReadPath, 0o600);
      }
    }

    await expect(resolveLarkAvatarImage('data:image/png,not-base64')).rejects.toMatchObject({ code: 'MEDIA_INVALID_INPUT', statusCode: 400 });
    await expect(resolveLarkAvatarImage('data:image/png;base64,!!!invalid!!!')).rejects.toMatchObject({ code: 'MEDIA_INVALID_INPUT', statusCode: 400 });

    const htmlDataUri = `data:image/png;base64,${Buffer.from('<html>nope</html>').toString('base64')}`;
    await expect(resolveLarkAvatarImage(htmlDataUri)).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', statusCode: 400 });

    const fail404 = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('not found', { status: 404 }));
    await expect(resolveLarkAvatarImage('https://example.com/a.png', { fetcher: fail404 }))
      .rejects.toMatchObject({ code: 'MEDIA_DOWNLOAD_FAILED', statusCode: 502 });

    const emptyRemote = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(new Uint8Array(), { status: 200 }));
    await expect(resolveLarkAvatarImage('https://example.com/empty.png', { fetcher: emptyRemote }))
      .rejects.toMatchObject({ code: 'MEDIA_EMPTY', statusCode: 400 });

    const htmlRemote = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('<html>err</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    await expect(resolveLarkAvatarImage('https://example.com/chart.png', { fetcher: htmlRemote }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', statusCode: 400 });
  });

  it('enforces per-category size limits for local, data-uri and streamed remote responses', async () => {
    const dir = await makeTempDir();
    const bigPng = new Uint8Array(64);
    bigPng.set(PNG_BYTES);
    const bigPngPath = join(dir, 'big.png');
    await writeFile(bigPngPath, bigPng);

    await expect(resolveLarkAvatarImage(bigPngPath, { limits: { imageBytes: 32 } }))
      .rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE', statusCode: 413 });

    const bigAudio = new Uint8Array(64);
    bigAudio.set(MP3_BYTES);
    const bigAudioPath = join(dir, 'clip.mp3');
    await writeFile(bigAudioPath, bigAudio);
    await expect(resolveLarkAvatarFile(bigAudioPath, { limits: { audioBytes: 32, fileBytes: 128 } }))
      .rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE', statusCode: 413 });

    const contentLengthHeader = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(bigPng, { status: 200, headers: { 'content-length': '64' } })
    );
    await expect(resolveLarkAvatarImage('https://example.com/big.png', { fetcher: contentLengthHeader, limits: { imageBytes: 32 } }))
      .rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE', statusCode: 413 });

    const streamedBig = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(PNG_BYTES);
          controller.enqueue(new Uint8Array(32));
          controller.close();
        }
      }), { status: 200 })
    );
    await expect(resolveLarkAvatarImage('https://example.com/stream.png', { fetcher: streamedBig, limits: { imageBytes: 32 } }))
      .rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE', statusCode: 413 });
  });

  it('identifies common documents, archives, audio and video files while rejecting executables and spoofed/unknown types', async () => {
    expect(detectFileMagic(PDF_BYTES, 'pdf')).toMatchObject({ mimeType: 'application/pdf', category: 'document' });
    expect(detectFileMagic(ZIP_BYTES, 'docx')).toMatchObject({
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      category: 'document'
    });
    expect(detectFileMagic(ZIP_BYTES, 'zip')).toMatchObject({ mimeType: 'application/zip', category: 'archive' });
    expect(detectFileMagic(GZ_BYTES, 'gz')).toMatchObject({ mimeType: 'application/gzip', category: 'archive' });
    expect(detectFileMagic(WAV_BYTES, 'wav')).toMatchObject({ mimeType: 'audio/wav', category: 'audio' });
    expect(detectFileMagic(MP4_BYTES, 'mp4')).toMatchObject({ mimeType: 'video/mp4', category: 'video' });

    const dir = await makeTempDir();
    const pdfPath = join(dir, 'report.pdf');
    const jsonPath = join(dir, 'metrics.json');
    const zipPath = join(dir, 'logs.zip');
    const exePath = join(dir, 'installer.exe');
    const disguisedElfPath = join(dir, 'notes.txt');
    const disguisedPePath = join(dir, 'readme.md');
    const fakePdfPath = join(dir, 'broken.pdf');
    const unknownPath = join(dir, 'blob.weirdext');
    await writeFile(pdfPath, PDF_BYTES);
    await writeFile(jsonPath, '{"ok":true}\n');
    await writeFile(zipPath, ZIP_BYTES);
    await writeFile(exePath, PE_BYTES);
    await writeFile(disguisedElfPath, ELF_BYTES);
    await writeFile(disguisedPePath, PE_BYTES);
    await writeFile(fakePdfPath, '<html>not a pdf</html>');
    await writeFile(unknownPath, Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]));

    await expect(resolveLarkAvatarFile(pdfPath)).resolves.toMatchObject({
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      category: 'document'
    });
    await expect(resolveLarkAvatarFile(jsonPath)).resolves.toMatchObject({
      fileName: 'metrics.json',
      mimeType: 'application/json',
      category: 'document'
    });
    await expect(resolveLarkAvatarFile(zipPath)).resolves.toMatchObject({
      fileName: 'logs.zip',
      mimeType: 'application/zip',
      category: 'archive'
    });

    await expect(resolveLarkAvatarFile(exePath)).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', statusCode: 400 });
    await expect(resolveLarkAvatarFile(disguisedElfPath)).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', statusCode: 400 });
    await expect(resolveLarkAvatarFile(disguisedPePath)).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', statusCode: 400 });
    await expect(resolveLarkAvatarFile(fakePdfPath)).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', statusCode: 400 });
    await expect(resolveLarkAvatarFile(unknownPath)).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', statusCode: 400 });
  });

  it('extracts inline <img> and <image> tags while keeping plain text untouched', () => {
    expect(extractInlineImages('  plain text  ')).toEqual({ text: '  plain text  ', images: [] });
    expect(extractInlineImages('<img src="./a.png"/>')).toEqual({ text: '', images: ['./a.png'] });
    expect(extractInlineImages("周报 <img src='./a.png'/> 和 <image src=\"https://example.com/b.jpg\"></image> 完成")).toEqual({
      text: '周报 和 完成',
      images: ['./a.png', 'https://example.com/b.jpg']
    });
    expect(() => extractInlineImages('看图 <img alt="missing"/>')).toThrow(LarkAvatarMediaError);
  });
});
