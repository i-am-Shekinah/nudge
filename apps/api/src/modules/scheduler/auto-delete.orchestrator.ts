import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service.js';

@Injectable()
export class AutoDeleteOrchestrator implements OnApplicationBootstrap {
  private readonly logger = new Logger(AutoDeleteOrchestrator.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * This is the only wall-clock cron in the app, so downtime spanning 02:00 UTC
   * would otherwise keep events past the 7-day retention the Settings page and
   * Privacy Policy disclose until the next midnight.
   */
  async onApplicationBootstrap() {
    await this.sweepExpiredEvents();
  }

  /**
   * Daily cleanup sweep running at 02:00 UTC.
   * Deletes every event past its 7-day post-event retention window
   * (autoDeleteAt), regardless of status — this is what the Settings
   * page and Privacy Policy disclose.
   */
  @Cron('0 2 * * *')
  async sweepExpiredEvents() {
    try {
      const result = await this.prisma.detectedEvent.deleteMany({
        where: {
          autoDeleteAt: {
            lte: new Date(),
          },
        },
      });

      if (result.count > 0) {
        this.logger.log(`Auto-deleted ${result.count} events past retention.`);
      }
    } catch (err: any) {
      this.logger.error(`Error in auto-delete sweep: ${err.message}`);
    }
  }
}
