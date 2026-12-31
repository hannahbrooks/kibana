/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import type { ScopedModel } from '@kbn/agent-builder-server';
import { discoverSource } from './discover_source';

const createEsClient = (
  indices: string[] = [],
  dataStreams = [
    'logs-okta.system-default',
    'remote_lab:logs-okta.system-default',
    'remote_lab:logs-aws.cloudtrail-default',
  ]
) =>
  ({
    indices: {
      resolveIndex: jest.fn().mockResolvedValue({
        data_streams: dataStreams.map((name) => ({ name })),
        indices: indices.map((name) => ({ name })),
        aliases: [],
      }),
    },
    fieldCaps: jest.fn().mockResolvedValue({ fields: { 'okta.outcome.result': {} } }),
  }) as unknown as ElasticsearchClient;

// Each model call returns the next response.
const createModel = (...responses: object[]) => {
  const invoke = jest.fn();
  responses.forEach((response) => invoke.mockResolvedValueOnce(response));
  return { chatModel: { withStructuredOutput: () => ({ invoke }) } } as unknown as ScopedModel;
};
const shortlistThenPick = (shortlist: string[], pick: string) =>
  createModel({ sources: shortlist }, { source: pick });

describe('discoverSource', () => {
  it('picks a shortlisted source after checking its fields', async () => {
    const esClient = createEsClient();

    const picked = await discoverSource({
      nlQuery: 'repeated failed Okta sign-ins',
      esClient,
      model: shortlistThenPick(
        ['logs-okta.system-*', 'logs-aws.cloudtrail-*'],
        'logs-okta.system-*'
      ),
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
      model: shortlistThenPick(['logs-aws.cloudtrail-*'], ''),
    });

    expect(picked).toBeUndefined();
  });

  it('over the source limit, only lists sources named with words from the request', async () => {
    const filler = Array.from({ length: 1000 }, (_, i) => `app-${i}`);
    const model = createModel(
      { words: ['okta'] },
      { sources: ['logs-okta.system-*'] },
      { source: 'logs-okta.system-*' }
    );

    const picked = await discoverSource({
      nlQuery: 'repeated failed Okta sign-ins',
      esClient: createEsClient(filler),
      model,
    });

    const invoke = model.chatModel.withStructuredOutput({}).invoke as jest.Mock;
    const shortlistPrompt = JSON.stringify(invoke.mock.calls[1]);
    expect(shortlistPrompt).toContain('logs-okta.system-*');
    expect(shortlistPrompt).not.toContain('app-0');
    expect(picked?.label).toBe('logs-okta.system-*');
  });

  it('leaves out a shortlisted source whose fields cannot be read', async () => {
    const esClient = createEsClient();
    (esClient.fieldCaps as jest.Mock)
      .mockRejectedValueOnce(new Error('no privilege'))
      .mockResolvedValueOnce({ fields: { 'okta.outcome.result': { keyword: {} } } });

    const picked = await discoverSource({
      nlQuery: 'repeated failed Okta sign-ins',
      esClient,
      model: shortlistThenPick(
        ['logs-aws.cloudtrail-*', 'logs-okta.system-*'],
        'logs-okta.system-*'
      ),
    });

    expect(picked?.label).toBe('logs-okta.system-*');
  });
});
