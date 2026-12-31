/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { estypes } from '@elastic/elasticsearch';

export interface SourceGroup {
  /** What the model sees, e.g. `logs-okta.system-*` or `custom-events`. */
  label: string;
  /** What the rule reads, e.g. `logs-okta.system-*,*:logs-okta.system-*`. */
  target: string;
  clusters: string[];
}

// type-dataset-namespace, where dataset and namespace have no hyphens.
const STANDARD_DATA_STREAM = /^(logs|metrics|traces|synthetics|profiling)-[^-]+-[^-]+$/;

// A date and/or rollover number at the end: -2026.12.01, -2026.12, -2026-12-01, -000001.
const DATE_OR_ROLLOVER = /(-\d{4}[.-]\d{2}([.-]\d{2})?)?(-\d{6})?$/;

// Standard data streams are read on every cluster: a cluster without a copy is not an error.
const toLabel = (base: string, isDataStream: boolean) => {
  if (isDataStream && STANDARD_DATA_STREAM.test(base)) {
    return { label: base.replace(/-[^-]+$/, '-*'), everyCluster: true };
  }
  const stripped = base.replace(DATE_OR_ROLLOVER, '');
  return { label: stripped && stripped !== base ? `${stripped}-*` : base, everyCluster: false };
};

/** Groups every source `_resolve/index` returned into one entry per dataset, across clusters. */
export const groupSources = (resolved: estypes.IndicesResolveIndexResponse): SourceGroup[] => {
  const sources = [
    ...resolved.data_streams.map(({ name }) => ({ name, isDataStream: true })),
    // Data stream backing indices are listed as indices too; the data stream covers them.
    ...resolved.indices
      .filter((index) => !index.data_stream)
      .map(({ name }) => ({ name, isDataStream: false })),
    ...resolved.aliases.map(({ name }) => ({ name, isDataStream: false })),
  ];

  const groups = new Map<string, { everyCluster: boolean; clusters: Set<string> }>();
  for (const { name, isDataStream } of sources) {
    const [cluster, base] = name.includes(':') ? name.split(':') : ['local', name];
    if (!base.startsWith('.')) {
      const { label, everyCluster } = toLabel(base, isDataStream);
      const group = groups.get(label) ?? { everyCluster, clusters: new Set<string>() };
      group.clusters.add(cluster);
      groups.set(label, group);
    }
  }

  return [...groups].map(([label, { everyCluster, clusters }]) => ({
    label,
    target: everyCluster
      ? `${label},*:${label}`
      : [...clusters]
          .map((cluster) => (cluster === 'local' ? label : `${cluster}:${label}`))
          .join(','),
    clusters: [...clusters],
  }));
};
