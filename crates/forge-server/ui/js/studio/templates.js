// @ts-check
/** Workflow templates (real engine definitions; fields marked by validation must be filled in). */

/** @type {{ id: string, title: string, description: string, icon: string, def: any }[]} */
export const TEMPLATES = [
  { id: 'failed-tasks', title: 'Alert on failed commands', icon: 'alertCircle', description: 'Notify when any command or task finishes unsuccessfully.',
    def: { name: 'Alert on failed commands', trigger: { type: 'event', pattern: 'task.finished' }, conditions: [{ path: 'event.payload.status', op: 'ne', value: 'succeeded' }],
      steps: [{ name: 'alert', action: { type: 'notify', title: 'Command {{event.payload.status}}', message: '{{event.payload.label}}', level: 'error' }, idempotent: true }] } },
  { id: 'nightly-tests', title: 'Nightly tests with failure branch', icon: 'split', description: 'Run a project task every night; notify only if it failed (conditional branch).',
    def: { name: 'Nightly tests', trigger: { type: 'cron', expr: '0 2 * * *' }, on_interrupt: 'resume',
      steps: [
        { name: 'tests', action: { type: 'project_task', project_id: null, task_id: '' }, retry: { max_attempts: 2, backoff_ms: 5000 }, continue_on_error: true, idempotent: true, timeout_secs: 1800 },
        { name: 'report_failure', when: { path: 'steps.tests.ok', op: 'eq', value: false }, action: { type: 'notify', title: 'Nightly tests failed', message: '{{steps.tests.error}}', level: 'error' } }] } },
  { id: 'git-report', title: 'Git fetch & status report', icon: 'git', description: 'Fetch all remotes with retries, then summarize the working tree.',
    def: { name: 'Git fetch & status', trigger: { type: 'manual' }, on_interrupt: 'resume',
      steps: [
        { name: 'fetch', action: { type: 'exec', program: 'git', args: ['fetch', '--all', '--prune'], cwd: '' }, retry: { max_attempts: 3, backoff_ms: 1000, multiplier: 2 }, timeout_secs: 120, idempotent: true },
        { name: 'status', action: { type: 'exec', program: 'git', args: ['status', '--short', '--branch'], cwd: '' }, idempotent: true },
        { name: 'report', action: { type: 'notify', title: 'Repository status', message: '{{steps.status.output}}' } }] } },
  { id: 'hourly-scan', title: 'Hourly workspace scan', icon: 'refresh', description: 'Keep project metadata fresh by rescanning every hour.',
    def: { name: 'Hourly workspace scan', trigger: { type: 'cron', expr: '0 * * * *' }, steps: [{ name: 'scan', action: { type: 'scan' }, idempotent: true }] } },
  { id: 'new-projects', title: 'Announce new projects', icon: 'projects', description: 'Notify when a scan discovers a project.',
    def: { name: 'Announce new projects', trigger: { type: 'event', pattern: 'project.discovered' }, steps: [{ name: 'notify', action: { type: 'notify', title: 'New project: {{event.payload.name}}', message: '{{event.payload.path}}' }, idempotent: true }] } },
  { id: 'cpu-alert', title: 'React to CPU anomalies', icon: 'cpu', description: 'When sustained high CPU is detected, raise a warning.',
    def: { name: 'CPU anomaly alert', trigger: { type: 'event', pattern: 'system.anomaly' }, conditions: [{ path: 'event.payload.kind', op: 'eq', value: 'cpu.high' }],
      steps: [{ name: 'alert', action: { type: 'notify', title: 'High CPU', message: '{{event.payload.message}}', level: 'warning' } }] } },
];
