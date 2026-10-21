import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AutoDeleteOrchestrator } from '../src/modules/scheduler/auto-delete.orchestrator.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

describe('AutoDeleteOrchestrator', () => {
  let orchestrator: AutoDeleteOrchestrator;
  let prismaMock: any;

  beforeEach(() => {
    prismaMock = {
      detectedEvent: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };
    orchestrator = new AutoDeleteOrchestrator(prismaMock as PrismaService);
  });

  it('deletes only events past their retention window', async () => {
    const before = Date.now();
    await orchestrator.sweepExpiredEvents();

    const call = prismaMock.detectedEvent.deleteMany.mock.calls[0][0];
    expect(call.where.autoDeleteAt.lte.getTime()).toBeGreaterThanOrEqual(before);
    expect(call.where.autoDeleteAt.lte.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('sweeps on boot, since a server down at 02:00 UTC misses the cron entirely', async () => {
    prismaMock.detectedEvent.deleteMany.mockResolvedValue({ count: 3 });

    await orchestrator.onApplicationBootstrap();

    expect(prismaMock.detectedEvent.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('never blocks startup when the sweep fails', async () => {
    prismaMock.detectedEvent.deleteMany.mockRejectedValue(
      new Error('database unreachable'),
    );

    await expect(orchestrator.onApplicationBootstrap()).resolves.toBeUndefined();
  });
});
