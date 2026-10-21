import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ScannerService } from '../src/modules/scanner/scanner.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { GmailService } from '../src/modules/gmail/gmail.service.js';
import { AiService } from '../src/modules/ai/ai.service.js';
import { EventsService } from '../src/modules/events/events.service.js';
import { ScanStatus } from '@prisma/client';

describe('ScannerService', () => {
  let service: ScannerService;
  let prismaMock: any;
  let gmailMock: any;
  let aiMock: any;
  let eventsMock: any;

  const userId = 'user-a-uuid';

  const candidateEmail = {
    id: 'msg-1',
    threadId: 'thread-1',
    subject: 'Technical assessment due Friday',
    from: 'recruiter@acme.com',
    date: new Date(),
    snippet: 'Please complete the assessment before',
    gmailUrl: 'https://mail.google.com/mail/u/0/#inbox/msg-1',
  };

  const batchResult = (id: string, event: any = null) =>
    new Map([[id, event]]);

  beforeEach(() => {
    prismaMock = {
      user: {
        findUnique: vi.fn().mockResolvedValue({ notificationTime: '07:00' }),
        findMany: vi.fn(),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      scanLog: {
        create: vi.fn().mockResolvedValue({ id: 'scan-1' }),
        update: vi.fn().mockResolvedValue({}),
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
    };
    gmailMock = {
      fetchEmails: vi.fn(),
      fetchEmailContent: vi.fn().mockResolvedValue('body excerpt for classification'),
    };
    // batchSize 1 keeps per-email semantics for these specs; batching
    // itself is covered by ai.service.spec and the batch specs below.
    aiMock = {
      classifyEmailBatch: vi.fn(),
      batchSize: 1,
    };
    eventsMock = { createDetectedEvent: vi.fn().mockResolvedValue({}) };

    service = new ScannerService(
      prismaMock as PrismaService,
      gmailMock as unknown as GmailService,
      aiMock as unknown as AiService,
      eventsMock as unknown as EventsService,
    );
  });

  it('arms the nightly scan (nextScanAt) and advances the cursor when the pipeline completes', async () => {
    gmailMock.fetchEmails.mockResolvedValue([candidateEmail]);
    aiMock.classifyEmailBatch.mockResolvedValue(
      batchResult('msg-1', { title: 'Technical assessment' }),
    );
    prismaMock.user.findUnique.mockResolvedValue({ notificationTime: '08:00' });

    const windowEnd = new Date();
    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 7 * 24 * 3600 * 1000),
      windowEnd,
      'UTC',
    );

    const userUpdate = prismaMock.user.update.mock.calls.find(
      ([args]: any[]) => args.where.id === userId,
    )?.[0];

    expect(userUpdate.data.gmailConnected).toBe(true);
    expect(userUpdate.data.nextScanAt).toBeInstanceOf(Date);
    expect(userUpdate.data.nextScanAt.getTime()).toBeGreaterThan(Date.now());
    expect(userUpdate.data.nextNotifyAt).toBeInstanceOf(Date);
    expect(userUpdate.data.nextNotifyAt.getTime()).toBeGreaterThan(Date.now());
    expect(userUpdate.data.lastScannedAt).toEqual(windowEnd);
  });

  it('skips a poison email instead of failing the whole scan', async () => {
    const poison = { ...candidateEmail, id: 'msg-poison' };
    gmailMock.fetchEmails.mockResolvedValue([poison, candidateEmail]);
    aiMock.classifyEmailBatch
      .mockRejectedValueOnce(new Error('Gemini 429 rate limited'))
      .mockResolvedValueOnce(batchResult('msg-1', { title: 'Technical assessment' }));

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    expect(aiMock.classifyEmailBatch).toHaveBeenCalledTimes(2);
    expect(eventsMock.createDetectedEvent).toHaveBeenCalledTimes(1);
    const finalUpdate = prismaMock.scanLog.update.mock.calls.at(-1)?.[0];
    expect(finalUpdate.data.status).toBe(ScanStatus.DONE);
    // cursor must still advance: the failing email is skipped, not fatal
    expect(prismaMock.user.update).toHaveBeenCalled();
  });

  it('does not send heuristic-blocked emails to the AI', async () => {
    gmailMock.fetchEmails.mockResolvedValue([
      { ...candidateEmail, from: 'promo@mailchimp.com', subject: '50% off sale' },
    ]);

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    expect(aiMock.classifyEmailBatch).not.toHaveBeenCalled();
    const finalUpdate = prismaMock.scanLog.update.mock.calls.at(-1)?.[0];
    expect(finalUpdate.data.status).toBe(ScanStatus.DONE);
    expect(finalUpdate.data.eventsDetected).toBe(0);
  });

  it('does not advance the cursor when the scan fails, so the next run re-covers the gap', async () => {
    gmailMock.fetchEmails.mockRejectedValue(new Error('Gmail API unreachable'));

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    expect(prismaMock.user.update).not.toHaveBeenCalled();
    const finalUpdate = prismaMock.scanLog.update.mock.calls.at(-1)?.[0];
    expect(finalUpdate.data.status).toBe(ScanStatus.FAILED);
    // A failed first scan must still arm the nightly sweeper, or the user is
    // silently never retried (nextScanAt is otherwise set only on success).
    const armed = prismaMock.user.updateMany.mock.calls.find(
      ([args]: any[]) => args.where.id === userId,
    )?.[0];
    expect(armed.data.nextScanAt).toBeInstanceOf(Date);
    expect(armed.data.nextScanAt.getTime()).toBeGreaterThan(Date.now());
    // ...but arming the schedule is not advancing the cursor
    expect(armed.data.lastScannedAt).toBeUndefined();
  });

  it('retries a failed catch-up chunk in minutes instead of losing a whole day', async () => {
    // Regression: a multi-day downtime catch-up died on chunk 2, and the
    // failure path armed the NEXT midnight — so a flaky network meant one
    // 3-day chunk of progress per successful day at best.
    const staleWindowEnd = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2h behind
    gmailMock.fetchEmails.mockRejectedValue(new Error('Gmail API unreachable'));

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(staleWindowEnd.getTime() - 3 * 24 * 3600 * 1000),
      staleWindowEnd,
      'UTC',
    );

    const armed = prismaMock.user.updateMany.mock.calls.find(
      ([args]: any[]) => args.where.id === userId,
    )?.[0];
    const delay = armed.data.nextScanAt.getTime() - Date.now();
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThan(10 * 60 * 1000);
  });

  it('falls back to the midnight rhythm once failures repeat within the hour', async () => {
    // Each doomed attempt burns free-tier calls (20/day), so quick retries are
    // bounded rather than endless.
    const staleWindowEnd = new Date(Date.now() - 2 * 60 * 60 * 1000);
    gmailMock.fetchEmails.mockRejectedValue(new Error('Gmail API unreachable'));
    prismaMock.scanLog.findMany.mockResolvedValue([
      { id: 'f1' },
      { id: 'f2' },
      { id: 'f3' },
    ]);

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(staleWindowEnd.getTime() - 3 * 24 * 3600 * 1000),
      staleWindowEnd,
      'UTC',
    );

    const armed = prismaMock.user.updateMany.mock.calls.find(
      ([args]: any[]) => args.where.id === userId,
    )?.[0];
    expect(armed.data.nextScanAt.getTime() - Date.now()).toBeGreaterThan(
      60 * 60 * 1000,
    );
  });

  it('leaves a held digest slot alone when the scan completes', async () => {
    // The notify orchestrator defers a digest while a scan runs, leaving
    // nextNotifyAt in the past. Recomputing it on completion pushed that
    // overdue digest to tomorrow — cancelling the push about the very events
    // the scan just found.
    prismaMock.user.findUnique.mockResolvedValue({
      notificationTime: '07:00',
      nextNotifyAt: new Date(Date.now() - 60 * 1000),
    });
    gmailMock.fetchEmails.mockResolvedValue([candidateEmail]);
    aiMock.classifyEmailBatch.mockResolvedValue(
      batchResult('msg-1', { title: 'Technical assessment' }),
    );

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    const userUpdate = prismaMock.user.update.mock.calls.find(
      ([args]: any[]) => args.where.id === userId,
    )?.[0];
    expect(userUpdate.data.nextNotifyAt).toBeUndefined();
    expect(userUpdate.data.lastScannedAt).toBeInstanceOf(Date);
  });

  it('fails the scan and holds the cursor when classification errors on every candidate', async () => {
    // A retired model / dead API key is a systematic outage, not poison emails:
    // "0 events" must not be recorded as a success over an unprocessed window.
    gmailMock.fetchEmails.mockResolvedValue([
      candidateEmail,
      { ...candidateEmail, id: 'msg-2' },
    ]);
    aiMock.classifyEmailBatch.mockRejectedValue(
      new Error('model gemini-2.0-flash is no longer available'),
    );

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    expect(prismaMock.user.update).not.toHaveBeenCalled();
    const finalUpdate = prismaMock.scanLog.update.mock.calls.at(-1)?.[0];
    expect(finalUpdate.data.status).toBe(ScanStatus.FAILED);
    expect(finalUpdate.data.errorMessage).toMatch(/all 2 candidates/i);
  });

  it('aborts the scan on the first quota exhaustion instead of hammering the rest', async () => {
    gmailMock.fetchEmails.mockResolvedValue([
      candidateEmail,
      { ...candidateEmail, id: 'msg-2' },
      { ...candidateEmail, id: 'msg-3' },
    ]);
    aiMock.classifyEmailBatch.mockRejectedValue(
      new Error('429 RESOURCE_EXHAUSTED: exceeded your current quota'),
    );

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    // one attempt, then straight out — not one per candidate
    expect(aiMock.classifyEmailBatch).toHaveBeenCalledTimes(1);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    const finalUpdate = prismaMock.scanLog.update.mock.calls.at(-1)?.[0];
    expect(finalUpdate.data.status).toBe(ScanStatus.FAILED);
    expect(finalUpdate.data.errorMessage).toMatch(/RESOURCE_EXHAUSTED/);
  });

  it('advances the cursor to the last classified email when quota aborts mid-scan', async () => {
    const older = { ...candidateEmail, id: 'msg-old', date: new Date(Date.now() - 12 * 3600 * 1000) };
    const newer = { ...candidateEmail, id: 'msg-new', date: new Date(Date.now() - 6 * 3600 * 1000) };
    gmailMock.fetchEmails.mockResolvedValue([newer, older]); // newest-first, as Gmail lists them
    aiMock.classifyEmailBatch
      .mockResolvedValueOnce(batchResult('msg-old', null)) // older email classifies fine
      .mockRejectedValueOnce(new Error('RESOURCE_EXHAUSTED')); // newer one hits the wall

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    // oldest processed first; cursor advances exactly to it — tomorrow resumes, never repeats
    expect(aiMock.classifyEmailBatch.mock.calls[0][0][0].id).toBe('msg-old');
    const userUpdate = prismaMock.user.update.mock.calls.find(
      ([args]: any[]) => args.data?.lastScannedAt,
    )?.[0];
    expect(userUpdate.data.lastScannedAt).toEqual(older.date);
    const finalUpdate = prismaMock.scanLog.update.mock.calls.at(-1)?.[0];
    expect(finalUpdate.data.status).toBe(ScanStatus.FAILED);
  });

  it('sends whole batches to the AI in one call when batchSize allows', async () => {
    aiMock.batchSize = 20;
    const many = Array.from({ length: 15 }, (_, i) => ({
      ...candidateEmail,
      id: `msg-${i}`,
    }));
    gmailMock.fetchEmails.mockResolvedValue(many);
    aiMock.classifyEmailBatch.mockResolvedValue(new Map(many.map((e) => [e.id, null])));

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    // 15 emails, batch size 20 -> a single Gemini call
    expect(aiMock.classifyEmailBatch).toHaveBeenCalledTimes(1);
    expect(aiMock.classifyEmailBatch.mock.calls[0][0]).toHaveLength(15);
  });

  it('chains an immediate follow-up scan when a chunk leaves the cursor behind', async () => {
    gmailMock.fetchEmails.mockResolvedValue([candidateEmail]);
    aiMock.classifyEmailBatch.mockResolvedValue(batchResult('msg-1', null));

    const staleWindowEnd = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2h behind
    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(staleWindowEnd.getTime() - 3 * 24 * 3600 * 1000),
      staleWindowEnd,
      'UTC',
    );

    const userUpdate = prismaMock.user.update.mock.calls.find(
      ([args]: any[]) => args.where.id === userId,
    )?.[0];

    // next scan in ~60s (catch-up mode), not tomorrow's midnight
    const delay = userUpdate.data.nextScanAt.getTime() - Date.now();
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThan(5 * 60 * 1000);
  });

  it('reports incremental progress so the onboarding counter is honest', async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      ...candidateEmail,
      id: `msg-${i}`,
    }));
    gmailMock.fetchEmails.mockResolvedValue(many);
    aiMock.classifyEmailBatch.mockResolvedValue(new Map(many.map((e) => [e.id, null])));

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    const progressWrites = prismaMock.scanLog.update.mock.calls
      .map(([args]: any[]) => args.data.emailsScanned)
      .filter((n: number) => n === 10 || n === 20);
    expect(progressWrites).toEqual([10, 20]);
  });

  it('classifies candidates with a transient body excerpt so buried deadlines are visible', async () => {
    gmailMock.fetchEmails.mockResolvedValue([candidateEmail]);
    gmailMock.fetchEmailContent.mockResolvedValue('Deadline: Monday, 12 October 2026');
    aiMock.classifyEmailBatch.mockResolvedValue(batchResult('msg-1', null));

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    const passed = aiMock.classifyEmailBatch.mock.calls[0][0][0];
    expect(passed.body).toBe('Deadline: Monday, 12 October 2026');
  });

  it('degrades to snippet-only classification when the body fetch fails', async () => {
    gmailMock.fetchEmails.mockResolvedValue([candidateEmail]);
    gmailMock.fetchEmailContent.mockRejectedValue(new Error('429 rate limited'));
    aiMock.classifyEmailBatch.mockResolvedValue(batchResult('msg-1', null));

    await service.runScanPipeline(
      userId,
      'scan-1',
      new Date(Date.now() - 24 * 3600 * 1000),
      new Date(),
      'UTC',
    );

    expect(aiMock.classifyEmailBatch).toHaveBeenCalledTimes(1);
    expect(aiMock.classifyEmailBatch.mock.calls[0][0][0].body).toBeUndefined();
    const finalUpdate = prismaMock.scanLog.update.mock.calls.at(-1)?.[0];
    expect(finalUpdate.data.status).toBe(ScanStatus.DONE);
  });

  it('triggerBackfill skips users whose backfill already ran', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: userId,
      timezone: 'UTC',
      lastBackfillAt: new Date(),
    });

    const result = await service.triggerBackfill(userId);

    expect(result).toMatchObject({ alreadyDone: true });
    expect(gmailMock.fetchEmails).not.toHaveBeenCalled();
  });

  it('triggerManualScan starts a scan from the cursor when none ran recently', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: userId,
      timezone: 'UTC',
      lastScannedAt: new Date(Date.now() - 2 * 3600 * 1000),
    });
    gmailMock.fetchEmails.mockResolvedValue([]);
    aiMock.classifyEmailBatch.mockResolvedValue(new Map());

    const result = await service.triggerManualScan(userId);

    expect(result.started).toBe(true);
    expect(prismaMock.scanLog.create).toHaveBeenCalled();
    const window = prismaMock.scanLog.create.mock.calls[0][0].data;
    // starts at cursor minus the 1-minute overlap, ends ~now
    expect(window.windowStart.getTime()).toBeLessThan(Date.now() - 3600 * 1000);
    expect(window.windowEnd.getTime()).toBeGreaterThan(Date.now() - 60 * 1000);
  });

  it('triggerManualScan rejects with a friendly wait message inside the hour', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: userId,
      timezone: 'UTC',
      lastScannedAt: new Date(),
    });
    prismaMock.scanLog.findFirst.mockResolvedValue({
      startedAt: new Date(Date.now() - 10 * 60 * 1000), // 10 min ago
    });

    await expect(service.triggerManualScan(userId)).rejects.toThrow(
      /available in 50 minutes.*midnight/i,
    );
    expect(prismaMock.scanLog.create).not.toHaveBeenCalled();
  });

  it('triggerManualScan allows a scan once the hour has passed', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: userId,
      timezone: 'UTC',
      lastScannedAt: new Date(),
    });
    prismaMock.scanLog.findFirst.mockResolvedValue({
      startedAt: new Date(Date.now() - 61 * 60 * 1000), // 61 min ago
    });
    gmailMock.fetchEmails.mockResolvedValue([]);
    aiMock.classifyEmailBatch.mockResolvedValue(new Map());

    const result = await service.triggerManualScan(userId);
    expect(result.started).toBe(true);
  });
});
