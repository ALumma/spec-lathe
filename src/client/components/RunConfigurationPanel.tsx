import { useEffect, useState } from 'react';
import type { RunStatus } from '../../shared/status';
import {
  filterTopologyForSlots,
  topologySlotsForCounts,
  type CommunicationEdge,
} from '../../shared/topology';
import type {
  AgentTemplateSummary,
  RoleInferenceSnapshot,
  RunConfigurationState,
} from '../../shared/types';
import { RosterBuilder } from './RosterBuilder';
import { TopologyEditor } from './TopologyEditor';

interface RunConfigurationPanelProps {
  runStatus: RunStatus;
  configuration: RunConfigurationState;
  templates: AgentTemplateSummary[];
  busy: boolean;
  onSave: (
    agentCounts: Record<string, number>,
    communicationTopology: CommunicationEdge[],
  ) => Promise<void> | void;
}

function formatInferenceRole(role: RoleInferenceSnapshot): string {
  const model = role.model
    ? `${role.model}${role.modelSource === 'discovered' ? ' (auto-discovered)' : ''}`
    : 'auto (unresolved)';
  return `${model} · ${role.baseUrl} · timeout ${role.timeoutMs}ms · max ${role.maxTokens} tokens`;
}

export function RunConfigurationPanel({
  runStatus,
  configuration,
  templates,
  busy,
  onSave,
}: RunConfigurationPanelProps) {
  const stagedSignature = JSON.stringify(configuration.agentCounts);
  const topologySignature = JSON.stringify(configuration.communicationTopology);
  const [counts, setCounts] = useState<Record<string, number>>(() => ({
    ...configuration.agentCounts,
  }));
  const [topology, setTopology] = useState<CommunicationEdge[]>(() => [
    ...configuration.communicationTopology,
  ]);

  useEffect(() => {
    setCounts({ ...configuration.agentCounts });
    setTopology([...configuration.communicationTopology]);
    // Reset the form when a new applied/staged configuration arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configuration.version, stagedSignature, topologySignature]);

  const configurable = templates.filter((template) => template.role !== 'planner');
  const stagedCountsChanged = configurable.some(
    (template) => (counts[template.key] ?? 0) !== (configuration.agentCounts[template.key] ?? 0),
  );
  const stagedTopologyChanged = JSON.stringify(topology) !== topologySignature;
  const pendingCounts = configurable.some(
    (template) =>
      (configuration.agentCounts[template.key] ?? 0) !==
      (configuration.appliedAgentCounts[template.key] ?? 0),
  );
  const pendingTopology =
    JSON.stringify(configuration.communicationTopology) !==
    JSON.stringify(configuration.appliedCommunicationTopology);
  const pendingTemplates = templates.filter(
    (template) => configuration.templateHashes[template.key] !== template.hash,
  );
  const hasPendingChanges =
    stagedCountsChanged ||
    stagedTopologyChanged ||
    pendingCounts ||
    pendingTopology ||
    pendingTemplates.length > 0;

  const handleCountChange = (key: string, count: number) => {
    const nextCounts = { ...counts, [key]: count };
    setCounts(nextCounts);
    const slots = topologySlotsForCounts(templates, nextCounts);
    setTopology((current) => {
      const filtered = filterTopologyForSlots(current, slots);
      return filtered.length === current.length ? current : filtered;
    });
  };

  return (
    <section className="panel run-configuration" aria-labelledby="run-configuration-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Configuration</p>
          <h2 id="run-configuration-title">Run configuration</h2>
        </div>
        <span className="count">v{configuration.version}</span>
      </div>
      {configuration.canEdit ? (
        <>
          <p className="muted">
            {runStatus === 'stopped'
              ? 'Edit the roster while the run is stopped. Changes are recorded as a new configuration version when the run resumes.'
              : 'Edit the roster before planning starts. Changes are recorded as a new configuration version when the run starts.'}
          </p>
          <p className="fine-print">
            Existing agent identities and histories are preserved for unchanged template slots.
            Removed instances are retired; new instances receive new identities.
          </p>
          {pendingTemplates.length > 0 ? (
            <p className="notice notice--info">
              Template changes pending for{' '}
              {pendingTemplates.map((template) => template.key).join(', ')}. They will be applied
              when the run {runStatus === 'stopped' ? 'resumes' : 'starts'}.
            </p>
          ) : null}
          {hasPendingChanges ? (
            <p className="fine-print">
              Pending configuration changes will be recorded as v{configuration.version + 1} on{' '}
              {runStatus === 'stopped' ? 'resume' : 'start'}.
            </p>
          ) : (
            <p className="fine-print">No pending configuration changes.</p>
          )}

          <RosterBuilder
            templates={templates}
            counts={counts}
            onChange={handleCountChange}
            disabled={busy}
          />

          <TopologyEditor
            templates={templates}
            counts={counts}
            edges={topology}
            disabled={busy}
            onChange={setTopology}
          />

          <div className="run-configuration__actions">
            <button
              className="button button--primary"
              type="button"
              onClick={() => void onSave(counts, topology)}
              disabled={busy || (!stagedCountsChanged && !stagedTopologyChanged)}
            >
              {busy ? 'Saving…' : 'Save configuration'}
            </button>
            <span className="fine-print">
              Saved roster changes are applied and versioned when the run{' '}
              {runStatus === 'stopped' ? 'resumes' : 'starts'}.
            </span>
          </div>
        </>
      ) : (
        <>
          <p className="muted">
            Configuration is frozen while the run is {runStatus}. Version history remains available
            for inspection; stop the run to edit the roster.
          </p>
          <RosterBuilder
            templates={templates}
            counts={configuration.appliedAgentCounts}
            onChange={() => undefined}
            disabled
          />
          <TopologyEditor
            templates={templates}
            counts={configuration.appliedAgentCounts}
            edges={configuration.appliedCommunicationTopology}
            onChange={() => undefined}
            disabled
          />
        </>
      )}

      {configuration.versions.length > 0 ? (
        <details className="observability-details" open>
          <summary>Configuration versions ({configuration.versions.length})</summary>
          <ol className="observability-list">
            {[...configuration.versions].reverse().map((version) => (
              <li key={version.version}>
                <div className="task-board__title">
                  <strong>v{version.version}</strong>
                  <span className="count">{version.reason}</span>
                </div>
                <p className="fine-print">
                  {new Date(version.createdAt).toLocaleString()} ·{' '}
                  {Object.entries(version.agentCounts)
                    .map(([key, count]) => `${key}: ${count}`)
                    .join(', ') || 'no configurable agents'}
                </p>
                <p className="fine-print">
                  Communication edges: {version.communicationTopology.length}
                </p>
                {version.inference ? (
                  <div className="fine-print">
                    <p>Planner: {formatInferenceRole(version.inference.planner)}</p>
                    <p>Worker: {formatInferenceRole(version.inference.worker)}</p>
                  </div>
                ) : null}
                {version.environment &&
                (version.environment.variables.length > 0 ||
                  version.environment.secrets.length > 0) ? (
                  <p className="fine-print">
                    Environment variables: {version.environment.variables.join(', ') || 'none'} ·
                    Secrets: {version.environment.secrets.join(', ') || 'none'}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </section>
  );
}
