// gate.mjs の型（試験から読むため）。
export type Job = {
  name: string;
  status: string;
  conclusion: string | null;
  completed_at: string | null;
  html_url?: string;
  steps?: { name: string; conclusion: string | null }[];
};
export type Decision = { state: 'wait' } | { state: 'pass' | 'fail'; by: string; url?: string };
export function decide(jobs: Job[], target: string, mode?: 'first' | 'any'): Decision;
