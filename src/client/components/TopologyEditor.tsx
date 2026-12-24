import { useMemo, useState } from 'react';
import {
  canonicalizeCommunicationTopology,
  topologySlotsForCounts,
  type CommunicationEdge,
  type TopologySlot,
} from '../../shared/topology';
import type { AgentTemplateSummary } from '../../shared/types';

interface TopologyEditorProps {
  templates: AgentTemplateSummary[];
  counts: Record<string, number>;
  edges: CommunicationEdge[];
  disabled?: boolean;
  onChange: (edges: CommunicationEdge[]) => void;
}

function slotLabel(slot: TopologySlot): string {
  return `${slot.name} (${slot.role})`;
}

export function TopologyEditor({
  templates,
  counts,
  edges,
  disabled = false,
  onChange,
}: TopologyEditorProps) {
  const slots = useMemo(() => topologySlotsForCounts(templates, counts), [templates, counts]);
  const slotByKey = useMemo(() => new Map(slots.map((slot) => [slot.slot, slot])), [slots]);
  const [requestedSource, setRequestedSource] = useState('');
  const [requestedTarget, setRequestedTarget] = useState('');

  const sourceSlot = slots.some((slot) => slot.slot === requestedSource)
    ? requestedSource
    : (slots[0]?.slot ?? '');
  const targetSlot =
    slots.some((slot) => slot.slot === requestedTarget) && requestedTarget !== sourceSlot
      ? requestedTarget
      : (slots.find((slot) => slot.slot !== sourceSlot)?.slot ?? sourceSlot);
  const alreadyConfigured = edges.some(
    (edge) => edge.source === sourceSlot && edge.target === targetSlot,
  );
  const canAdd =
    !disabled &&
    sourceSlot !== '' &&
    targetSlot !== '' &&
    sourceSlot !== targetSlot &&
    !alreadyConfigured;

  const labelFor = (slotKey: string): string => {
    const slot = slotByKey.get(slotKey);
    return slot ? slotLabel(slot) : `${slotKey} (not in roster)`;
  };

  return (
    <section className="topology-editor" aria-labelledby="topology-editor-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Collaboration</p>
          <h3 id="topology-editor-title">Communication topology</h3>
        </div>
        <span className="count">
          {edges.length} edge{edges.length === 1 ? '' : 's'}
        </span>
      </div>
      <p className="muted">
        Agents may call <code>agent_message</code> only along configured directed edges. Messages
        that do not follow the topology are rejected.
      </p>
      {!disabled ? (
        <div className="topology-editor__controls">
          <label className="field">
            <span className="field__label">From agent</span>
            <select
              aria-label="From agent"
              value={sourceSlot}
              onChange={(event) => setRequestedSource(event.target.value)}
            >
              {slots.map((slot) => (
                <option key={slot.slot} value={slot.slot}>
                  {slotLabel(slot)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label">To agent</span>
            <select
              aria-label="To agent"
              value={targetSlot}
              disabled={slots.length < 2}
              onChange={(event) => setRequestedTarget(event.target.value)}
            >
              {slots.map((slot) => (
                <option key={slot.slot} value={slot.slot}>
                  {slotLabel(slot)}
                </option>
              ))}
            </select>
          </label>
          <button
            className="button"
            type="button"
            disabled={!canAdd}
            onClick={() =>
              onChange(
                canonicalizeCommunicationTopology([
                  ...edges,
                  { source: sourceSlot, target: targetSlot },
                ]),
              )
            }
          >
            Add connection
          </button>
        </div>
      ) : null}
      {edges.length > 0 ? (
        <ul className="topology-editor__list">
          {edges.map((edge) => (
            <li key={`${edge.source}->${edge.target}`}>
              <span>{`${labelFor(edge.source)} → ${labelFor(edge.target)}`}</span>
              {!disabled ? (
                <button
                  className="button button--ghost"
                  type="button"
                  aria-label={`Remove connection from ${labelFor(edge.source)} to ${labelFor(edge.target)}`}
                  onClick={() =>
                    onChange(
                      edges.filter(
                        (candidate) =>
                          candidate.source !== edge.source || candidate.target !== edge.target,
                      ),
                    )
                  }
                >
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty-state">
          No communication edges configured. Agents cannot send agent-to-agent messages.
        </p>
      )}
    </section>
  );
}
