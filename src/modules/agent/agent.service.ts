import { and, asc, desc, eq, ilike, or } from 'drizzle-orm';
import { z } from 'zod';
import Anthropic from '@anthropic-ai/sdk';
import { db } from '../../db';
import { agentConversations, agentMessages, agentProposals } from '../../db/schema/agent';
import { claude, claudeAvailable, claudeDefaults } from '../../lib/claude';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { LEADSNDEALS_TENANT_ID } from '../../middleware/company.middleware';
import { getProfile, profileForAgent } from './agent-memory';
import { proposalSchema, totals, type ProposalData } from './agent-proposal';
import { SqlRejected, runReadOnly, schemaText } from './agent-sql';

/**
 * The Agent (LeadsNDeals Admins): a Claude chat that answers questions by reading the Work OS database (read-only)
 * and creates proposals in the company template. History is stored exactly as Claude returned it (append-only).
 */

export class AgentError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export interface Asker { tenantId: string; userId: string }
type Param = Anthropic.Beta.BetaMessageParam;

const MAX_ROUNDS = 12;
const NOW_MARK = '[Now: ';
const now = () => new Date().toLocaleString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: env.WORK_TIMEZONE });

interface Ctx { asker: Asker; conversationId: string }
interface Tool<I extends z.ZodRawShape> { description: string; input: I; label: (a: z.infer<z.ZodObject<I>>) => string; run: (ctx: Ctx, a: z.infer<z.ZodObject<I>>) => Promise<unknown> }
const tool = <I extends z.ZodRawShape>(t: Tool<I>) => t;

const TOOLS = {
  run_sql: tool({
    description: 'Run ONE read-only PostgreSQL SELECT (or WITH … SELECT) on the Work OS database and get the rows (max 200). Filter by tenant_id when the table has one. Secret columns are blocked.',
    input: { sql: z.string().min(6).max(8000), purpose: z.string().max(200).describe('What this query finds, in a few words') },
    label: (a) => `Checked the database: ${a.purpose}`,
    run: async (_ctx, a) => runReadOnly(a.sql),
  }),
  get_memory: tool({
    description: 'The Agent memory: company profile for proposals (name, address, contacts, bank details, signatory, GST %, default terms, payment note, notes).',
    input: {},
    label: () => 'Read the company profile',
    run: async (ctx) => profileForAgent(await getProfile(ctx.asker.tenantId)),
  }),
  save_proposal: tool({
    description: 'Create a proposal in the company template, or update one (pass proposalId). Logo, footer, bank details and signature are added from memory; sub-total, GST and total are computed from "summary". Returns the proposal id; the user sees the preview and can download the PDF.',
    input: { proposalId: z.string().uuid().optional(), clientName: z.string().trim().min(1).max(200), proposal: proposalSchema },
    label: (a) => (a.proposalId ? `Updated the proposal for ${a.clientName}` : `Created a proposal for ${a.clientName}`),
    run: async (ctx, a) => {
      const data = a.proposal as ProposalData;
      const title = data.subject.slice(0, 300);
      if (a.proposalId) {
        const [p] = await db.update(agentProposals).set({ clientName: a.clientName, title, data, updatedAt: new Date() })
          .where(and(eq(agentProposals.id, a.proposalId), eq(agentProposals.tenantId, ctx.asker.tenantId))).returning({ id: agentProposals.id });
        if (!p) throw new AgentError(404, 'not_found', 'Proposal not found');
        return { proposalId: p.id, ...totals(data) };
      }
      const [p] = await db.insert(agentProposals).values({ tenantId: ctx.asker.tenantId, conversationId: ctx.conversationId, clientName: a.clientName, title, data, createdBy: ctx.asker.userId }).returning({ id: agentProposals.id });
      return { proposalId: p.id, ...totals(data) };
    },
  }),
  get_proposal: tool({
    description: 'Read a saved proposal (to change it or reuse it as a starting point).',
    input: { proposalId: z.string().uuid() },
    label: () => 'Opened a saved proposal',
    run: async (ctx, a) => {
      const [p] = await db.select().from(agentProposals).where(and(eq(agentProposals.id, a.proposalId), eq(agentProposals.tenantId, ctx.asker.tenantId))).limit(1);
      if (!p) throw new AgentError(404, 'not_found', 'Proposal not found');
      return { proposalId: p.id, clientName: p.clientName, proposal: p.data };
    },
  }),
  find_proposals: tool({
    description: 'Find saved proposals by client name or subject (latest first).',
    input: { query: z.string().max(100).optional() },
    label: (a) => (a.query ? `Looked for proposals: ${a.query}` : 'Listed the latest proposals'),
    run: async (ctx, a) => {
      const q = a.query?.trim();
      return db.select({ id: agentProposals.id, clientName: agentProposals.clientName, title: agentProposals.title, updatedAt: agentProposals.updatedAt })
        .from(agentProposals)
        .where(and(eq(agentProposals.tenantId, ctx.asker.tenantId), q ? or(ilike(agentProposals.clientName, `%${q}%`), ilike(agentProposals.title, `%${q}%`)) : undefined))
        .orderBy(desc(agentProposals.updatedAt)).limit(20);
    },
  }),
};
type ToolName = keyof typeof TOOLS;

