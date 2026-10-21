import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { getNextScheduledTime } from '../../common/timezone.util.js';
import { EventStatus, ScanStatus } from '@prisma/client';

@Injectable()
export class MorningNotifyOrchestrator {
  private readonly logger = new Logger(MorningNotifyOrchestrator.name);
  private isTicking = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async dispatchDueMorningNotifications() {
    if (this.isTicking) return;
    this.isTicking = true;

    try {
      const now = new Date();

      const dueUsers = await this.prisma.user.findMany({
        where: {
          nextNotifyAt: {
            lte: now,
          },
        },
      });

      if (dueUsers.length === 0) {
        return;
      }

      this.logger.log(`Found ${dueUsers.length} user(s) due for morning notifications`);

      for (const user of dueUsers) {
        // A catch-up scan dispatched after downtime can start in the same tick
        // that this digest comes due; sending now would read 0 pending events
        // and burn the slot. Defer while a scan is in flight — running, or due
        // but not yet picked up, since cron tick order is not guaranteed — so
        // the digest reports what the scan actually found.
        const activeScan = await this.prisma.scanLog.findFirst({
          where: { userId: user.id, status: ScanStatus.RUNNING },
          orderBy: { startedAt: 'desc' },
        });
        const scanInFlight =
          activeScan !== null ||
          (user.gmailConnected &&
            user.nextScanAt !== null &&
            user.nextScanAt <= now);
        // Bounded patience, measured on the digest rather than the scan's age:
        // a catch-up chunk can legitimately run well past 30 minutes on a heavy
        // inbox, but a hung scan must never silence it indefinitely.
        const MAX_DEFERRAL_MS = 2 * 60 * 60 * 1000;
        const overdueByMs = now.getTime() - user.nextNotifyAt!.getTime();
        if (scanInFlight && overdueByMs <= MAX_DEFERRAL_MS) {
          this.logger.log(
            `Deferring morning digest for ${user.email}: scan in flight, ` +
              `digest ${Math.round(overdueByMs / 60_000)}m overdue`,
          );
          continue;
        }

        // Advance nextNotifyAt immediately to prevent re-picking
        const nextTime = getNextScheduledTime(
          user.notificationTime,
          user.timezone,
          now,
        );

        await this.prisma.user.update({
          where: { id: user.id },
          data: { nextNotifyAt: nextTime },
        });

        // Fetch user's pending events
        const pendingEvents = await this.prisma.detectedEvent.findMany({
          where: {
            userId: user.id,
            status: EventStatus.PENDING,
          },
          orderBy: [{ startAt: 'asc' }, { createdAt: 'desc' }],
        });

        if (pendingEvents.length > 0) {
          await this.notificationsService.sendMorningSummary(user, pendingEvents);
        } else {
          this.logger.log(`Skipping notification for ${user.email}: 0 pending events.`);
        }
      }
    } catch (err: any) {
      this.logger.error(`Error in morning notification tick: ${err.message}`);
    } finally {
      this.isTicking = false;
    }
  }
}
