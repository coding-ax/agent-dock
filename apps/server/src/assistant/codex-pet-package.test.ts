import { describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { parseCodexPetPackage, CodexPetPackageError, readImageInfo } from './codex-pet-package.js';

const png = (width: number, height: number) => {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  buffer[24] = 8;
  buffer[25] = 6;
  return buffer;
};

const webp = (width: number, height: number) => {
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 1);
  const chunk = Buffer.alloc(8);
  chunk.write('VP8L', 0, 'ascii');
  chunk.writeUInt32LE(payload.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunk, payload, Buffer.alloc(1)]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
};

/** 最小 ZIP 写入器：deflate + 中央目录，CRC 留 0（解析器不依赖 CRC）。 */
function makeZip(entries: Record<string, Buffer | string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(Buffer.concat([local, nameBuffer, compressed]));

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuffer]));
    offset += locals[locals.length - 1]!.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const validation = (counts = [6, 8, 8, 4, 5, 8, 6, 6, 6]) => JSON.stringify({
  ok: true, width: 1536, height: 1872, columns: 8, rows: 9, cellWidth: 192, cellHeight: 208, errors: [],
  cells: counts.flatMap((used, row) => Array.from({ length: 8 }, (_, column) => ({ row, column, used: column < used, nontransparentPixels: column < used ? 1000 : 0 })))
});

const packageEntries = (patch: Record<string, Buffer | string> = {}) => ({
  'sample/pet.json': JSON.stringify({ id: 'pixel-coder', displayName: 'Pixel Coder', description: 'sample', spritesheetPath: 'spritesheet.png' }),
  'sample/spritesheet.png': png(1536, 1872),
  'sample/preview.png': png(1024, 1024),
  'sample/validation.json': validation(),
  ...patch
});

describe('Codex Pets ZIP package', () => {
  it('parses a real-world package shape with one nested folder', () => {
    const pet = parseCodexPetPackage(makeZip(packageEntries()));
    expect(pet).toMatchObject({
      id: 'pixel-coder',
      name: 'Pixel Coder',
      description: 'sample',
      columns: 8,
      rows: 9,
      cellWidth: 192,
      cellHeight: 208,
      frameCounts: [6, 8, 8, 4, 5, 8, 6, 6, 6]
    });
    expect(pet.preview?.length).toBe(33);
    expect(pet.spritesheet.length).toBe(33);
    expect(pet.warnings).toEqual([]);
  });

  it('accepts a flat root and falls back to the default frame counts without validation.json', () => {
    const entries = packageEntries();
    delete (entries as Record<string, Buffer | string>)['sample/validation.json'];
    const flat = Object.fromEntries(Object.entries(entries).map(([name, value]) => [name.replace('sample/', ''), value]));
    const pet = parseCodexPetPackage(makeZip(flat));
    expect(pet.frameCounts).toEqual([6, 8, 8, 4, 5, 8, 6, 6, 6]);
    expect(pet.warnings.join(' ')).toContain('validation.json');
  });

  it('accepts a WebP spritesheet (some codexpets.net packages ship .webp)', () => {
    const pet = parseCodexPetPackage(makeZip(packageEntries({
      'sample/pet.json': JSON.stringify({ id: 'dimo', displayName: 'Dimo', spritesheetPath: 'spritesheet.webp' }),
      'sample/spritesheet.webp': webp(1536, 1872)
    })));
    expect(pet).toMatchObject({ id: 'dimo', spritesheetFormat: 'webp', cellWidth: 192, cellHeight: 208 });
    expect(readImageInfo(pet.spritesheet)).toMatchObject({ format: 'webp', mime: 'image/webp', width: 1536, height: 1872 });
  });

  it('accepts a large RGBA PNG spritesheet', () => {
    const entries = packageEntries({ 'sample/spritesheet.png': png(3840, 4320) });
    delete (entries as Record<string, Buffer | string>)['sample/validation.json'];
    const pet = parseCodexPetPackage(makeZip(entries));
    expect(pet).toMatchObject({ spritesheetFormat: 'png', cellWidth: 480, cellHeight: 480 });
  });

  it('reports oversize images as a size limit, not a format error', () => {
    expect(() => parseCodexPetPackage(makeZip(packageEntries({
      'sample/spritesheet.png': png(8193, 1872)
    })))).toThrow(/尺寸超限/);
  });

  it('rejects non-image spritesheets with a format-specific message', () => {
    expect(() => parseCodexPetPackage(makeZip(packageEntries({
      'sample/spritesheet.png': Buffer.from('definitely not an image')
    })))).toThrow(/PNG 或 WebP/);
  });

  it('rejects truncated PNG spritesheets', () => {
    expect(() => parseCodexPetPackage(makeZip(packageEntries({
      'sample/spritesheet.png': png(1536, 1872).subarray(0, 20)
    })))).toThrow(/PNG 图片数据不完整/);
  });

  it('rejects a package without pet.json', () => {
    const entries = packageEntries();
    delete (entries as Record<string, Buffer | string>)['sample/pet.json'];
    expect(() => parseCodexPetPackage(makeZip(entries))).toThrow(/pet\.json/);
  });

  it('rejects a spritesheet that is not an 8x9 atlas', () => {
    expect(() => parseCodexPetPackage(makeZip(packageEntries({ 'sample/spritesheet.png': png(1024, 1024) })))).toThrow(/8×9/);
  });

  it('rejects a mismatched validation.json', () => {
    const mismatch = JSON.parse(validation()) as Record<string, unknown>;
    mismatch.cellWidth = 128;
    expect(() => parseCodexPetPackage(makeZip(packageEntries({ 'sample/validation.json': JSON.stringify(mismatch) })))).toThrow(/cellWidth/);
  });

  it('rejects path traversal entries', () => {
    expect(() => parseCodexPetPackage(makeZip(packageEntries({ '../evil.png': png(10, 10) })))).toThrow(CodexPetPackageError);
  });
});