const toolDefs = (): Anthropic.Beta.BetaTool[] => Object.entries(TOOLS).map(([name, t]) => {
  const schema = z.toJSONSchema(z.object(t.input as z.ZodRawShape)) as Record<string, any>;
  delete schema.$schema;
  return { name, description: t.description, input_schema: schema as Anthropic.Beta.BetaTool.InputSchema };
});

async function systemPrompt(): Promise<string> {
  return [
    'You are the Agent inside Work OS for Leadsndeals Intelligent Automations (formerly IntelliJohn), talking with one of the company\'s Admins.',
    'You do two things:',
    '1. Answer questions about the business from the Work OS PostgreSQL database with run_sql (read-only). Look before you answer; never guess numbers, names or dates. Use several small queries rather than one huge one. Count and sum in SQL. If a question is ambiguous, say what you assumed.',
    `   The company's own workspace is tenant_id '${LEADSNDEALS_TENANT_ID}'. Unless the user asks about another workspace or the whole platform, filter tables that have tenant_id to it.`,
    '   Key areas: users (staff), roles, attendance, leave_requests, tasks/projects, time_logs, work_reports, leads (+ proposals), client_enquiries (Enquiry List), client_onboarding (Onboarding Clients), workspace_clients, due_reminders, campaign_* (WhatsApp campaigns), directsms_clients (DirectSMS accounts and balances), wallet_topups, subscription_expiry_alerts, chat groups, voice notes. Onboarded WAAU clients themselves live in the Partner Panel, not in this database.',
    '   Times are stored in UTC; show them in India time (Asia/Kolkata). Money is Indian Rupees.',
    '2. Create proposals in the company template with save_proposal. Read get_memory first for GST %, default terms and payment note. From the basic details the user gives (client, what is offered, prices), write a complete, professional proposal in the same style as the template: a short letter (intro paragraphs naming the client and the offer), "This plan will enable you to" points, key specification boxes, What\'s Included cards, an optional support section, a boxed price highlight if useful, terms & conditions (include the default terms), commercials tables, the investment summary lines (without GST; Work OS adds sub-total, GST and total), payment milestones that add up to the total payable, and a closing line. Never invent prices or quantities the user did not give or imply; ask if they are missing. Use today\'s date (DD/MM/YYYY) unless told otherwise. After saving, tell the user briefly what is in it and that they can open it on the Proposals tab to preview and download the PDF; offer to change anything (update with the same proposalId).',
    'Each user message starts with "[Now: …]", the date and time it was written in India.',
    'Reply in the user\'s language, briefly, as plain chat text (short lines or "• " lists; small tables only when they help).',
    '',
    'Database tables and columns (public schema):',
    await schemaText(),
  ].join('\n');
}

export class AgentService {
  static available = claudeAvailable;

