import { z } from 'zod';
import { db } from '../../db';
import { workReports } from '../../db/schema/work_reports';
import { localParts } from '../attendance/attendance.service';
import { WorkReportsController } from '../work-reports/work-reports.controller';
import { isLeadsndealsTenant } from '../../middleware/company.middleware';
import { IncentivesService } from '../incentives/incentives.service';
import { logger } from '../../config/logger';
import type { McpContext } from './mcp-keys.service';

/**
 * Tools for a personal MCP key: they act as the key's owner only. For now: submit their daily work report
 * (e.g. Claude writes it from the day's git commits). It is saved exactly like a report made in the app.
 */

export class PersonalToolError extends Error {}

const addDays = (day: string, n: number) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

export const PERSONAL_TOOLS = {
  submit_daily_report: {
    title: 'Submit my daily work report',
    description: 'Submits the key owner\'s daily work report to Work OS, under their name. Write what was actually done that day: '
      + 'for each client or project, the tasks finished, features built, bugs fixed and what is still pending. Be specific and checkable '
      + '(names, numbers, links); do not pad. One report per day is enough; a second one is added, not merged. '
      + 'The date defaults to today (India time); a report for yesterday or the day before may be sent with its date.',
    input: {
      report: z.string().trim().min(40, 'Write at least a few lines about the work done').max(20000).describe('The report text (plain text or simple markdown)'),
      title: z.string().trim().max(200).optional().describe('Short title, e.g. "Daily report – 18 Dec"'),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Work date YYYY-MM-DD (India time). Default: today'),
      hours: z.number().min(0).max(16).optional().describe('Hours worked that day, if known'),
    },
    run: async (ctx: McpContext, a: { report: string; title?: string; date?: string; hours?: number }) => {
      const person = ctx.person!;
      const today = localParts(new Date()).day;
      const day = a.date ?? today;
      if (day > today) throw new PersonalToolError('The date cannot be in the future.');
      if (day < addDays(today, -2)) throw new PersonalToolError('Reports can only be sent for today, yesterday or the day before. Ask an Admin for older days.');
      const [row] = await db.insert(workReports).values({
        tenantId: ctx.tenantId,
        employeeId: person.id,
        authorId: person.id,
        authorName: person.name,
        authorEmail: person.email,
        title: a.title?.trim() || `Daily report – ${day}`,
        reportText: a.report.trim(),
        workDate: day,
        minutes: a.hours != null ? Math.round(a.hours * 60) : null,
      } as typeof workReports.$inferInsert).returning();
      await WorkReportsController.syncClientRemarks(ctx.tenantId, row.id, row.reportText, person.name, new Date());
      // A past day that was already scored for incentives is scored again with this report
      if (isLeadsndealsTenant(ctx.tenantId) && day < today) {
        IncentivesService.scoreDay(ctx.tenantId, person.id, day).catch((err) => logger.warn({ err, day }, '[MCP] Re-scoring after a late report failed'));
      }
      return { saved: true, reportId: row.id, date: day, for: person.name, message: `Daily report for ${day} saved in Work OS under ${person.name}.` };
    },
  },
};
