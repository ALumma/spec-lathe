import type { AgentTemplateSummary } from '../../shared/types';

interface RosterBuilderProps {
  templates: AgentTemplateSummary[];
  counts: Record<string, number>;
  onChange: (key: string, count: number) => void;
  disabled?: boolean;
}

export function RosterBuilder({
  templates,
  counts,
  onChange,
  disabled = false,
}: RosterBuilderProps) {
  const planner = templates.find((template) => template.role === 'planner');
  const configurable = templates.filter((template) => template.role !== 'planner');
  const total = 1 + configurable.reduce((sum, template) => sum + (counts[template.key] ?? 0), 0);

  return (
    <section className="roster-builder" aria-labelledby="roster-builder-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Run setup</p>
          <h2 id="roster-builder-title">Agent roster</h2>
        </div>
        <span className={total > 8 ? 'count count--danger' : 'count'}>{total}/8 agents</span>
      </div>

      <p className="muted">
        The planner is mandatory and fixed. Configure the supporting roster below. These choices are
        snapshotted when the run is created.
      </p>

      <div className="roster-list">
        {planner ? (
          <div className="roster-row roster-row--locked">
            <div>
              <strong>{planner.name}</strong>
              <span className="roster-row__meta">planner · locked</span>
            </div>
            <span className="count">1</span>
          </div>
        ) : null}

        {configurable.map((template) => (
          <label className="roster-row" key={template.key}>
            <div>
              <strong>{template.name}</strong>
              <span className="roster-row__meta">
                {template.role}
                {template.locked ? ' · locked' : ''}
              </span>
            </div>
            <input
              aria-label={`${template.name} instances`}
              type="number"
              min={0}
              max={8}
              step={1}
              value={counts[template.key] ?? 0}
              disabled={disabled || template.locked}
              onChange={(event) => {
                const next = Number(event.target.value);
                onChange(template.key, Number.isFinite(next) ? Math.max(0, Math.min(8, next)) : 0);
              }}
            />
          </label>
        ))}
      </div>

      {total > 8 ? (
        <p className="form-message form-message--error" role="alert">
          The roster exceeds the eight-agent limit.
        </p>
      ) : null}
    </section>
  );
}
