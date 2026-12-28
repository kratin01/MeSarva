/**
 * Everything about user-built agents: their definitions and their entries.
 *
 * The rule that matters here is the same one the rest of the app follows — the
 * AI proposes, this file decides. A custom agent's `fields` array is the only
 * thing that says what may be stored, so `coerceValues` is the gate every
 * chat-written row passes through.
 */
import { CustomAgent } from '../models/CustomAgent.js';
import { CustomEntry } from '../models/CustomEntry.js';
import { MAX_SELECT_OPTIONS, RESERVED_AGENT_SLUGS } from '../config/constants.js';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { toObjectId } from '../utils/ids.js';
import { resolveRange, toDateKey } from '../utils/dates.js';

/** "Gym Sessions" -> "gym-sessions" */
export function slugify(value) {
  return String(value)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/** "Distance (km)" -> "distance" */
function fieldKey(label) {
  return (
    slugify(label).replace(/-/g, '_') || `field_${Math.random().toString(36).slice(2, 7)}`
  );
}

/** Deduplicate dropdown options case-insensitively, keeping first-seen casing. */
export function normaliseOptions(raw = []) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const list = [];
  for (const item of raw) {
    const clean = String(item ?? '').trim().slice(0, 40);
    if (!clean) continue;
    const folded = clean.toLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    list.push(clean);
    if (list.length >= MAX_SELECT_OPTIONS) break;
  }
  return list;
}

const looseFold = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');

/**
 * Matches an incoming choice against a `select` field's allowed options
 * (case-insensitive, tolerating spaces/underscores/hyphens) and returns the
 * canonical option string or null.
 */
export function matchSelectOption(options = [], raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const exact = options.find((opt) => opt.toLowerCase() === trimmed.toLowerCase());
  if (exact) return exact;
  const folded = looseFold(trimmed);
  return options.find((opt) => looseFold(opt) === folded) ?? null;
}

/**
 * Normalises a date value into a valid calendar `YYYY-MM-DD`, or returns null.
 */
