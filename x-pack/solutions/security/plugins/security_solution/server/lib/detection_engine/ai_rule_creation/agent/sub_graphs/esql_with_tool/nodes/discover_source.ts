/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { z } from '@kbn/zod/v4';
import type { ElasticsearchClient } from '@kbn/core/server';
import type { ScopedModel } from '@kbn/agent-builder-server';
import { groupSources, type SourceGroup } from './group_sources';

const SHORTLIST_SIZE = 3;
const MAX_FIELDS = 300;
const MAX_SOURCES = 1000;

interface DiscoverSourceParams {
  nlQuery: string;
  esClient: ElasticsearchClient;
  model: ScopedModel;
}

const describeFields = async (esClient: ElasticsearchClient, group: SourceGroup) => {
  const { fields } = await esClient.fieldCaps({
    index: group.target,
    fields: '*',
    include_empty_fields: false,
    ignore_unavailable: true,
    allow_no_indices: true,
  });
  // Object parents like `okta` only repeat their children, so leave them out.
  const names = Object.entries(fields)
    .filter(([field, types]) => !field.startsWith('_') && !('object' in types))
    .map(([field]) => field)
    .sort();
  const more = names.length > MAX_FIELDS ? ` (and ${names.length - MAX_FIELDS} more)` : '';
  return `- ${group.label}\n  fields: ${names.slice(0, MAX_FIELDS).join(', ') || 'none'}${more}`;
};

// Over the limit, keep the sources whose names contain words from the request. This is a guess,
// so it always comes with a warning.
const narrowSources = async (
  nlQuery: string,
  groups: SourceGroup[],
  model: ScopedModel
): Promise<{ candidates: SourceGroup[]; warnings: string[] }> => {
  if (groups.length <= MAX_SOURCES) {
    return { candidates: groups, warnings: [] };
  }
  const { words } = await model.chatModel
    .withStructuredOutput(
      z.object({ words: z.array(z.string()).describe('1 to 3 short lowercase words') }),
      { name: 'source_name_words' }
    )
    .invoke([
      [
        'system',
        'Give 1 to 3 short lowercase words likely to appear in the name of the index or data stream that holds the data for this detection rule request, such as a vendor, product or log type.',
      ],
      ['human', nlQuery],
    ]);
  const cleanWords = words.map((word) => word.toLowerCase().trim()).filter(Boolean);
  const matches = groups.filter(({ label }) => cleanWords.some((word) => label.includes(word)));
  const missed = 'so the right data may have been missed.';
  return matches.length > 0
    ? {
        candidates: matches.slice(0, MAX_SOURCES),
        warnings: [
          `There are more than ${MAX_SOURCES} sources, so only those with "${cleanWords.join('", "')}" in their name were checked, ${missed}`,
        ],
      }
    : {
        candidates: groups.slice(0, MAX_SOURCES),
        warnings: [
          `There are more than ${MAX_SOURCES} sources, so only the first ${MAX_SOURCES} were checked, ${missed}`,
        ],
      };
};

/**
 * Finds the one source on any cluster that holds the data for the request, or none.
 * The model shortlists sources by name, then picks one after seeing which fields hold data.
 */
export const discoverSource = async ({
  nlQuery,
  esClient,
  model,
}: DiscoverSourceParams): Promise<{ picked?: SourceGroup; warnings: string[] }> => {
  const resolved = await esClient.indices.resolveIndex({
    name: '*,*:*',
    expand_wildcards: 'open',
    ignore_unavailable: true,
  });
  const { candidates, warnings } = await narrowSources(nlQuery, groupSources(resolved), model);
  const groups = new Map(candidates.map((group) => [group.label, group]));
  if (groups.size === 0) {
    return { warnings };
  }

  const list = [...groups.values()]
    .map(({ label, clusters }) => `- ${label}\n  clusters: ${clusters.join(', ')}`)
    .join('\n');
  const { sources } = await model.chatModel
    .withStructuredOutput(
      z.object({
        sources: z
          .array(z.string())
          .describe(`Up to ${SHORTLIST_SIZE} source names exactly as listed, most likely first`),
      }),
      { name: 'shortlist_sources' }
    )
    .invoke([
      [
        'system',
        `List up to ${SHORTLIST_SIZE} sources that might hold the data for this detection rule request, most likely first. Use names exactly as listed. Return an empty list if none could.`,
      ],
      ['human', `## Request\n\n"${nlQuery}"\n\n## Sources\n\n${list}`],
    ]);
  const shortlist = [...new Set(sources.map((label) => label.trim()))]
    .map((label) => groups.get(label))
    .filter((group): group is SourceGroup => group !== undefined)
    .slice(0, SHORTLIST_SIZE);
  if (shortlist.length === 0) {
    return { warnings };
  }

  // A source whose fields can't be read (e.g. no privilege) is left out, not the whole draft.
  const settled = await Promise.allSettled(
    shortlist.map((group) => describeFields(esClient, group))
  );
  const described = settled.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : []
  );
  // If none can be read, fail so the draft is retried, rather than report no data.
  if (described.length === 0) {
    throw (settled[0] as PromiseRejectedResult).reason;
  }
  const { source } = await model.chatModel
    .withStructuredOutput(
      z.object({
        source: z
          .string()
          .describe(
            'The source name exactly as listed, or an empty string if none holds this data'
          ),
      }),
      { name: 'select_source' }
    )
    .invoke([
      [
        'system',
        `Pick the one source whose fields can answer this detection rule request. Only pick a source that holds this kind of data. If none does, answer with an empty string. Do not pick the closest match.`,
      ],
      ['human', `## Request\n\n"${nlQuery}"\n\n## Sources\n\n${described.join('\n')}`],
    ]);

  return { picked: shortlist.find(({ label }) => label === source.trim()), warnings };
};
