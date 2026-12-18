import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { env, isProduction } from './config/env';
import { allowedOrigins } from './config/origins';
import { logger } from './config/logger';
import { errorHandler } from './middleware/error.middleware';
import { requestLogger, requestIdMiddleware } from './middleware/requestLogger';
import { globalLimiter } from './middleware/rateLimiter';
import { db } from './db';
import { sql } from 'drizzle-orm';
import { redisClient } from './jobs/config';

import { authRouter } from './modules/auth/auth.routes';
import { tasksRouter } from './modules/tasks/tasks.routes';
import { tenantRouter } from './modules/tenants/tenant.routes';
import { usersRouter } from './modules/users/users.routes';
import { rolesRouter } from './modules/roles/roles.routes';
import { projectsRouter } from './modules/projects/projects.routes';
import { phasesRouter } from './modules/phases/phases.routes';
import { sprintsRouter } from './modules/sprints/sprints.routes';
import { activitiesRouter } from './modules/activities/activities.routes';
import { epicsRouter } from './modules/epics/epics.routes';
import { storiesRouter } from './modules/stories/stories.routes';
import { gatesRouter } from './modules/gates/gates.routes';
import { notificationsRouter } from './modules/notifications/notifications.routes';
import { uploadsRouter } from './modules/uploads/upload.routes';
import { invitationsRouter } from './modules/invitations/invitations.routes';
import { auditRouter } from './modules/security/audit.routes';
import projectActivitiesRouter from './modules/project-activities/project-activities.routes';
import { clientsRouter } from './modules/clients/clients.routes';
import { complaintsRouter } from './modules/complaints/complaints.routes';
import { complaintsIntakeRouter } from './modules/complaints/complaints-intake.routes';
import { workReportsRouter } from './modules/work-reports/work-reports.routes';
import { workReportsIntakeRouter } from './modules/work-reports/work-reports-intake.routes';
import clientEnquiriesRouter from './modules/clients/client-enquiries.routes';
import expiryCronRouter from './modules/cron/expiry-cron.routes';
import { voiceNotesRouter, integrationsRouter } from './modules/voice-notes/voice-notes.routes';
import { leadsIntakeRouter } from './modules/leads/leads-intake.routes';
import { campaignsRouter, campaignReplyRouter } from './modules/campaigns/campaigns.routes';
import { directsmsRouter } from './modules/directsms/directsms.routes';
import { agentRouter } from './modules/agent/agent.routes';
import { incentivesRouter } from './modules/incentives/incentives.routes';
import { platformRouter } from './modules/whatsapp-bots/whatsapp-bots.routes';
import { calendarRouter } from './modules/calendar/calendar.routes';
import { attendanceRouter } from './modules/attendance/attendance.routes';
import { leaveRouter } from './modules/leave/leave.routes';
import { dueRemindersRouter } from './modules/due-reminders/due-reminders.routes';
import { groupsRouter } from './modules/groups/groups.routes';
import { workspaceClientsRouter } from './modules/workspace-clients/workspace-clients.routes';
import { timeLogsRouter } from './modules/time-logs/time-logs.routes';
import { leadsRouter } from './modules/leads/leads.routes';
import { billingRouter } from './modules/billing/billing.routes';
import { aiAssistantRouter } from './modules/ai-assistant/ai-assistant.routes';
import { mcpRouter } from './modules/mcp/mcp-server';
import { mcpKeysRouter } from './modules/mcp/mcp-keys.routes';
import { platformWorkspacesRouter, workspaceRouter } from './modules/sections/sections.routes';
import { requireSection } from './modules/sections/sections.service';

import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import { notificationsQueue, workflowQueue, escalationQueue, cleanupQueue } from './jobs/queues';
import { isRedisDisabled } from './jobs/config';

const serverAdapter = new ExpressAdapter();
serverAdapter.setBasePath('/admin/queues');

const dashboardQueues = isRedisDisabled ? [] : [
  new BullMQAdapter(notificationsQueue as any),
  new BullMQAdapter(workflowQueue as any),
  new BullMQAdapter(escalationQueue as any),
  new BullMQAdapter(cleanupQueue as any),
];

createBullBoard({
  queues: dashboardQueues,
  serverAdapter,
});

const app = express();

// Render puts one proxy in front of the app; trusting it makes req.ip the visitor's address (rate limits, audit log)
app.set('trust proxy', env.TRUST_PROXY_HOPS);
app.use(helmet());
// Only the Work OS web app may call the API from a browser (server-to-server callers send no Origin and are unaffected)
app.use(cors({ origin: allowedOrigins() }));
// The Agent's memory carries the logo and signature images, so it takes a larger body
const jsonDefault = express.json();
const jsonLarge = express.json({ limit: '4mb' });
app.use((req, res, next) => (req.path === '/api/agent/memory' ? jsonLarge : jsonDefault)(req, res, next));

