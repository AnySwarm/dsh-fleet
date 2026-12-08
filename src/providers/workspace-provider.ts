export interface WorkspaceHandle {
  readonly workerId: string
  readonly workspacePath: string
  readonly branch: string
}

export interface WorkspaceProvider {
  readonly name: string
  prepareFleet(fleetId: string, projectRoot: string): Promise<{
    bareRepoPath: string
    baseCommitSha: string
  }>
  createWorkspace(opts: {
    fleetId: string
    workerId: string
    baseRef: string
  }): Promise<WorkspaceHandle>
  destroyWorkspace(fleetId: string, workerId: string): Promise<void>
  disposeFleet(fleetId: string): Promise<void>
}
