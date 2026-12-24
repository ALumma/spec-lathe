import { useId, useMemo } from 'react';
import type { GraphConnection, RunAgent } from '../../shared/types';
import { AGENT_STATUS_LABELS } from '../../shared/status';

export interface AgentGraphProps {
  agents: RunAgent[];
  connections?: GraphConnection[];
  selectedAgentId?: string | null;
  selectedConnectionKey?: string | null;
  onSelectAgent?: (agentId: string) => void;
  onSelectConnection?: (connection: GraphConnection) => void;
}

interface Point {
  x: number;
  y: number;
}

const WIDTH = 760;
const HEIGHT = 420;
const NODE_RADIUS = 38;

export function connectionKey(connection: Pick<GraphConnection, 'source' | 'target'>): string {
  return `${connection.source}->${connection.target}`;
}

function defaultConnections(agents: RunAgent[]): GraphConnection[] {
  const planner = agents.find((agent) => agent.role === 'planner');
  if (!planner) return [];
  return agents
    .filter((agent) => agent.id !== planner.id)
    .map((agent) => ({ source: planner.id, target: agent.id, active: false, messageCount: 0 }));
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

function edgePath(
  source: Point,
  target: Point,
  curved: boolean,
): { path: string; labelX: number; labelY: number } {
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  const start = {
    x: source.x + ux * (NODE_RADIUS + 4),
    y: source.y + uy * (NODE_RADIUS + 4),
  };
  const end = {
    x: target.x - ux * (NODE_RADIUS + 8),
    y: target.y - uy * (NODE_RADIUS + 8),
  };
  const offset = curved ? 32 : 16;
  const control = {
    x: (source.x + target.x) / 2 + -uy * offset,
    y: (source.y + target.y) / 2 + ux * offset,
  };
  const label = {
    x: (start.x + 2 * control.x + end.x) / 4,
    y: (start.y + 2 * control.y + end.y) / 4,
  };
  return {
    path: `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`,
    labelX: label.x,
    labelY: label.y,
  };
}

export function AgentGraph({
  agents,
  connections,
  selectedAgentId,
  selectedConnectionKey,
  onSelectAgent,
  onSelectConnection,
}: AgentGraphProps) {
  const titleId = useId();
  const markerId = `agent-graph-arrow-${useId().replace(/:/g, '')}`;
  const positions = useMemo(() => layout(agents), [agents]);
  const edges = useMemo(() => connections ?? defaultConnections(agents), [agents, connections]);
  const agentNames = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent.name])),
    [agents],
  );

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
            id={markerId}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" className="agent-graph__arrowhead" />
          </marker>
        </defs>

        {edges.map((edge, index) => {
          const source = positions.get(edge.source);
          const target = positions.get(edge.target);
          if (!source || !target) return null;
          const key = connectionKey(edge);
          const sourceName = agentNames.get(edge.source) ?? edge.source;
          const targetName = agentNames.get(edge.target) ?? edge.target;
          const hasReverse = edges.some(
            (candidate) => candidate.source === edge.target && candidate.target === edge.source,
          );
          const geometry = edgePath(source, target, hasReverse || edges.length > 1);
          const selected = selectedConnectionKey === key;
          const messageCount = edge.messageCount ?? 0;
          const active = edge.active === true || messageCount > 0;
          const labelParts = [
            `Communication edge from ${sourceName} to ${targetName}`,
            active ? 'active' : 'configured',
            `${messageCount} message${messageCount === 1 ? '' : 's'}`,
          ];
          return (
            <g
              key={`${key}-${index}`}
              role="button"
              tabIndex={0}
              aria-label={labelParts.join(', ')}
              aria-pressed={selected}
              data-testid="agent-edge"
              data-active={active ? 'true' : 'false'}
              className={[
                'agent-graph__edge-group',
                active ? 'agent-graph__edge-group--active' : '',
                selected ? 'agent-graph__edge-group--selected' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={() => onSelectConnection?.(edge)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelectConnection?.(edge);
                }
              }}
            >
              <path className="agent-graph__edge-hit" d={geometry.path} />
              <path
                className="agent-graph__edge"
                d={geometry.path}
                markerEnd={`url(#${markerId})`}
              />
              {messageCount > 0 ? (
                <text
                  className="agent-graph__edge-count"
                  x={geometry.labelX}
                  y={geometry.labelY - 6}
                  textAnchor="middle"
                >
                  {messageCount}
                </text>
              ) : null}
            </g>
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
              <circle r={NODE_RADIUS - 3} className="agent-node__circle" />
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
      {edges.length === 0 ? (
        <p className="empty-state agent-graph__empty">
          No communication edges configured. Edit the run configuration to permit agent messages.
        </p>
      ) : (
        <div className="agent-graph__legend" aria-label="Agent graph legend">
          <span>
            <i className="agent-graph__legend-line" aria-hidden="true" /> Configured edge
          </span>
          <span>
            <i
              className="agent-graph__legend-line agent-graph__legend-line--active"
              aria-hidden="true"
            />
            Message activity
          </span>
        </div>
      )}
    </div>
  );
}
