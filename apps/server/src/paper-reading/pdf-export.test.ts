import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, degrees } from 'pdf-lib';
import { displayRectToPdfBox, exportAnnotatedPdf } from './pdf-export.js';
import type { PaperAnnotation } from './types.js';

describe('displayRectToPdfBox', () => {
  it('maps top-left normalized rects for 0° pages (PDF origin bottom-left)', () => {
    const mapped = displayRectToPdfBox({ x: 0.1, y: 0.2, w: 0.5, h: 0.03 }, 612, 792, 0, 0, 0)!;
    expect(mapped.minX).toBeCloseTo(61.2, 5);
    expect(mapped.maxX).toBeCloseTo(367.2, 5);
    // y=0.2 from top → PDF y from bottom = 0.8 * 792
    expect(mapped.maxY).toBeCloseTo(0.8 * 792, 5);
    expect(mapped.minY).toBeCloseTo((1 - 0.23) * 792, 5);
  });

  it('keeps 90° highlight corners inside the unrotated page box', () => {
    const mapped = displayRectToPdfBox({ x: 0.1, y: 0.2, w: 0.4, h: 0.05 }, 612, 792, 0, 0, 90)!;
    expect(mapped.minX).toBeGreaterThanOrEqual(0);
    expect(mapped.minY).toBeGreaterThanOrEqual(0);
    expect(mapped.maxX).toBeLessThanOrEqual(612);
    expect(mapped.maxY).toBeLessThanOrEqual(792);
    // 90°: display x → PDF y, display y → PDF x
    expect(mapped.minX).toBeCloseTo(0.2 * 612, 5);
    expect(mapped.maxX).toBeCloseTo(0.25 * 612, 5);
  });
});

describe('exportAnnotatedPdf rotation', () => {
  it('writes QuadPoints that respect page /Rotate 90', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.setRotation(degrees(90));
    const bytes = await doc.save();

    const ann: PaperAnnotation = {
      id: 'ann_rot90',
      kind: 'highlight',
      color: 'yellow',
      page: 1,
      quote: 'rotated',
      comment: '',
      tags: [],
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.04 }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    };

    const out = await exportAnnotatedPdf(bytes, [ann]);
    const reloaded = await PDFDocument.load(out);
    const annots = reloaded.getPages()[0]!.node.lookup(PDFName.of('Annots'), PDFArray);
    expect(annots.size()).toBe(1);
    const a0 = reloaded.context.lookup(annots.get(0), PDFDict);
    const quads = a0.lookup(PDFName.of('QuadPoints'), PDFArray);
    expect(quads.size()).toBe(8);
    const expected = displayRectToPdfBox(ann.rects[0]!, 612, 792, 0, 0, 90)!;
    // First QuadPoints pair is TL in display→pdf mapping
    expect(Number(quads.get(0))).toBeCloseTo(expected.quads[0]!, 1);
    expect(Number(quads.get(1))).toBeCloseTo(expected.quads[1]!, 1);
  });
});
