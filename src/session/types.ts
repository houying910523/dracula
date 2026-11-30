export type Session = {
  id: number;
  endpointId: number;
  codexThreadId: string | null;
  projectName: string;
  cwd: string;
  state: 'ready' | 'unavailable';
  createdAt: number;
};
