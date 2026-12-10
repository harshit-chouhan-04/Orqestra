import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  companies,
  companyMemberships,
  createDb,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  ensurePersonalWorkspaceAfterSignUp,
  personalWorkspaceName,
  personalWorkspaceService,
} from "../services/personal-workspace.js";

describe("personalWorkspaceName", () => {
  it("uses the first name", () => {
    expect(personalWorkspaceName({ name: "Ada Lovelace", email: "ada@example.com" })).toBe("Ada's workspace");
  });

  it("falls back to the email's local part, then to a plain name", () => {
    expect(personalWorkspaceName({ name: "  ", email: "grace.hopper@example.com" })).toBe("grace.hopper's workspace");
    expect(personalWorkspaceName({ name: null, email: null })).toBe("My workspace");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("personalWorkspaceService.ensure", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-personal-workspace-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function ownedCompanies(userId: string) {
    return db.select().from(companies).where(eq(companies.personalOwnerUserId, userId));
  }

  it("creates one workspace the user owns, with grants and an activity entry", async () => {
    const userId = `user-${randomUUID()}`;
    const result = await personalWorkspaceService(db).ensure({ userId, userName: "Ada Lovelace", userEmail: null });

    expect(result).toMatchObject({ created: true, name: "Ada's workspace" });
    const rows = await ownedCompanies(userId);
    expect(rows.map((row) => row.id)).toEqual([result.companyId]);
    expect(rows[0]).toMatchObject({ defaultResponsibleUserId: userId, issuePrefix: result.issuePrefix });

    const memberships = await db.select().from(companyMemberships).where(and(
      eq(companyMemberships.companyId, result.companyId),
      eq(companyMemberships.principalId, userId),
    ));
    expect(memberships).toEqual([expect.objectContaining({ principalType: "user", membershipRole: "owner", status: "active" })]);

    const grants = await db.select().from(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.companyId, result.companyId),
      eq(principalPermissionGrants.principalId, userId),
    ));
    expect(grants.length).toBeGreaterThan(0);

    const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, result.companyId));
    expect(activity.filter((row) => row.action === "company.created")).toEqual([
      expect.objectContaining({ actorType: "user", actorId: userId, entityId: result.companyId }),
    ]);
  });

  it("returns the same workspace on later calls without logging again", async () => {
    const userId = `user-${randomUUID()}`;
    const svc = personalWorkspaceService(db);
    const first = await svc.ensure({ userId, userName: "Grace", userEmail: null });
    const second = await svc.ensure({ userId, userName: "Grace", userEmail: null });

    expect(second).toEqual({ ...first, created: false });
    expect(await ownedCompanies(userId)).toHaveLength(1);
    const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, first.companyId));
    expect(activity.filter((row) => row.action === "company.created")).toHaveLength(1);
  });

  it("creates exactly one workspace when several requests race", async () => {
    const userId = `user-${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => personalWorkspaceService(db).ensure({ userId, userName: "Linus", userEmail: null })),
    );

    expect(new Set(results.map((result) => result.companyId)).size).toBe(1);
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(await ownedCompanies(userId)).toHaveLength(1);
  });

  it("restores a missing owner membership on the next call", async () => {
    const userId = `user-${randomUUID()}`;
    const svc = personalWorkspaceService(db);
    const first = await svc.ensure({ userId, userName: "Margaret", userEmail: null });
    await db.delete(companyMemberships).where(eq(companyMemberships.companyId, first.companyId));

    await svc.ensure({ userId, userName: "Margaret", userEmail: null });

    const memberships = await db.select().from(companyMemberships).where(eq(companyMemberships.companyId, first.companyId));
    expect(memberships).toEqual([expect.objectContaining({ principalId: userId, membershipRole: "owner", status: "active" })]);
  });
});

describe("ensurePersonalWorkspaceAfterSignUp", () => {
  const user = { id: "user-1", name: "Ada", email: "ada@example.com" };

  it("does nothing while personal workspaces are off", async () => {
    const ensure = vi.fn();
    await ensurePersonalWorkspaceAfterSignUp(user, { mode: async () => "none", ensure, onError: vi.fn() });
    expect(ensure).not.toHaveBeenCalled();
  });

  it("creates the workspace when they are on", async () => {
    const ensure = vi.fn(async () => undefined);
    await ensurePersonalWorkspaceAfterSignUp(user, { mode: async () => "personal", ensure, onError: vi.fn() });
    expect(ensure).toHaveBeenCalledWith({ userId: "user-1", userName: "Ada", userEmail: "ada@example.com" });
  });

  it("reports a failure instead of failing the sign-up", async () => {
    const failure = new Error("database is down");
    const onError = vi.fn();
    await expect(ensurePersonalWorkspaceAfterSignUp(user, {
      mode: async () => "personal",
      ensure: async () => { throw failure; },
      onError,
    })).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(failure, "user-1");
  });
});