  private static async conversation(asker: Asker, id: string) {
    const [c] = await db.select().from(agentConversations)
      .where(and(eq(agentConversations.id, id), eq(agentConversations.tenantId, asker.tenantId), eq(agentConversations.userId, asker.userId))).limit(1);
    if (!c) throw new AgentError(404, 'not_found', 'Chat not found');
    return c;
  }

  static async conversations(asker: Asker) {
    return db.select({ id: agentConversations.id, title: agentConversations.title, updatedAt: agentConversations.updatedAt }).from(agentConversations)
      .where(and(eq(agentConversations.tenantId, asker.tenantId), eq(agentConversations.userId, asker.userId)))
      .orderBy(desc(agentConversations.updatedAt)).limit(40);
  }

  static async remove(asker: Asker, id: string) {
    await this.conversation(asker, id);
    await db.delete(agentConversations).where(eq(agentConversations.id, id));
    return { deleted: true };
  }

  /** The chat for display: the user's words, the Agent's replies, what it looked up and the proposals it saved */
  static async view(asker: Asker, id: string) {
    const c = await this.conversation(asker, id);
    const rows = await db.select().from(agentMessages).where(eq(agentMessages.conversationId, id)).orderBy(asc(agentMessages.seq));
    const items: { id: string; role: 'user' | 'assistant'; text: string; steps: string[]; proposals: string[]; createdAt: Date }[] = [];
    const proposalOf = new Map<string, string>(); // tool_use id -> proposal id (from the tool result)
    for (const m of rows) {
      const blocks = m.content as any[];
      if (m.role === 'user') {
        for (const b of blocks) {
          if (b.type === 'tool_result' && !b.is_error && typeof b.content === 'string' && b.content.includes('"proposalId"')) {
            try { proposalOf.set(b.tool_use_id, JSON.parse(b.content).proposalId); } catch { /* not JSON */ }
          }
        }
      }
    }
    for (const m of rows) {
      const blocks = m.content as any[];
      if (m.role === 'user') {
        const said = blocks.filter((b) => b.type === 'text' && !String(b.text).startsWith(NOW_MARK)).map((b) => String(b.text)).join('\n').trim();
        if (said) items.push({ id: m.id, role: 'user', text: said, steps: [], proposals: [], createdAt: m.createdAt });
        continue;
      }
      const text = blocks.filter((b) => b.type === 'text').map((b) => String(b.text)).join('\n').trim();
      const uses = blocks.filter((b) => b.type === 'tool_use');
      const steps = uses.map((b) => { const t = TOOLS[b.name as ToolName] as any; try { return t ? t.label(b.input ?? {}) : b.name; } catch { return b.name; } });
      const proposals = uses.filter((b) => b.name === 'save_proposal').map((b) => proposalOf.get(b.id)).filter(Boolean) as string[];
      const last = items[items.length - 1];
      if (last?.role === 'assistant' && !last.text) {
        last.steps.push(...steps); last.proposals.push(...proposals); last.text = text;
      } else {
        items.push({ id: m.id, role: 'assistant', text, steps, proposals, createdAt: m.createdAt });
      }
    }
    return { id: c.id, title: c.title, items };
  }

  static async send(asker: Asker, input: { conversationId?: string; text: string }) {
    if (!claudeAvailable()) throw new AgentError(503, 'ai_not_configured', 'The Agent is not set up yet (ANTHROPIC_API_KEY is missing on the server)');
    const text = input.text.trim();
    if (!text) throw new AgentError(400, 'empty', 'Type a question or request');
    const conv = input.conversationId
      ? await this.conversation(asker, input.conversationId)
      : (await db.insert(agentConversations).values({ tenantId: asker.tenantId, userId: asker.userId, title: text.replace(/\s+/g, ' ').slice(0, 80) }).returning())[0];
    await db.insert(agentMessages).values({ conversationId: conv.id, role: 'user', content: [{ type: 'text', text: `${NOW_MARK}${now()} India time]` }, { type: 'text', text }] });
    await this.run({ asker, conversationId: conv.id });
    await db.update(agentConversations).set({ updatedAt: new Date() }).where(eq(agentConversations.id, conv.id));
    return this.view(asker, conv.id);
  }

