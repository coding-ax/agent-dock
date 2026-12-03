import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Kitten } from './Kitten';
import { BUILTIN_COMPANION_PET, petFrame } from './companion-pet';
import type { AssistantCompanionPet } from '../api';

const pet: AssistantCompanionPet = {
  id: 'pixel-coder',
  name: 'Pixel Coder',
  source: 'custom',
  spriteUrl: '/api/assistant/companion/pets/pixel-coder/spritesheet?v=1',
  columns: 8,
  rows: 9,
  frameCounts: [6, 8, 8, 4, 5, 8, 6, 6, 6]
};

describe('Codex Pet rendering', () => {
  it('maps moods to the measured atlas rows and uses reported frame counts', () => {
    expect(petFrame(pet, 'idle')).toEqual({ row: 0, frames: 6 });
    expect(petFrame(pet, 'busy')).toEqual({ row: 7, frames: 6 });
    expect(petFrame(pet, 'reviewing')).toEqual({ row: 8, frames: 6 });
    expect(petFrame(pet, 'alert')).toEqual({ row: 6, frames: 6 });
    expect(petFrame(pet, 'error')).toEqual({ row: 5, frames: 8 });
    expect(petFrame(pet, 'happy')).toEqual({ row: 3, frames: 4 });
    expect(petFrame(pet, 'celebrating')).toEqual({ row: 4, frames: 5 });
  });

  it('clamps bad frame counts to the 8 columns in the atlas', () => {
    const counts = Array.from({ length: 9 }, () => 0);
    counts[7] = 99;
    expect(petFrame({ ...pet, frameCounts: counts }, 'idle')).toEqual({ row: 0, frames: 6 });
    expect(petFrame({ ...pet, frameCounts: counts }, 'busy')).toEqual({ row: 7, frames: 8 });
  });

  it('renders the custom sprite with row/frame CSS variables; built-in stays unchanged', () => {
    const custom = renderToStaticMarkup(createElement(Kitten, { pet, mood: 'busy', size: 40, interactive: false }));
    expect(custom).toContain('data-pet-id="pixel-coder"');
    expect(custom).toContain('ui-cat-pet-frames-6');
    expect(custom).toContain('--pet-row:7');
    expect(custom).toContain('spritesheet?v=1');

    const builtin = renderToStaticMarkup(createElement(Kitten, { pet: BUILTIN_COMPANION_PET, mood: 'idle', size: 40, interactive: false }));
    expect(builtin).toContain('data-pet-id="builtin"');
    expect(builtin).not.toContain('ui-cat-pet-sprite');
  });
});
