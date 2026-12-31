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
const MAX_FIELDS = 100;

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
  const names = Object.keys(fields)
    .filter((field) => !field.startsWith('_'))
    .sort();
  const more = names.length > MAX_FIELDS ? ` (and ${names.length - MAX_FIELDS} more)` : '';
  return `- ${group.label}\n  fields: ${names.slice(0, MAX_FIELDS).join(', ') || 'none'}${more}`;
};

/**
 * Finds the one source on any cluster that holds the data for the request, or none.
 * The model shortlists sources by name, then picks one after seeing which fields hold data.
 */
export const discoverSource = async ({
  nlQuery,
  esClient,
  model,
}: DiscoverSourceParams): Promise<SourceGroup | undefined> => {
  const resolved = await esClient.indices.resolveIndex({
    name: '*,*:*',
    expand_wildcards: 'open',
    ignore_unavailable: true,
  });
  const groups = new Map(groupSources(resolved).map((group) => [group.label, group]));
  if (groups.size === 0) {
    return undefined;
  }

  const list = [...groups.values()]
    .map(({ label, clusters }) => `- ${label} (on: ${clusters.join(', ')})`)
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
  const shortlist = sources
    .map((label) => groups.get(label.trim()))
    .filter((group): group is SourceGroup => group !== undefined)
    .slice(0, SHORTLIST_SIZE);
  if (shortlist.length === 0) {
    return undefined;
  }

  const described = await Promise.all(shortlist.map((group) => describeFields(esClient, group)));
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

  return shortlist.find(({ label }) => label === source.trim());
};