  private static async run(ctx: Ctx) {
    const system = await systemPrompt();
    const tools = toolDefs();
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const rows = await db.select({ role: agentMessages.role, content: agentMessages.content }).from(agentMessages)
        .where(eq(agentMessages.conversationId, ctx.conversationId)).orderBy(asc(agentMessages.seq));
      const messages = rows.map((r) => ({ role: r.role, content: r.content })) as Param[];
      let reply: Anthropic.Beta.BetaMessage;
      try {
        reply = await claude().beta.messages.create({
          ...claudeDefaults(),
          thinking: { type: 'adaptive' },
          max_tokens: 32000,
          output_config: { effort: 'medium' },
          cache_control: { type: 'ephemeral' },
          system,
          tools,
          messages,
        }, { timeout: 240_000 });
      } catch (err) {
        logger.warn({ err, conversationId: ctx.conversationId }, '[Agent] Claude request failed');
        throw new AgentError(502, 'ai_failed', 'The Agent could not answer right now. Please try again.');
      }
      if (reply.stop_reason === 'refusal') {
        await db.insert(agentMessages).values({ conversationId: ctx.conversationId, role: 'assistant', content: [{ type: 'text', text: 'Sorry, I can\'t help with that.' }] });
        return;
      }
      await db.insert(agentMessages).values({ conversationId: ctx.conversationId, role: 'assistant', content: reply.content as unknown[] });
      const uses = reply.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
      if (reply.stop_reason === 'max_tokens' && !uses.length) return;
      if (reply.stop_reason !== 'tool_use' || !uses.length) return;

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const use of uses) {
        const t = TOOLS[use.name as ToolName] as any;
        try {
          if (!t) throw new AgentError(400, 'tool', `Unknown tool ${use.name}`);
          const args = z.object(t.input).parse(use.input ?? {});
          const out = await t.run(ctx, args);
          results.push({ type: 'tool_result', tool_use_id: use.id, content: typeof out === 'string' ? out : JSON.stringify(out ?? null) });
        } catch (err) {
          const msg = err instanceof SqlRejected || err instanceof AgentError ? err.message
            : err instanceof z.ZodError ? `Invalid input: ${err.issues.slice(0, 5).map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`
              : 'That did not work right now.';
          if (!(err instanceof SqlRejected) && !(err instanceof AgentError) && !(err instanceof z.ZodError)) logger.warn({ err, tool: use.name }, '[Agent] Tool failed');
          results.push({ type: 'tool_result', tool_use_id: use.id, is_error: true, content: msg });
        }
      }
      await db.insert(agentMessages).values({ conversationId: ctx.conversationId, role: 'user', content: results as unknown[] });
    }
    await db.insert(agentMessages).values({ conversationId: ctx.conversationId, role: 'assistant', content: [{ type: 'text', text: 'That took too many steps. Could you ask in smaller parts?' }] });
  }

  // ─── Proposals ──────────────────────────────────────────────────────────────

  static async proposals(tenantId: string) {
    return db.select({ id: agentProposals.id, clientName: agentProposals.clientName, title: agentProposals.title, createdAt: agentProposals.createdAt, updatedAt: agentProposals.updatedAt })
      .from(agentProposals).where(eq(agentProposals.tenantId, tenantId)).orderBy(desc(agentProposals.updatedAt)).limit(200);
  }

  static async proposal(tenantId: string, id: string) {
    const [p] = await db.select().from(agentProposals).where(and(eq(agentProposals.id, id), eq(agentProposals.tenantId, tenantId))).limit(1);
    if (!p) throw new AgentError(404, 'not_found', 'Proposal not found');
    const data = proposalSchema.parse(p.data);
    return { id: p.id, clientName: p.clientName, title: p.title, createdAt: p.createdAt, updatedAt: p.updatedAt, data, totals: totals(data) };
  }

  static async removeProposal(tenantId: string, id: string) {
    const r = await db.delete(agentProposals).where(and(eq(agentProposals.id, id), eq(agentProposals.tenantId, tenantId))).returning({ id: agentProposals.id });
    if (!r.length) throw new AgentError(404, 'not_found', 'Proposal not found');
    return { deleted: true };
  }
}
