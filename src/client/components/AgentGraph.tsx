import { useId, useMemo } from 'react';
import type { GraphConnection, RunAgent } from '../../shared/types';
import { AGENT_STATUS_LABELS } from '../../shared/status';

export interface AgentGraphProps {
  agents: RunAgent[];
  connections?: GraphConnection[];
  selectedAgentId?: string | null;
  onSelectAgent?: (agentId: string) => void;
}

interface Point {
  x: number;
  y: number;
}

const WIDTH = 760;
const HEIGHT = 420;

function defaultConnections(agents: RunAgent[]): GraphConnection[] {
  const planner = agents.find((agent) => agent.role === 'planner');
  if (!planner) return [];
  return agents
    .filter((agent) => agent.id !== planner.id)
    .map((agent) => ({ source: planner.id, target: agent.id }));
}

function layout(agents: RunAgent[]): Map<string, Point> {
  const positions = new Map<string, Point>();
  const planner = agents.find((agent) => agent.role === 'planner');
  const center: Point = { x: WIDTH / 2, y: HEIGHT / 2 };
  const others = agents.filter((agent) => agent.id !== planner?.id);

  if (planner) {
    positions.set(planner.id, center);
  }

  if (others.length === 1) {
    positions.set(others[0]!.id, { x: center.x + 220, y: center.y });
    return positions;
  }

  const radiusX = 250;
  const radiusY = 145;
  others.forEach((agent, index) => {
    const angle = -Math.PI / 2 + (index * Math.PI * 2) / Math.max(others.length, 1);
    positions.set(agent.id, {
      x: center.x + Math.cos(angle) * radiusX,
      y: center.y + Math.sin(angle) * radiusY,
    });
  });

  return positions;
}

function shortLabel(value: string, max = 16): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function AgentGraph({
  agents,
  connections,
  selectedAgentId,
  onSelectAgent,
}: AgentGraphProps) {
  const titleId = useId();
  const positions = useMemo(() => layout(agents), [agents]);
  const edges = useMemo(() => connections ?? defaultConnections(agents), [agents, connections]);

  if (agents.length === 0) {
    return <p className="empty-state">No agents configured for this run.</p>;
  }

  return (
    <div className="agent-graph">
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-labelledby={titleId}
        className="agent-graph__svg"
      >
        <title id={titleId}>Agent roster and communication topology</title>
        <defs>
          <marker
            id="spec-lathe-arrow"
            viewBox="0 0 10 10"
            refX="30"
            refY="5"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" className="agent-graph__arrowhead" />
          </marker>
        </defs>

        {edges.map((edge) => {
          const source = positions.get(edge.source);
          const target = positions.get(edge.target);
          if (!source || !target) return null;
          return (
            <line
              key={`${edge.source}-${edge.target}`}
              data-testid="agent-edge"
              className="agent-graph__edge"
              x1={source.x}
              y1={source.y}
              x2={target.x}
              y2={target.y}
              markerEnd="url(#spec-lathe-arrow)"
            />
          );
        })}

        {agents.map((agent) => {
          const point = positions.get(agent.id);
          if (!point) return null;
          const selected = selectedAgentId === agent.id;
          return (
            <g
              key={agent.id}
              role="button"
              tabIndex={0}
              aria-label={`${agent.name}, ${agent.role}, ${AGENT_STATUS_LABELS[agent.status]}`}
              aria-pressed={selected}
              className={[
                'agent-node',
                `agent-node--${agent.status}`,
                selected ? 'agent-node--selected' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              transform={`translate(${point.x}, ${point.y})`}
              onClick={() => onSelectAgent?.(agent.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelectAgent?.(agent.id);
                }
              }}
            >
              <circle r={35} className="agent-node__circle" />
              <text className="agent-node__role" textAnchor="middle" y={4}>
                {agent.role}
              </text>
              <text className="agent-node__name" textAnchor="middle" y={56}>
                {shortLabel(agent.name)}
              </text>
              <circle cx={27} cy={-27} r={8} className="agent-node__status-dot" />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
