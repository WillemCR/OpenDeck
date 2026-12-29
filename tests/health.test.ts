import { afterEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers/harness.ts';

let h: Harness;
afterEach(() => h?.cleanup());

describe('HealthMonitor', () => {
  it('restarts computers that should be running and tells the owner', async () => {
    h = harness();
    const { store, monitor, computer } = h.platform;
    const agent = store.updateAgent(store.createAgent({ name: 'Watcher' }).id, { desired: 'running' });
    expect((await computer.status(agent)).container).toBe('missing');
    await monitor.tick();
    expect((await computer.status(agent)).container).toBe('running');
    expect(store.notifications()[0]).toMatchObject({ level: 'warning', agentId: agent.id });
  });

  it('leaves stopped agents alone', async () => {
    h = harness();
    const { store, monitor, computer } = h.platform;
    const agent = store.createAgent({ name: 'Sleeper' });
    await monitor.tick();
    expect((await computer.status(agent)).container).toBe('missing');
    expect(store.notifications()).toHaveLength(0);
  });
});