// Inject request ID and structured logging
app.use(requestIdMiddleware);
app.use(requestLogger);

// Global Rate Limiting
app.use(globalLimiter);

// Routes
app.use('/api/auth', authRouter);
app.use('/api/tenants', tenantRouter);
app.use('/api/users', usersRouter);
app.use('/api/roles', rolesRouter);
app.use('/api/projects', requireSection('projects') as any, projectsRouter);
app.use('/api/phases', requireSection('projects') as any, phasesRouter);
app.use('/api/sprints', requireSection('projects') as any, sprintsRouter);
app.use('/api/activities', requireSection('projects') as any, activitiesRouter);
app.use('/api/epics', requireSection('projects') as any, epicsRouter);
app.use('/api/stories', requireSection('projects') as any, storiesRouter);
app.use('/api/tasks', requireSection('tasks') as any, tasksRouter);
app.use('/api/gates', requireSection('projects') as any, gatesRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/uploads', uploadsRouter);
app.use('/api/invitations', invitationsRouter);
app.use('/api/security', auditRouter);
app.use('/api/project-activities', requireSection('projects') as any, projectActivitiesRouter);
app.use('/api/clients', clientsRouter);
app.use('/api/clients/enquiries', clientEnquiriesRouter);
app.use('/api/complaints', complaintsRouter);
app.use('/api/work-reports', workReportsRouter);
app.use('/api/cron', expiryCronRouter);
app.use('/api/voice-notes', requireSection('voice_notes') as any, voiceNotesRouter);
app.use('/api/integrations/leads', leadsIntakeRouter);
app.use('/api/integrations/complaints', complaintsIntakeRouter);
app.use('/api/integrations/campaign-reply', campaignReplyRouter);
app.use('/api/integrations/work-reports', workReportsIntakeRouter);
app.use('/api/integrations', integrationsRouter);
app.use('/api/platform/workspaces', platformWorkspacesRouter);
app.use('/api/platform', platformRouter);
app.use('/api/workspace', workspaceRouter);
app.use('/api/calendar', calendarRouter);
app.use('/api/attendance', attendanceRouter);
app.use('/api/leave', requireSection('leave') as any, leaveRouter);
app.use('/api/reminders', requireSection('reminders') as any, dueRemindersRouter);
app.use('/api/groups', requireSection('groups') as any, groupsRouter);
app.use('/api/workspace-clients', requireSection('clients') as any, workspaceClientsRouter);
app.use('/api/time-logs', requireSection('tasks') as any, timeLogsRouter);
app.use('/api/leads', requireSection('leads') as any, leadsRouter);
app.use('/api/campaigns', requireSection('leads') as any, campaignsRouter);
// LeadsNDeals company tool (like Onboarded Clients): not tied to the Clients section switch
app.use('/api/directsms', directsmsRouter);
// The Agent: database Q&A + proposals (LeadsNDeals Admins)
app.use('/api/agent', agentRouter);
app.use('/api/incentives', incentivesRouter);
app.use('/api/billing', billingRouter);
// The assistant works on leads, so it follows the Leads section switch
app.use('/api/ai', requireSection('leads') as any, aiAssistantRouter);
app.use('/api/mcp-keys', mcpKeysRouter);
// The MCP server for AI tools (n8n, Claude, ChatGPT): read-only, one workspace per key
app.use('/mcp', mcpRouter);

// Background Jobs Dashboard: it has no login of its own, so it is only served on a developer's machine
if (!isProduction) {
  app.use('/admin/queues', serverAdapter.getRouter());
}

// Detailed Healthchecks
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

app.get('/health/database', async (req, res) => {
  try {
    await db.execute(sql`SELECT 1`);
    res.json({ status: 'healthy', database: 'connected' });
  } catch (err: any) {
    res.status(503).json({ status: 'unhealthy', database: 'disconnected', error: err.message });
  }
});

app.get('/health/redis', async (req, res) => {
  try {
    await redisClient.ping();
    res.json({ status: 'healthy', redis: 'connected' });
  } catch (err: any) {
    res.status(503).json({ status: 'unhealthy', redis: 'disconnected', error: err.message });
  }
});

app.get('/health/workers', (req, res) => {
  // Can be extended to check worker health statuses if needed
  res.json({ status: 'healthy', workers: 'running' });
});

// Error Handler
app.use(errorHandler);

export default app;
