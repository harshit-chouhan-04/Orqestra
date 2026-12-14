/** React Query keys for the consumer app. */
export const queryKeys = {
  auth: {
    session: ["auth", "session"] as const,
    signInOptions: ["auth", "sign-in-options"] as const,
  },
  workspace: ["workspace"] as const,
  workspaces: (userId: string) => ["workspaces", userId] as const,
  team: {
    members: (companyId: string) => ["team", companyId, "members"] as const,
    invite: (token: string) => ["team", "invite", token] as const,
  },
  credits: {
    summary: (companyId: string) => ["credits", companyId, "summary"] as const,
    ledger: (companyId: string) => ["credits", companyId, "ledger"] as const,
    modelKey: (companyId: string) => ["credits", companyId, "model-key"] as const,
    packs: (companyId: string) => ["credits", companyId, "packs"] as const,
    order: (companyId: string, orderId: string) => ["credits", companyId, "order", orderId] as const,
  },
  chat: {
    status: (companyId: string) => ["chat", companyId, "status"] as const,
    list: (companyId: string) => ["chat", companyId, "list"] as const,
    detail: (companyId: string, id: string) => ["chat", companyId, "detail", id] as const,
  },
  problemReports: (companyId: string) => ["problem-reports", companyId] as const,
  apps: {
    list: (companyId: string) => ["apps", companyId, "list"] as const,
  },
  automations: {
    list: (companyId: string) => ["automations", companyId, "list"] as const,
    detail: (companyId: string, id: string) => ["automations", companyId, "detail", id] as const,
  },
  instance: {
    experimentalSettings: ["instance", "experimental-settings"] as const,
  },
  agents: {
    list: (companyId: string) => ["agents", companyId] as const,
  },
  interactions: {
    list: (issueId: string) => ["interactions", issueId] as const,
  },
  missions: {
    list: (companyId: string) => ["missions", companyId] as const,
    /** One list query (M4); under `list`, so invalidating the list refreshes every page. */
    page: (companyId: string, query: Record<string, unknown>) => ["missions", companyId, "list", query] as const,
    detail: (companyId: string, id: string) => ["missions", companyId, "detail", id] as const,
    settings: (companyId: string) => ["missions", companyId, "settings"] as const,
    drafts: (companyId: string) => ["missions", companyId, "drafts"] as const,
    document: (companyId: string, issueId: string, key: string) => ["missions", companyId, "document", issueId, key] as const,
    deliverables: (companyId: string, projectId: string) => ["missions", companyId, "deliverables", projectId] as const,
  },
  projects: {
    summaries: (companyId: string) => ["projects", companyId, "summaries"] as const,
  },
};
