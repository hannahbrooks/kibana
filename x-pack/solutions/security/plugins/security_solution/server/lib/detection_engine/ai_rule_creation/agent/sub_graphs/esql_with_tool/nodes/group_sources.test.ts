/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { estypes } from '@elastic/elasticsearch';
import { groupSources } from './group_sources';

const resolved = ({
  dataStreams = [],
  indices = [],
  aliases = [],
}: {
  dataStreams?: string[];
  indices?: Array<string | { name: string; data_stream: string }>;
  aliases?: Array<{ name: string; indices: string[] }>;
}): estypes.IndicesResolveIndexResponse => ({
  data_streams: dataStreams.map((name) => ({
    name,
    backing_indices: [],
    timestamp_field: '@timestamp',
  })),
  indices: indices.map((index) =>
    typeof index === 'string'
      ? { name: index, attributes: ['open'] }
      : { ...index, attributes: ['open'] }
  ),
  aliases,
});

describe('groupSources', () => {
  it('merges a standard data stream across namespaces and clusters and reads it on every cluster', () => {
    const groups = groupSources(
      resolved({
        dataStreams: [
          'logs-okta.system-default',
          'logs-okta.system-prod',
          'remote_lab:logs-okta.system-default',
        ],
      })
    );

    expect(groups).toEqual([
      {
        label: 'logs-okta.system-*',
        target: 'logs-okta.system-*,*:logs-okta.system-*',
        clusters: ['local', 'remote_lab'],
      },
    ]);
  });

  it('keeps the exact name of other sources and reads them only on the clusters that have them', () => {
    const groups = groupSources(
      resolved({
        dataStreams: ['my-stream'],
        indices: ['remote_a:custom-ccs-events', 'remote_b:custom-ccs-events'],
      })
    );

    expect(groups.map(({ label, target }) => ({ label, target }))).toEqual([
      { label: 'my-stream', target: 'my-stream' },
      {
        label: 'custom-ccs-events',
        target: 'remote_a:custom-ccs-events,remote_b:custom-ccs-events',
      },
    ]);
  });

  it.each([
    ['dates and rollover numbers', ['fw-2026.12.01-000001', 'fw-2026.12.02-000002'], 'fw-*'],
    ['dashed dates', ['firewall-2026-12-01', 'firewall-2026-12-02'], 'firewall-*'],
  ])('merges indices that differ only by %s', (_, indices, label) => {
    const groups = groupSources(resolved({ indices }));

    expect(groups).toEqual([expect.objectContaining({ label, target: label })]);
  });

  it('skips data stream backing indices and hidden sources', () => {
    const groups = groupSources(
      resolved({
        dataStreams: ['logs-okta.system-default', '.alerts-security.alerts-default'],
        indices: [
          {
            name: '.ds-logs-okta.system-default-2026.12.01-000001',
            data_stream: 'logs-okta.system-default',
          },
          'remote_lab:.internal.alerts-security.alerts-default-000001',
        ],
      })
    );

    expect(groups.map(({ label }) => label)).toEqual(['logs-okta.system-*']);
  });
});
