export const VM_STATUSES = [
  'unknown',
  'starting',
  'running',
  'stopping',
  'stopped',
  'unhealthy',
  'missing',
  'error',
] as const;

export type VmStatus = (typeof VM_STATUSES)[number];

export const VM_HEALTH_STATES = ['unknown', 'ok', 'failed', 'stopped', 'missing'] as const;

export type VmHealthState = (typeof VM_HEALTH_STATES)[number];

export interface VmInstance {
  id: string;
  provider: string;
  vmName: string;
  status: VmStatus;
  ipAddress: string | null;
  sshUser: string | null;
  workspaceRoot: string | null;
  healthState: VmHealthState;
  lastStartedAt: string | null;
  lastStoppedAt: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}
