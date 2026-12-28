/** CRUD for user-built agents and the rows they collect. */
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler.js';
import { customEntryInputSchema, customEntryUpdateSchema } from '../ai/schemas.js';
import { readPaging, pageInfo } from '../utils/paging.js';
import { readRange } from '../utils/range.js';
import { sendWorkbook } from '../utils/excel.js';
import {
  CUSTOM_FIELD_TYPES,
  MAX_CUSTOM_FIELDS,
  MAX_SELECT_OPTIONS,
  STORABLE_AGENT_ICONS
} from '../config/constants.js';
import * as customAgentService from '../services/customAgentService.js';
import * as reportService from '../services/reportService.js';

const fieldSchema = z
  .object({
    key: z
      .string()
      .trim()
      .regex(/^[a-z0-9_]{1,40}$/)
      .optional(),
    label: z.string().trim().min(1).max(40),
    type: z.enum(CUSTOM_FIELD_TYPES).default('number'),
    unit: z.string().trim().max(12).default(''),
    options: z.array(z.string().trim().min(1).max(40)).max(MAX_SELECT_OPTIONS).default([]),
    optionRenames: z.record(z.string().max(40), z.string().max(40)).optional()
  })
  .superRefine((field, ctx) => {
    if (field.type === 'select') {
      const unique = new Set(field.options.map((o) => o.toLowerCase()));
      if (unique.size === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['options'],
          message: `Add at least one dropdown option for "${field.label}".`
        });
      }
    }
  });

export const createSchema = z.object({
  name: z.string().trim().min(2).max(40),
  description: z.string().max(160).default(''),
  prompt: z.string().max(1000).default(''),
  fields: z.array(fieldSchema).min(1).max(MAX_CUSTOM_FIELDS),
  icon: z.enum(STORABLE_AGENT_ICONS).default('spark'),
  active: z.boolean().default(true)
});

export const updateSchema = createSchema.partial();

export const entrySchema = customEntryInputSchema;
export const entryUpdateSchema = customEntryUpdateSchema;

function parseFieldFilters(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const clean = {};
    for (const [k, v] of Object.entries(parsed).slice(0, MAX_CUSTOM_FIELDS)) {
      if (/^[a-z0-9_]{1,40}$/.test(k) && v !== undefined && v !== null && String(v).trim() !== '') {
        clean[k] = String(v).trim().slice(0, 120);
      }
    }
    return Object.keys(clean).length ? clean : null;
  } catch {
    return null;
  }
}

export const list = asyncHandler(async (req, res) => {
  const agents = await customAgentService.listAgents(req.user._id);
  res.json({ agents, max: customAgentService.capacity() });
});

export const create = asyncHandler(async (req, res) => {
  const agent = await customAgentService.createAgent(req.user._id, req.body);
  res.status(201).json({ agent, max: customAgentService.capacity() });
});

export const update = asyncHandler(async (req, res) => {
  const { agent, migratedEntries } = await customAgentService.updateAgent(
    req.user._id,
    req.params.id,
    req.body
  );
  res.json({ agent, migratedEntries });
});

export const remove = asyncHandler(async (req, res) => {
  await customAgentService.deleteAgent(req.user._id, req.params.id);
  res.status(204).end();
});

/** The agent's own page: its definition, its rows and its totals. */
export const detail = asyncHandler(async (req, res) => {
  const range = readRange(req.query.range);
  const { limit, offset } = readPaging(req.query);
  const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 120) : '';
  const fieldFilters = parseFieldFilters(req.query.filters);
  const agent = await customAgentService.getAgentBySlug(req.user._id, req.params.slug);

  const [result, summary] = await Promise.all([
    customAgentService.listEntries(req.user._id, agent._id, {
      range,
      limit,
      offset,
      search,
      fieldFilters
    }),
    customAgentService.summariseEntries(req.user._id, agent, range)
  ]);

  res.json({
    agent,
    items: result.items,
    summary,
    page: pageInfo({ limit, offset, total: result.total, count: result.items.length })
  });
});

/** The same window the agent's screen is showing, as a spreadsheet. */
export const report = asyncHandler(async (req, res) => {
  const range = readRange(req.query.range);
  const agent = await customAgentService.getAgentBySlug(req.user._id, req.params.slug);
  const { filename, buffer } = await reportService.buildCustomAgentReport(req.user, agent, range);
  sendWorkbook(res, filename, buffer);
});

export const createEntry = asyncHandler(async (req, res) => {
  const agent = await customAgentService.getAgentBySlug(req.user._id, req.params.slug);
  const entry = await customAgentService.createEntry(req.user._id, agent, req.body);
  res.status(201).json({ entry });
});

export const removeEntry = asyncHandler(async (req, res) => {
  await customAgentService.deleteEntry(req.user._id, req.params.id);
  res.status(204).end();
});

export const updateEntry = asyncHandler(async (req, res) => {
  const entry = await customAgentService.updateEntry(req.user._id, req.params.id, req.body);
  res.json({ entry });
});
