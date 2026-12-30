import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  archiveObservedLarkSticker,
  deleteCachedStickerImageKey,
  detectStickerImageMagic,
  getCachedStickerImageKey,
  readObservedLarkStickers,
  readValidatedLocalStickerBytes,
  resolveStickerDirectory,
  resolveStickerFromLibrary,
  saveCachedStickerImageKey,
  scanLocalStickerDirectory,
  searchLarkStickers
} from './sticker-library.js';

const tempDirs: string[] = [];
const reposList: Array<ReturnType<typeof createRepositories>> = [];

const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentdock-stickers-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const repo of reposList.splice(0)) repo.close();
});

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const GIF_BYTES = Uint8Array.from(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary'));
const WEBP_BYTES = Uint8Array.from(Buffer.from('RIFF\x12\x00\x00\x00WEBPVP8 \x06\x00\x00\x00', 'binary'));

describe('sticker-library', () => {
  it('validates image magic bytes strictly for GIF, PNG, and WebP', () => {
    expect(detectStickerImageMagic(PNG_BYTES)).toEqual({ format: 'png', mimeType: 'image/png' });
    expect(detectStickerImageMagic(GIF_BYTES)).toEqual({ format: 'gif', mimeType: 'image/gif' });
    expect(detectStickerImageMagic(WEBP_BYTES)).toEqual({ format: 'webp', mimeType: 'image/webp' });
    expect(detectStickerImageMagic(Buffer.from('<html>not an image</html>'))).toBeUndefined();
  });

  it('enforces workspace containment for relative sticker directories', async () => {
    const root = makeTempDir();
    const workspace = join(root, 'workspace');
    const stickers = join(workspace, '.agentdock', 'stickers');
    const outside = join(root, 'outside');
    mkdirSync(stickers, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const resolved = await resolveStickerDirectory('.agentdock/stickers', workspace);
    expect(resolved).toBeTruthy();

    await expect(resolveStickerDirectory('../outside', workspace)).rejects.toMatchObject({
      code: 'STICKER_DIR_OUT_OF_WORKSPACE'
    });
    await expect(resolveStickerDirectory('.agentdock/stickers', undefined)).rejects.toMatchObject({
      code: 'STICKER_DIR_WORKSPACE_REQUIRED'
    });
    await expect(resolveStickerDirectory(join(root, 'missing'))).rejects.toMatchObject({
      code: 'STICKER_DIR_NOT_FOUND'
    });
  });

  it('scans local directory with manifest metadata, SHA-256 hash dedupe, size & magic validation, and symlink escape guard', async () => {
    const root = makeTempDir();
    const stickerDir = join(root, 'stickers');
    const outsideDir = join(root, 'outside');
    mkdirSync(join(stickerDir, 'cats'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(join(stickerDir, 'celebrate.gif'), GIF_BYTES);
    writeFileSync(join(stickerDir, 'celebrate-copy.gif'), GIF_BYTES); // identical content -> hash dedupe
    writeFileSync(join(stickerDir, 'cats', 'ok_thumbsup.png'), PNG_BYTES);
    writeFileSync(join(stickerDir, 'facepalm.webp'), WEBP_BYTES);
    writeFileSync(join(stickerDir, 'fake.gif'), Buffer.from('<html>not gif</html>'));
    writeFileSync(join(stickerDir, 'empty.png'), Buffer.alloc(0));
    writeFileSync(join(stickerDir, 'oversized.png'), Buffer.concat([Buffer.from(PNG_BYTES), Buffer.alloc(2048)]));
    writeFileSync(join(outsideDir, 'secret.png'), PNG_BYTES);
    symlinkSync(join(outsideDir, 'secret.png'), join(stickerDir, 'escape.png'));

    writeFileSync(join(stickerDir, 'stickers.json'), JSON.stringify({
      stickers: [
        { file: 'celebrate.gif', id: 'stk-party', label: '撒花庆祝', tags: ['party', '上线'], mood: 'positive', intent: 'celebrate' }
      ]
    }));

    const realDir = (await resolveStickerDirectory(stickerDir))!;
    const scanned = await scanLocalStickerDirectory(realDir, { maxBytes: 1024 });

    expect(scanned.dedupedCount).toBe(1);
    expect(scanned.items.map(item => item.fileName)).toEqual(['cats/ok_thumbsup.png'.split('/').pop(), 'celebrate.gif', 'facepalm.webp']);
    const party = scanned.items.find(item => item.id === 'stk-party')!;
    expect(party.label).toBe('撒花庆祝');
    expect(party.duplicatePaths).toEqual(['celebrate-copy.gif']);
    expect(party.tags).toEqual(expect.arrayContaining(['party', '上线', 'celebrate', 'positive', 'copy']));

    const warningCodes = scanned.warnings.map(w => w.code);
    expect(warningCodes).toContain('UNSUPPORTED_FORMAT');
    expect(warningCodes).toContain('EMPTY_FILE');
    expect(warningCodes).toContain('TOO_LARGE');
    expect(warningCodes).toContain('SYMLINK_OUTSIDE_ROOT');

    // Re-validation before send succeeds for clean asset
    const validated = await readValidatedLocalStickerBytes(party, realDir, 1024);
    expect(validated.format).toBe('gif');
    expect(validated.sha256).toBe(party.sha256);

    // Search supports Chinese & English intent synonyms
    const bySynonym = searchLarkStickers({ local: scanned.items, native: [], query: '恭喜' });
    expect(bySynonym[0]?.asset.id).toBe('stk-party');

    const byCat = searchLarkStickers({ local: scanned.items, native: [], query: '猫咪' });
    expect(byCat[0]?.asset.relativePath).toBe('cats/ok_thumbsup.png');

    const resolved = resolveStickerFromLibrary({ local: scanned.items, native: [], ref: 'stk-party' });
    expect(resolved?.id).toBe('stk-party');
  });

  it('archives observed native sticker file_keys and caches upload image_keys by SHA-256', async () => {
    const repos = createRepositories(':memory:');
    reposList.push(repos);

    const first = await archiveObservedLarkSticker(repos.config, 'cli_bot', {
      fileKey: 'file_v3_sticker_001',
      chatId: 'oc_group',
      messageId: 'om_1',
      stickerId: 'stk_a',
      nowIso: '2026-12-30T10:00:00.000Z'
    });
    expect(first?.seenCount).toBe(1);

    const second = await archiveObservedLarkSticker(repos.config, 'cli_bot', {
      fileKey: 'file_v3_sticker_001',
      chatId: 'oc_group',
      messageId: 'om_2',
      tags: ['funny'],
      nowIso: '2026-12-30T10:05:00.000Z'
    });
    expect(second?.seenCount).toBe(2);
    expect(second?.tags).toContain('funny');

    const listed = await readObservedLarkStickers(repos.config, 'cli_bot');
    expect(listed).toHaveLength(1);
    expect(listed[0]?.fileKey).toBe('file_v3_sticker_001');

    // Upload image_key hash cache
    await saveCachedStickerImageKey(repos.config, 'cli_bot', 'abc123', {
      imageKey: 'img_v3_cached',
      uploadedAt: '2026-12-30T10:00:00.000Z',
      bytes: 128,
      format: 'gif'
    });
    expect(await getCachedStickerImageKey(repos.config, 'cli_bot', 'abc123')).toMatchObject({ imageKey: 'img_v3_cached' });
    await deleteCachedStickerImageKey(repos.config, 'cli_bot', 'abc123');
    expect(await getCachedStickerImageKey(repos.config, 'cli_bot', 'abc123')).toBeUndefined();
  });
});
