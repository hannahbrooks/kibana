/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import type { ScopedModel } from '@kbn/agent-builder-server';
import { discoverSource } from './discover_source';

const createEsClient = () =>
  ({
    indices: {
      resolveIndex: jest.fn().mockResolvedValue({
        data_streams: [
          { name: 'logs-okta.system-default' },
          { name: 'remote_lab:logs-okta.system-default' },
          { name: 'remote_lab:logs-aws.cloudtrail-default' },
        ],
        indices: [],
        aliases: [],
      }),
    },
    fieldCaps: jest.fn().mockResolvedValue({ fields: { 'okta.outcome.result': {} } }),
  }) as unknown as ElasticsearchClient;

// The first model call returns the shortlist, the second the pick.
const createModel = (shortlist: string[], pick: string) => {
  const invoke = jest
    .fn()
    .mockResolvedValueOnce({ sources: shortlist })
    .mockResolvedValueOnce({ source: pick });
  return {
    chatModel: { withStructuredOutput: () => ({ invoke }) },
  } as unknown as ScopedModel;
};

describe('discoverSource', () => {
  it('picks a shortlisted source after checking its fields', async () => {
    const esClient = createEsClient();

    const picked = await discoverSource({
      nlQuery: 'repeated failed Okta sign-ins',
      esClient,
      model: createModel(['logs-okta.system-*', 'logs-aws.cloudtrail-*'], 'logs-okta.system-*'),
    });

    expect(esClient.fieldCaps).toHaveBeenCalledWith(
      expect.objectContaining({ index: 'logs-okta.system-*,*:logs-okta.system-*' })
    );
    expect(picked?.target).toBe('logs-okta.system-*,*:logs-okta.system-*');
  });

  it('returns nothing when no shortlisted source holds the data', async () => {
    const picked = await discoverSource({
      nlQuery: 'kubectl exec into a pod',
      esClient: createEsClient(),
      model: createModel(['logs-aws.cloudtrail-*'], ''),
    });

    expect(picked).toBeUndefined();
  });
});
