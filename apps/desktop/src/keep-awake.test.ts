import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const desktopKeepAwake = requireCjs('./keep-awake.cjs') as {
  createDesktopKeepAwakeController(options: {
    powerSaveBlocker?: {
      start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
      stop(id: number): void;
      isStarted(id: number): boolean;
    };
    platform?: NodeJS.Platform;
    log?: (line: string) => void;
  }): {
    supported: boolean;
    status(): {
      supported: boolean;
      enabled: boolean;
      keepDisplayActive: boolean;
      mode: string | null;
      platform: string;
      backend: string;
      capabilities: { preventSleep: boolean; keepDisplay: boolean };
    };
    apply(input: { enabled?: boolean; keepDisplay?: boolean }): ReturnType<ReturnType<typeof desktopKeepAwake.createDesktopKeepAwakeController>['status']>;
    release(): ReturnType<ReturnType<typeof desktopKeepAwake.createDesktopKeepAwakeController>['status']>;
  };
  createDesktopKeepAwakeBridge(options: {
    powerSaveBlocker?: {
      start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
      stop(id: number): void;
      isStarted(id: number): boolean;
    };
    platform?: NodeJS.Platform;
    log?: (line: string) => void;
    token?: string;
  }): Promise<{
    supported: boolean;
    url?: string;
    token?: string;
    connectionInfo(): { url: string; token: string } | null;
    status(): { enabled: boolean; keepDisplayActive: boolean; mode: string | null };
    release(): unknown;
    close(): Promise<void>;
  }>;
};

function createFakePowerSaveBlocker() {
  let nextId = 1;
  const active = new Map<number, 'prevent-app-suspension' | 'prevent-display-sleep'>();
  const events: string[] = [];
  return {
    active,
    events,
    blocker: {
      start: vi.fn((type: 'prevent-app-suspension' | 'prevent-display-sleep') => {
        const id = nextId++;
        active.set(id, type);
        events.push(`start:${type}:${id}`);
        return id;
      }),
      stop: vi.fn((id: number) => {
        events.push(`stop:${id}`);
        active.delete(id);
      }),
      isStarted: vi.fn((id: number) => active.has(id))
    }
  };
}

describe('desktop keep-awake bridge (Electron powerSaveBlocker)', () => {
  it('acquires new blocker before releasing previous blocker when switching sleep/display modes', () => {
    const fake = createFakePowerSaveBlocker();
    const controller = desktopKeepAwake.createDesktopKeepAwakeController({
      powerSaveBlocker: fake.blocker,
      platform: 'win32'
    });

    expect(controller.status()).toMatchObject({
      supported: true,
      enabled: false,
      keepDisplayActive: false,
      mode: null,
      platform: 'win32',
      backend: 'electron-power-save-blocker',
      capabilities: { preventSleep: true, keepDisplay: true }
    });

    const sleepOn = controller.apply({ enabled: true, keepDisplay: false });
    expect(sleepOn).toMatchObject({ enabled: true, keepDisplayActive: false, mode: 'prevent-app-suspension' });

    // Switching to keepDisplay=true must start prevent-display-sleep BEFORE stopping old prevent-app-suspension.
    const displayOn = controller.apply({ enabled: true, keepDisplay: true });
    expect(displayOn).toMatchObject({ enabled: true, keepDisplayActive: true, mode: 'prevent-display-sleep' });
    expect(fake.events).toEqual([
      'start:prevent-app-suspension:1',
      'start:prevent-display-sleep:2',
      'stop:1'
    ]);
    expect(fake.active.size).toBe(1);

    // Repeating same mode is a no-op.
    controller.apply({ enabled: true, keepDisplay: true });
    expect(fake.blocker.start).toHaveBeenCalledTimes(2);

    const released = controller.release();
    expect(released).toMatchObject({ enabled: false, keepDisplayActive: false, mode: null });
    expect(fake.active.size).toBe(0);
  });

  it('serves authenticated loopback HTTP endpoints and releases blocker on close', async () => {
    const fake = createFakePowerSaveBlocker();
    const bridge = await desktopKeepAwake.createDesktopKeepAwakeBridge({
      powerSaveBlocker: fake.blocker,
      platform: 'linux',
      token: 'desktop-test-token'
    });
    try {
      const info = bridge.connectionInfo();
      expect(info).toBeTruthy();
      expect(info!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      // Missing or wrong token is rejected with 401.
      const unauth = await fetch(`${info!.url}/status`);
      expect(unauth.status).toBe(401);
      const wrongAuth = await fetch(`${info!.url}/apply`, {
        method: 'POST',
        headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, keepDisplay: false })
      });
      expect(wrongAuth.status).toBe(401);

      // Valid token applies sleep & display prevention cleanly.
      const applyRes = await fetch(`${info!.url}/apply`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, keepDisplay: true })
      });
      expect(applyRes.status).toBe(200);
      expect(await applyRes.json()).toMatchObject({
        supported: true,
        enabled: true,
        keepDisplayActive: true,
        mode: 'prevent-display-sleep'
      });
      expect(fake.active.size).toBe(1);

      const badBody = await fetch(`${info!.url}/apply`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: 'yes' })
      });
      expect(badBody.status).toBe(400);

      const releaseRes = await fetch(`${info!.url}/release`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info!.token}` }
      });
      expect(releaseRes.status).toBe(200);
      expect(fake.active.size).toBe(0);

      // Re-acquire and verify bridge.close() releases automatically.
      await fetch(`${info!.url}/apply`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, keepDisplay: false })
      });
      expect(fake.active.size).toBe(1);
    } finally {
      await bridge.close();
    }
    expect(fake.active.size).toBe(0);
    expect(bridge.connectionInfo()).toBeNull();
  });
});