export function normaliseDateValue(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : toDateKey(raw);
  }
  const text = String(raw).trim();
  if (!text) return null;

  // ISO date or ISO datetime prefix: YYYY-MM-DD
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (iso) {
    const [, y, m, d] = iso.map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (
      check.getUTCFullYear() === y &&
      check.getUTCMonth() === m - 1 &&
      check.getUTCDate() === d
    ) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return null;
  }

  // DD/MM/YYYY or DD-MM-YYYY (unambiguous when first part > 12, or slash/dash separated)
  const dmy = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const a = Number(dmy[1]);
    const b = Number(dmy[2]);
    const y = Number(dmy[3]);
    // Treat DD/MM/YYYY unless second number > 12 (MM/DD/YYYY).
    const [day, month] = b > 12 ? [b, a] : [a, b];
    const check = new Date(Date.UTC(y, month - 1, day));
    if (
      check.getUTCFullYear() === y &&
      check.getUTCMonth() === month - 1 &&
      check.getUTCDate() === day
    ) {
      return `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return null;
  }

  // Fallback for readable strings like "28 Dec 2026" or "Dec 28, 2026"
  if (!/^\d+$/.test(text)) {
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      if (y >= 1900 && y <= 2150) return toDateKey(parsed);
    }
  }

  return null;
}

/**
 * Field keys must stay stable across edits so existing entries retain their
 * data even when a label is renamed or a text field becomes a dropdown/date.
 */
function prepareFields(fields, existingFields = []) {
  const existingKeys = new Set(existingFields.map((f) => f.key));
  const byLabel = new Map(existingFields.map((f) => [f.label.toLowerCase(), f.key]));
  const seen = new Set();

  return fields.map((field) => {
    const label = field.label.trim();
    const type = field.type ?? 'number';
    let key =
      field.key && existingKeys.has(field.key) && !seen.has(field.key)
        ? field.key
        : byLabel.get(label.toLowerCase()) && !seen.has(byLabel.get(label.toLowerCase()))
          ? byLabel.get(label.toLowerCase())
          : fieldKey(label);
    while (seen.has(key)) key = `${key}_2`;
    seen.add(key);

    const options = type === 'select' ? normaliseOptions(field.options) : [];
    if (type === 'select' && options.length === 0) {
      throw ApiError.badRequest(`Add at least one dropdown option for "${label}".`);
    }

    return {
      key,
      label,
      type,
      unit: type === 'number' ? (field.unit ?? '').trim() : '',
      options
    };
  });
}

function sameOptions(a = [], b = []) {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

/**
 * Converts existing CustomEntry values when a field's type or dropdown options
 * change (for example, turning a text status column into a fixed dropdown or
 * renaming an option in place). Unmatched legacy values are left intact so no
 * historical data is lost.
 */
async function migrateEntriesForFieldChanges(userId, agent, prevFields, renamesByKey) {
  const prevByKey = new Map(prevFields.map((f) => [f.key, f]));
  const affected = agent.fields.filter((next) => {
    const prev = prevByKey.get(next.key);
    if (!prev) return false;
    if (prev.type !== next.type) return true;
    if (next.type === 'select' && (!sameOptions(prev.options, next.options) || renamesByKey.has(next.key))) {
      return true;
    }
    return false;
  });

  if (!affected.length) return 0;

  const entries = await CustomEntry.find({ user: userId, agent: agent._id });
  let migrated = 0;

  for (const entry of entries) {
    let changed = false;
    for (const field of affected) {
      const current = entry.values?.get(field.key);
      if (current === undefined || current === null || current === '') continue;

      if (field.type === 'select') {
        const renameMap = renamesByKey.get(field.key);
        const renamed = renameMap?.get(String(current).trim().toLowerCase()) ?? current;
        const matched = matchSelectOption(field.options, renamed);
        if (matched && matched !== current) {
          entry.values.set(field.key, matched);
          changed = true;
        }
      } else if (field.type === 'date') {
        const normalised = normaliseDateValue(current);
        if (normalised && normalised !== current) {
          entry.values.set(field.key, normalised);
          changed = true;
        }
      } else if (field.type === 'number') {
        if (typeof current !== 'number') {
          const n = Number(String(current).replace(/[^0-9.-]/g, ''));
          if (Number.isFinite(n)) {
            entry.values.set(field.key, n);
            changed = true;
          }
        }
      } else if (field.type === 'text') {
        if (typeof current !== 'string') {
          entry.values.set(field.key, String(current).slice(0, 200));
          changed = true;
        }
      }
    }
    if (changed) {
      await entry.save();
      migrated += 1;
    }
  }

  return migrated;
}

export function capacity() {
  return env.MAX_CUSTOM_AGENTS;
}

export async function listAgents(userId, { activeOnly = false } = {}) {
  const filter = { user: userId };
  if (activeOnly) filter.active = true;

  const agents = await CustomAgent.find(filter).sort({ createdAt: 1 }).lean();
  if (!agents.length) return agents;

  // Deleting an agent takes its entries with it, so the UI needs to be able to
  // say how much history that is before asking.
  const counts = await CustomEntry.aggregate([
    { $match: { user: toObjectId(userId), agent: { $in: agents.map((a) => a._id) } } },
    { $group: { _id: '$agent', count: { $sum: 1 } } }
  ]);
  const byAgent = new Map(counts.map((c) => [String(c._id), c.count]));

  return agents.map((agent) => ({ ...agent, entryCount: byAgent.get(String(agent._id)) ?? 0 }));
}

export async function getAgent(userId, id) {
  const agent = await CustomAgent.findOne({ _id: id, user: userId });
  if (!agent) throw ApiError.notFound('Agent not found');
  return agent;
}

export async function getAgentBySlug(userId, slug) {
  const agent = await CustomAgent.findOne({ user: userId, slug }).lean();
  if (!agent) throw ApiError.notFound('Agent not found');
  return agent;
}

export async function createAgent(userId, input) {
  const used = await CustomAgent.countDocuments({ user: userId });
  if (used >= env.MAX_CUSTOM_AGENTS) {
    throw ApiError.badRequest(
      `You can have ${env.MAX_CUSTOM_AGENTS} custom ${
        env.MAX_CUSTOM_AGENTS === 1 ? 'agent' : 'agents'
      }. Delete one to add another.`
    );
  }

  const slug = slugify(input.name);
  if (!slug) throw ApiError.badRequest('Give the agent a name using letters or numbers.');
  if (RESERVED_AGENT_SLUGS.includes(slug)) {
    throw ApiError.badRequest(`"${input.name}" is a built-in name. Pick a different one.`);
  }
  if (await CustomAgent.exists({ user: userId, slug })) {
    throw ApiError.conflict('You already have an agent with that name.');
  }

  return CustomAgent.create({
    user: userId,
    name: input.name.trim(),
    slug,
    description: input.description ?? '',
    prompt: input.prompt ?? '',
    fields: prepareFields(input.fields),
    icon: input.icon ?? 'spark',
    active: input.active ?? true
  });
}

export async function updateAgent(userId, id, input) {
  const agent = await getAgent(userId, id);
  const prevFields = agent.fields.map((f) => ({
    key: f.key,
    label: f.label,
    type: f.type,
    unit: f.unit,
    options: [...(f.options ?? [])]
  }));

  if (input.name && slugify(input.name) !== agent.slug) {
    const slug = slugify(input.name);
    if (!slug) throw ApiError.badRequest('Give the agent a name using letters or numbers.');
    if (RESERVED_AGENT_SLUGS.includes(slug)) {
      throw ApiError.badRequest(`"${input.name}" is a built-in name. Pick a different one.`);
    }
    if (await CustomAgent.exists({ user: userId, slug, _id: { $ne: agent._id } })) {
      throw ApiError.conflict('You already have an agent with that name.');
    }
    agent.name = input.name.trim();
    agent.slug = slug;
  }

  if (input.description !== undefined) agent.description = input.description;
  if (input.prompt !== undefined) agent.prompt = input.prompt;
  if (input.icon !== undefined) agent.icon = input.icon;
  if (input.active !== undefined) agent.active = input.active;

  let migratedEntries = 0;
  // Keeping field keys stable ensures existing entries keep their data even if
  // a label is renamed or converted into a dropdown or date field.
  if (input.fields) {
    const prepared = prepareFields(input.fields, prevFields);
    const renamesByKey = new Map();
    input.fields.forEach((rawField, index) => {
      if (rawField.optionRenames && typeof rawField.optionRenames === 'object') {
        const key = prepared[index]?.key;
        if (key) {
          const map = new Map(
            Object.entries(rawField.optionRenames)
              .map(([from, to]) => [String(from).trim().toLowerCase(), String(to).trim()])
              .filter(([from, to]) => from && to)
          );
          if (map.size) renamesByKey.set(key, map);
        }
      }
    });
    agent.fields = prepared;
    await agent.save();
    migratedEntries = await migrateEntriesForFieldChanges(userId, agent, prevFields, renamesByKey);
  } else {
    await agent.save();
  }

  return { agent, migratedEntries };
}

export async function deleteAgent(userId, id) {
  const agent = await getAgent(userId, id);
  await CustomEntry.deleteMany({ user: userId, agent: agent._id });
  await agent.deleteOne();
  return agent;
}

/**
 * Keeps only the fields this agent declared, and forces each one to its
 * declared type. Anything the model invented is dropped here.
 *
 * When `strict` is true (manual forms and MCP), invalid dates or unknown
 * dropdown options raise a clear 400 error unless `preserveValues` holds the
 * exact legacy value already stored on that entry.
 */
export function coerceValues(agent, raw = {}, { strict = false, preserveValues = null } = {}) {
  const values = {};

  for (const field of agent.fields) {
    const incoming = raw[field.key] ?? raw[field.label] ?? raw[field.label?.toLowerCase()];
    if (incoming === undefined || incoming === null || incoming === '') continue;

    if (field.type === 'number') {
      const n = Number(String(incoming).replace(/[^0-9.-]/g, ''));
      if (Number.isFinite(n)) values[field.key] = n;
      else if (strict) throw ApiError.badRequest(`"${field.label}" must be a number.`);
    } else if (field.type === 'date') {
      const normalised = normaliseDateValue(incoming);
      if (normalised) {
        values[field.key] = normalised;
      } else if (preserveValues && preserveValues[field.key] === incoming) {
        values[field.key] = String(incoming).slice(0, 200);
      } else if (strict) {
        throw ApiError.badRequest(`"${field.label}" must be a valid date (YYYY-MM-DD).`);
      }
    } else if (field.type === 'select') {
      const matched = matchSelectOption(field.options ?? [], incoming);
      if (matched) {
        values[field.key] = matched;
      } else if (preserveValues && String(preserveValues[field.key] ?? '') === String(incoming)) {
        values[field.key] = String(incoming).slice(0, 200);
      } else if (strict) {
        throw ApiError.badRequest(
          `"${field.label}" must be one of: ${(field.options ?? []).join(', ')}.`
        );
      }
    } else {
      values[field.key] = String(incoming).trim().slice(0, 200);
    }
  }

  return values;
}

export function createEntry(userId, agent, input, { source = 'manual', agentRun = null } = {}) {
  return CustomEntry.create({
    user: userId,
    agent: agent._id,
    title: input.title,
    values: coerceValues(agent, input.values, { strict: source === 'manual' }),
    note: input.note ?? '',
    date: input.date ?? new Date(),
    source,
    agentRun
  });
}

export function createEntries(userId, agent, inputs, options) {
  return Promise.all(inputs.map((input) => createEntry(userId, agent, input, options)));
}

const mapToPlain = (values) => {
  if (!values) return {};
  if (values instanceof Map) return Object.fromEntries(values.entries());
  return { ...values };
};

export async function listEntries(
  userId,
  agentId,
  { range = 'month', limit = 50, offset = 0, search = '', fieldFilters = null } = {}
) {
  const { from, to } = resolveRange(range);
  const filter = { user: userId, agent: agentId, date: { $gte: from, $lte: to } };
  const cleanSearch = String(search ?? '').trim().toLowerCase();
  const filterEntries = Object.entries(fieldFilters ?? {}).filter(
    ([k, v]) => k && v !== undefined && v !== null && String(v).trim() !== ''
  );

  if (!cleanSearch && !filterEntries.length) {
    const [items, total] = await Promise.all([
      CustomEntry.find(filter).sort({ date: -1, createdAt: -1, _id: -1 }).skip(offset).limit(limit).lean(),
      CustomEntry.countDocuments(filter)
    ]);
    return { items, total };
  }

  const all = await CustomEntry.find(filter)
    .sort({ date: -1, createdAt: -1, _id: -1 })
    .lean();
  const tokens = cleanSearch ? cleanSearch.split(/\s+/).filter(Boolean) : [];

  const matched = all.filter((entry) => {
    const vals = mapToPlain(entry.values);
    for (const [key, expected] of filterEntries) {
      const actual = vals[key];
      if (actual === undefined || actual === null || actual === '') return false;
      if (looseFold(actual) !== looseFold(expected)) return false;
    }
    if (tokens.length) {
      const haystack = [entry.title, entry.note, ...Object.values(vals)]
        .filter((v) => v !== undefined && v !== null)
        .map((v) => String(v).toLowerCase())
        .join(' ');
      if (!tokens.every((token) => haystack.includes(token))) return false;
    }
    return true;
  });

  return {
    items: matched.slice(offset, offset + limit),
    total: matched.length
  };
}

export async function deleteEntry(userId, id) {
  const deleted = await CustomEntry.findOneAndDelete({ _id: id, user: userId });
  if (!deleted) throw ApiError.notFound('Entry not found');
  return deleted;
}

export async function updateEntry(userId, id, input) {
  const entry = await CustomEntry.findOne({ _id: id, user: userId });
  if (!entry) throw ApiError.notFound('Entry not found');

  const agent = await CustomAgent.findOne({ _id: entry.agent, user: userId });
  if (!agent) throw ApiError.notFound('Agent not found');

  if (input.title !== undefined) entry.title = input.title;
  if (input.note !== undefined) entry.note = input.note;
  if (input.date !== undefined) entry.date = input.date;

  if (input.values !== undefined) {
    const existing = mapToPlain(entry.values);
    let nextRaw = input.values;
    if (input.mergeValues) {
      nextRaw = { ...existing };
      for (const [key, value] of Object.entries(input.values)) {
        if (value === null || value === '') delete nextRaw[key];
        else nextRaw[key] = value;
      }
    }
    entry.values = coerceValues(agent, nextRaw, { strict: true, preserveValues: existing });
  }

  await entry.save();
  return entry;
}

/**
 * Totals and averages for every numeric stat, counts per option for every
 * dropdown field, plus a daily series so the page can draw a chart without
 * knowing what the agent tracks.
 */
export async function summariseEntries(userId, agent, range = 'month') {
  const { from, to, label } = resolveRange(range);
  const match = { user: toObjectId(userId), agent: toObjectId(agent._id), date: { $gte: from, $lte: to } };

  const numericFields = agent.fields.filter((f) => f.type === 'number');
  const selectFields = agent.fields.filter((f) => f.type === 'select');

  const entries = await CustomEntry.find(match).lean();
  const count = entries.length;

  const numSums = Object.fromEntries(numericFields.map((f) => [f.key, 0]));
  const dayMap = new Map();
  const selectMaps = new Map(
    selectFields.map((f) => [f.key, new Map((f.options ?? []).map((opt) => [opt, 0]))])
  );

  for (const entry of entries) {
    const vals = mapToPlain(entry.values);
    const dayKey = toDateKey(entry.date);
    const bucket = dayMap.get(dayKey) ?? {
      date: dayKey,
      count: 0,
      ...Object.fromEntries(numericFields.map((f) => [f.key, 0]))
    };
    bucket.count += 1;

    for (const field of numericFields) {
      const val = vals[field.key];
      if (typeof val === 'number' && Number.isFinite(val)) {
        numSums[field.key] += val;
        bucket[field.key] += val;
      }
    }

    for (const field of selectFields) {
      const val = vals[field.key];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        const map = selectMaps.get(field.key);
        const key = String(val);
        map.set(key, (map.get(key) ?? 0) + 1);
      }
    }

    dayMap.set(dayKey, bucket);
  }

  const totals = numericFields.map((field) => {
    const total = numSums[field.key] ?? 0;
    return {
      key: field.key,
      label: field.label,
      unit: field.unit,
      total: round(total),
      average: count ? round(total / count) : 0
    };
  });

  const breakdowns = selectFields.map((field) => {
    const map = selectMaps.get(field.key);
    const counts = [...map.entries()]
      .map(([value, n]) => ({ value, count: n }))
      .sort((a, b) => b.count - a.count);
    return { key: field.key, label: field.label, counts };
  });

  const byDay = [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));

  return {
    range: label,
    from,
    to,
    count,
    totals,
    breakdowns,
    byDay
  };
}

const round = (n) => Math.round(n * 100) / 100;
