import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ScanStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';
import { ScannerService } from '../scanner/scanner.service.js';
import { getNextMidnight } from '../../common/timezone.util.js';

@Injectable()
export class NightlyScanOrchestrator implements OnApplicationBootstrap {
  private readonly logger = new Logger(NightlyScanOrchestrator.name);
  private isTicking = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly scannerService: ScannerService,
  ) {}

  /**
   * A crash or watch-restart mid-scan leaves that ScanLog stuck in RUNNING —
   * nothing will ever complete it, and both the manual-scan gate and the
   * morning-digest guard read it as a live scan. Close those out on boot,
   * restricted to rows started before this process came up so a tick that
   * beats us to it cannot have its fresh row marked failed.
   */
  async onApplicationBootstrap() {
    const bootedAt = new Date();
    const stale = await this.prisma.scanLog.updateMany({
      where: { status: ScanStatus.RUNNING, startedAt: { lt: bootedAt } },
      data: {
        status: ScanStatus.FAILED,
        completedAt: bootedAt,
        errorMessage: 'Interrupted by server restart',
      },
    });
    if (stale.count > 0) {
      this.logger.log(
        `Marked ${stale.count} interrupted scan(s) FAILED on startup`,
      );
    }
  }

  /**
   * Evaluates due midnight scans every 60 seconds.
   * Catches all global timezones (including half-hour and quarter-hour offsets).
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async dispatchDueNightlyScans() {
    if (this.isTicking) return;
    this.isTicking = true;

    try {
      const now = new Date();

      // Indexed query: only fetches users whose scheduled midnight has arrived
      const dueUsers = await this.prisma.user.findMany({
        where: {
          gmailConnected: true,
          nextScanAt: {
            lte: now,
          },
        },
      });

      if (dueUsers.length === 0) {
        return;
      }

      this.logger.log(`Found ${dueUsers.length} user(s) due for nightly midnight scan`);

      for (const user of dueUsers) {
        // LAYER 1: Advance nextScanAt to tomorrow's midnight immediately to prevent double-picking!
        const nextMidnightUtc = getNextMidnight(user.timezone, now);

        await this.prisma.user.update({
          where: { id: user.id },
          data: { nextScanAt: nextMidnightUtc },
        });

        // Resume from the stored cursor so a late catch-up can never gap;
        // 1-minute overlap is deduped by the (userId, gmailMessageId) upsert.
        const cursor = user.lastScannedAt ?? user.lastBackfillAt;
        const windowStart = cursor
          ? new Date(cursor.getTime() - 60 * 1000)
          : new Date(now.getTime() - 24 * 60 * 60 * 1000);
        // Bound any single scan to 3 days; the pipeline chains a follow-up
        // in 60s while the cursor is still behind (see runScanPipeline).
        const MAX_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
        const windowEnd = new Date(
          Math.min(now.getTime(), windowStart.getTime() + MAX_WINDOW_MS),
        );

        const scanLog = await this.prisma.scanLog.create({
          data: {
            userId: user.id,
            status: 'RUNNING',
            windowStart,
            windowEnd,
            emailsScanned: 0,
            eventsDetected: 0,
          },
        });

        // Execute scan asynchronously
        this.scannerService
          .runScanPipeline(user.id, scanLog.id, windowStart, windowEnd, user.timezone)
          .catch((err) => {
            this.logger.error(`Nightly scan failed for user ${user.id}: ${err.message}`);
          });
      }
    } catch (err: any) {
      this.logger.error(`Error in nightly scan orchestrator tick: ${err.message}`);
    } finally {
      this.isTicking = false;
    }
  }
}
