import { Request, Response } from 'express';
import { db } from '../../db';
import { subscriptionExpiryAlerts } from '../../db/schema/subscription_expiry_alerts';
import { gte } from 'drizzle-orm';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { WhatsAppService } from '../../services/whatsapp.service';
import { ACTIVE_EXPIRY_CLIENTS } from './active-clients';

export class ExpiryCronController {
  static async checkSubscriptionExpiries(req: Request, res: Response) {
    try {
      // 1. Authenticate Cron Secret Header or Query Param
      const providedSecret = req.headers['x-cron-secret'] || req.query.secret || req.body?.secret;
      const expectedSecret = env.CRON_SECRET || 'workos_expiry_cron_secret_2026';

      if (providedSecret !== expectedSecret) {
        logger.warn({ msg: 'Unauthorized cron trigger attempt', providedSecret });
        return res.status(401).json({ error: 'Unauthorized: Invalid x-cron-secret header token' });
      }

      // 2. Determine target recipient number for alerts
      const targetRecipient =
        String(req.body?.targetNumber || req.query.targetNumber || env.EXPIRY_ALERT_TEST_NUMBER || '7736956474').trim();

      // 3. Fetch all client users from Automations Builder Partner API
      const apiBase = env.AUTOMATIONS_BUILDER_API_BASE || 'https://partner-api.automationsbuilder.com';
      const apiToken = env.AUTOMATIONS_BUILDER_API_TOKEN;

      const limit = 20;
      let page = 1;
      let hasMore = true;
      const allClients: any[] = [];

      while (hasMore && page <= 25) {
        const url = `${apiBase}/api/v1/users?page=${page}&limit=${limit}`;
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${apiToken}`,
            'Accept': 'application/json',
          },
        });

        if (!response.ok) {
          logger.error({ msg: 'Failed fetching users from partner API in cron', status: response.status, page });
          break;
        }

        const json: any = await response.json();
        const batch = Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : []);

        if (batch.length === 0) {
          hasMore = false;
        } else {
          allClients.push(...batch);
          if (batch.length < limit) {
            hasMore = false;
          } else {
            page++;
          }
        }
      }

      const now = new Date();
      // Calendar days in IST: an alert goes out on the day before the expiry date, once per client and expiry
      const IST = 5.5 * 3600_000;
      const istDay = (d: Date) => new Date(d.getTime() + IST).toISOString().slice(0, 10);
      const today = istDay(now);
      const tomorrow = istDay(new Date(now.getTime() + 24 * 3600_000));

      // Already alerted (any run in the last 3 days, including forced runs): client + expiry date
      const recent = await db
        .select()
        .from(subscriptionExpiryAlerts)
        .where(gte(subscriptionExpiryAlerts.sentAt, new Date(now.getTime() - 3 * 24 * 3600_000)));
      const sentAlertsKeySet = new Set(recent.filter((a) => a.expiryDate).map((a) => `${a.clientId}_${istDay(new Date(a.expiryDate!))}`));
      const teamNumbers = env.EXPIRY_ALERT_NUMBERS.split(',').map((n) => n.trim()).filter(Boolean);

      const upcomingExpiries: any[] = [];
      const expiredAccounts: any[] = [];
      const newAlertsToInsert: any[] = [];
      const individualAlertsSent: any[] = [];

      for (const client of allClients) {
        if (!client.expiry) continue;

        const expiryDate = new Date(client.expiry);
        if (isNaN(expiryDate.getTime())) continue;

        const expiryDay = istDay(expiryDate);
        const diffDays = Math.round((Date.parse(expiryDay) - Date.parse(today)) / 86_400_000);

        const firstName = client.profile?.name?.first || '';
        const lastName = client.profile?.name?.last || '';
        const fullName = `${firstName} ${lastName}`.trim() || client.email?.split('@')[0] || 'Client';
        const active = ACTIVE_EXPIRY_CLIENTS[client.id];

        const clientInfo = { id: client.id, name: fullName, email: client.email, expiryDate: expiryDate.toISOString(), diffDays, activeClient: !!active };
        if (diffDays <= 7 && diffDays > 0) upcomingExpiries.push(clientInfo);
        else if (diffDays <= 0) expiredAccounts.push(clientInfo);

        // One day before the expiry date, active clients only: the client's numbers + the team numbers
        if (!active || expiryDay !== tomorrow) continue;
        const alertKey = `${client.id}_${expiryDay}`;
        if (sentAlertsKeySet.has(alertKey)) continue;

        const recipients = [...new Set([active.phone, ...teamNumbers].map((n) => n.replace(/[^0-9]/g, '')).filter(Boolean).map((n) => (n.length === 10 ? `91${n}` : n)))];
        const expiryDateFormatted = expiryDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

        for (const to of recipients) {
          try {
            const res1Day = await WhatsAppService.sendIndividual1DayExpiryAlert(active.name, expiryDateFormatted, to);
            individualAlertsSent.push({ clientId: client.id, clientName: active.name, phone: to, sent: res1Day.success, error: res1Day.error });
          } catch (err1Day: any) {
            logger.error({ msg: 'Failed sending 1-day individual alert in cron', client: active.name, to, error: err1Day.message });
          }
        }

        newAlertsToInsert.push({
          clientId: client.id,
          clientName: active.name,
          clientEmail: client.email,
          recipientNumber: recipients.join(', '),
          alertMilestone: '1_DAY_BEFORE',
          expiryDate,
          sentAt: now,
        });
        sentAlertsKeySet.add(alertKey);
      }

      // Record new alerts in database
      if (newAlertsToInsert.length > 0) {
        await db.insert(subscriptionExpiryAlerts).values(newAlertsToInsert);
      }

      logger.info({
        msg: 'Successfully processed subscription expiry cron job (template only)',
        targetRecipient,
        totalClients: allClients.length,
        upcomingCount: upcomingExpiries.length,
        expiredCount: expiredAccounts.length,
        newAlertsRecorded: newAlertsToInsert.length,
        individual1DayAlertsSentCount: individualAlertsSent.length,
      });

      return res.json({
        success: true,
        message: `Subscription expiry check completed. Meta WhatsApp template (subscription_expiry_1day) dispatched.`,
        timestamp: now.toISOString(),
        targetRecipient,
        stats: {
          totalAudited: allClients.length,
          upcomingExpiriesCount: upcomingExpiries.length,
          expiredAccountsCount: expiredAccounts.length,
          newAlertsRecorded: newAlertsToInsert.length,
          individual1DayAlertsSentCount: individualAlertsSent.length,
        },
        individual1DayAlertsSent: individualAlertsSent,
        upcomingExpiries,
        expiredAccounts,
      });
    } catch (err: any) {
      logger.error({ msg: 'ExpiryCronController.checkSubscriptionExpiries error', error: err.message });
      return res.status(500).json({ error: 'Failed executing subscription expiry cron job', details: err.message });
    }
  }
}

