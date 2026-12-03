import { afterEach, describe, expect, it, vi } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter as authMemoryAdapter } from "better-auth/adapters/memory";
import { organization } from "better-auth/plugins/organization";
import {
  isDuplicateWriteError,
  memberUniqueness,
  organizationOptions,
  personalOrganizationSlug,
  resolvePersonalOrganization,
  type PersonalOrganizationAdapter,
} from "../src/auth";
import {
  approvedClientMetadataUrl,
  fetchClientMetadataResource,
  isAllowedMetadataDocumentUrl,
} from "../src/cimd-fetch";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_CONFIDENTIAL =
  "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client";
const CLAUDE_JWKS = "https://claude.ai/v1/mcp/jwks";
const CHATGPT = "https://chatgpt.com/oauth/client.json";
const CHATGPT_JWKS = "https://chatgpt.com/oauth/jwks.json";
const APPROVED = [CLAUDE, CLAUDE_CONFIDENTIAL, CLAUDE_JWKS, CHATGPT, CHATGPT_JWKS];

type Org = { id: string; slug: string };
type Member = { organizationId: string; userId: string; role: string };

function memoryAdapter(seed?: { orgs?: Org[]; members?: Member[] }): PersonalOrganizationAdapter & {
  orgs: Org[];
  members: Member[];
  createdSlugs: string[];
} {
  const orgs = [...(seed?.orgs ?? [])];
  const members = [...(seed?.members ?? [])];
  const createdSlugs: string[] = [];
  return {
    orgs,
    members,
    createdSlugs,
    async findOrganizationBySlug(slug) {
      return orgs.find((org) => org.slug === slug) ?? null;
    },
    async createOrganization({ organization }) {
      if (orgs.some((org) => org.slug === organization.slug)) {
        throw new Error("UNIQUE constraint failed: organization.slug");
      }
      const created = { id: `org_${orgs.length + 1}`, slug: organization.slug };
      orgs.push(created);
      createdSlugs.push(organization.slug);
      return created;
    },
    async createMember(data) {
      if (
        members.some(
          (member) => member.organizationId === data.organizationId && member.userId === data.userId,
        )
      ) {
        const error = new Error("UNIQUE constraint failed: member.organizationId, member.userId");
        throw error;
      }
      members.push({
        organizationId: data.organizationId,
        userId: data.userId,
        role: data.role,
      });
      return data;
    },
    async deleteOrganization(organizationId) {
      const orgIndex = orgs.findIndex((org) => org.id === organizationId);
      if (orgIndex >= 0) {
        orgs.splice(orgIndex, 1);
      }
      for (let index = members.length - 1; index >= 0; index -= 1) {
        if (members[index]?.organizationId === organizationId) {
          members.splice(index, 1);
        }
      }
      return organizationId;
    },
    async listMembers({ organizationId }) {
      const rows = members.filter((member) => member.organizationId === organizationId);
      return { members: rows, total: rows.length };
    },
  };
}

describe("personal organization", () => {
  it("uses one deterministic slug and ignores other memberships", async () => {
    const first = await personalOrganizationSlug("user_a");
    const second = await personalOrganizationSlug("user_a");
    const other = await personalOrganizationSlug("user_b");
    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(first.startsWith("personal-")).toBe(true);

    const adapter = memoryAdapter({
      orgs: [{ id: "org_other", slug: "some-other-company" }],
      members: [{ organizationId: "org_other", userId: "user_a", role: "admin" }],
    });
    const organizationId = await resolvePersonalOrganization(adapter, "user_a");
    expect(organizationId).not.toBe("org_other");
    expect(adapter.orgs.find((org) => org.id === organizationId)?.slug).toBe(first);
    expect(adapter.createdSlugs).toEqual([first]);
    expect(adapter.members).toContainEqual({
      organizationId,
      userId: "user_a",
      role: "admin",
    });
    expect(adapter.orgs.some((org) => org.slug === "some-other-company")).toBe(true);
  });

  it("reuses the personal organization when this user is already its admin", async () => {
    const slug = await personalOrganizationSlug("user_a");
    const adapter = memoryAdapter({
      orgs: [{ id: "org_personal", slug }],
      members: [{ organizationId: "org_personal", userId: "user_a", role: "admin" }],
    });
    await expect(resolvePersonalOrganization(adapter, "user_a")).resolves.toBe("org_personal");
    expect(adapter.createdSlugs).toEqual([]);
    expect(adapter.members).toHaveLength(1);
  });

  it("adds admin membership when the organization exists but the member row does not yet", async () => {
    const slug = await personalOrganizationSlug("user_a");
    const adapter = memoryAdapter({ orgs: [{ id: "org_personal", slug }] });
    await expect(resolvePersonalOrganization(adapter, "user_a")).resolves.toBe("org_personal");
    expect(adapter.createdSlugs).toEqual([]);
    expect(adapter.members).toEqual([
      { organizationId: "org_personal", userId: "user_a", role: "admin" },
    ]);
  });

  it("recovers a lost create race without minting a second slug", async () => {
    const slug = await personalOrganizationSlug("user_a");
    const adapter = memoryAdapter();
    const originalCreate = adapter.createOrganization.bind(adapter);
    let raced = false;
    adapter.createOrganization = async (data) => {
      if (!raced) {
        raced = true;
        await originalCreate(data);
        throw new Error("UNIQUE constraint failed: organization.slug");
      }
      return originalCreate(data);
    };
    await expect(resolvePersonalOrganization(adapter, "user_a")).resolves.toBe("org_1");
    expect(adapter.orgs.map((org) => org.slug)).toEqual([slug]);
    expect(adapter.members).toEqual([{ organizationId: "org_1", userId: "user_a", role: "admin" }]);
  });

  it("treats a duplicate membership insert as success after the re-read", async () => {
    const slug = await personalOrganizationSlug("user_a");
    const adapter = memoryAdapter({ orgs: [{ id: "org_personal", slug }] });
    adapter.createMember = async () => {
      adapter.members.push({
        organizationId: "org_personal",
        userId: "user_a",
        role: "admin",
      });
      throw new Error("UNIQUE constraint failed: member.organizationId, member.userId", {
        cause: { code: "SQLITE_CONSTRAINT_UNIQUE" },
      });
    };
    await expect(resolvePersonalOrganization(adapter, "user_a")).resolves.toBe("org_personal");
  });

  it("does not treat an unrelated membership failure as a duplicate", async () => {
    const slug = await personalOrganizationSlug("user_a");
    const adapter = memoryAdapter({ orgs: [{ id: "org_personal", slug }] });
    adapter.createMember = async () => {
      throw new Error("D1_ERROR: database is locked");
    };
    await expect(resolvePersonalOrganization(adapter, "user_a")).resolves.toBeUndefined();
    expect(adapter.members).toEqual([]);
    expect(isDuplicateWriteError(new Error("D1_ERROR: database is locked"))).toBe(false);
    expect(isDuplicateWriteError(new Error("UNIQUE constraint failed: member.userId"))).toBe(true);
  });

  it("does not adopt a personal slug that already has another member", async () => {
    const slug = await personalOrganizationSlug("user_a");
    const adapter = memoryAdapter({
      orgs: [{ id: "org_taken", slug }],
      members: [{ organizationId: "org_taken", userId: "user_b", role: "admin" }],
    });
    await expect(resolvePersonalOrganization(adapter, "user_a")).resolves.toBeUndefined();
    expect(adapter.members).toEqual([
      { organizationId: "org_taken", userId: "user_b", role: "admin" },
    ]);
  });
});

describe("public organization creation", () => {
  const origin = "http://127.0.0.1:8787";

  async function signedInUser(email: string) {
    const database: { [table: string]: Array<Record<string, unknown>> } = {
      user: [],
      session: [],
      account: [],
      verification: [],
      organization: [],
      member: [],
      invitation: [],
    };
    const auth = betterAuth({
      baseURL: origin,
      secret: "test-secret-at-least-32-characters-long",
      database: authMemoryAdapter(database),
      emailAndPassword: { enabled: true },
      plugins: [organization(organizationOptions)],
    });
    const signUp = await auth.handler(
      new Request(`${origin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          name: "Attacker",
          email,
          password: "password-is-long-enough",
        }),
      }),
    );
    expect(signUp.status).toBe(200);
    const cookie = signUp.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    expect(cookie).not.toBe("");
    const body = (await signUp.json()) as { user?: { id?: unknown } };
    expect(typeof body.user?.id).toBe("string");
    return { auth, cookie, database, userId: body.user?.id as string };
  }

  it("rejects a signed-in user who asks for someone else's personal slug", async () => {
    const { auth, cookie, database } = await signedInUser("attacker@example.com");
    const victimSlug = await personalOrganizationSlug("user_victim");
    const created = await auth.handler(
      new Request(`${origin}/api/auth/organization/create`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, cookie },
        body: JSON.stringify({ name: "Stolen", slug: victimSlug }),
      }),
    );
    expect(created.status).toBe(403);
    await expect(created.json()).resolves.toMatchObject({
      message: "You are not allowed to create a new organization",
    });
    expect(database.organization?.some((row) => row.slug === victimSlug)).toBe(false);
  });

  it("rejects an admin rename onto another user's personal slug", async () => {
    const { auth, cookie, database, userId } = await signedInUser("admin@example.com");
    const ownSlug = "attacker-org";
    database.organization?.push({
      id: "org_admin",
      name: "Mine",
      slug: ownSlug,
      createdAt: new Date(),
    });
    database.member?.push({
      id: "member_admin",
      organizationId: "org_admin",
      userId,
      role: "admin",
      createdAt: new Date(),
    });
    const victimSlug = await personalOrganizationSlug("user_victim");
    const renamed = await auth.handler(
      new Request(`${origin}/api/auth/organization/update`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, cookie },
        body: JSON.stringify({
          organizationId: "org_admin",
          data: { slug: victimSlug },
        }),
      }),
    );
    expect(renamed.status).toBe(400);
    await expect(renamed.json()).resolves.toMatchObject({
      message: "Organization slug cannot be changed",
    });
    expect(database.organization?.find((row) => row.id === "org_admin")?.slug).toBe(ownSlug);

    const named = await auth.handler(
      new Request(`${origin}/api/auth/organization/update`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, cookie },
        body: JSON.stringify({
          organizationId: "org_admin",
          data: { name: "Renamed" },
        }),
      }),
    );
    expect(named.status).toBe(200);
    expect(database.organization?.find((row) => row.id === "org_admin")).toMatchObject({
      name: "Renamed",
      slug: ownSlug,
    });
  });

  it("still lets the session hook create the caller's personal organization as admin", async () => {
    const adapter = memoryAdapter();
    const organizationId = await resolvePersonalOrganization(adapter, "user_a");
    expect(organizationId).toBeDefined();
    expect(adapter.members).toEqual([
      { organizationId, userId: "user_a", role: "admin" },
    ]);
  });

  it("does not let another user take an existing personal organization", async () => {
    const slug = await personalOrganizationSlug("user_a");
    const adapter = memoryAdapter({
      orgs: [{ id: "org_personal", slug }],
      members: [{ organizationId: "org_personal", userId: "user_a", role: "admin" }],
    });
    const claimed = await resolvePersonalOrganization(adapter, "user_b");
    expect(claimed).not.toBe("org_personal");
    expect(adapter.members).toContainEqual({
      organizationId: "org_personal",
      userId: "user_a",
      role: "admin",
    });
    expect(adapter.members.some((member) => member.userId === "user_b" && member.organizationId === "org_personal")).toBe(
      false,
    );
  });
});

describe("membership uniqueness", () => {
  it("declares one unique composite index on organization and user", () => {
    expect(memberUniqueness.id).toBe("member-uniqueness");
    expect(memberUniqueness.schema.member.fields).toEqual({});
    expect(memberUniqueness.schema.member.indexes).toEqual([
      { fields: ["organizationId", "userId"], unique: true },
    ]);
  });
});

describe("duplicate write errors", () => {
  it("recognizes a D1 unique violation on organization.slug", () => {
    const error = new Error(
      "D1_ERROR: UNIQUE constraint failed: organization.slug: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
    );
    expect(isDuplicateWriteError(error)).toBe(true);
  });

  it("recognizes a D1 unique violation on the membership pair", () => {
    const error = new Error(
      "D1_ERROR: UNIQUE constraint failed: member.organizationId, member.userId: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
    );
    expect(isDuplicateWriteError(error)).toBe(true);
  });

  it("recognizes a unique violation that is only on cause", () => {
    const error = new Error("D1_ERROR: statement failed", {
      cause: {
        message:
          "UNIQUE constraint failed: member.organizationId, member.userId: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
      },
    });
    expect(isDuplicateWriteError(error)).toBe(true);
    expect(isDuplicateWriteError(new Error("unique constraint failed: organization.slug"))).toBe(
      true,
    );
  });

  it("does not treat a NOT NULL constraint failure as a duplicate", () => {
    const error = new Error(
      "D1_ERROR: NOT NULL constraint failed: member.role: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)",
    );
    expect(isDuplicateWriteError(error)).toBe(false);
  });

  it("does not treat a foreign-key constraint failure as a duplicate", () => {
    const error = new Error(
      "D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)",
    );
    expect(isDuplicateWriteError(error)).toBe(false);
  });

  it("does not treat a generic SQLITE_CONSTRAINT as a duplicate", () => {
    expect(isDuplicateWriteError(new Error("SQLITE_CONSTRAINT"))).toBe(false);
    expect(isDuplicateWriteError({ code: "SQLITE_CONSTRAINT" })).toBe(false);
    expect(isDuplicateWriteError({ code: "SQLITE_CONSTRAINT_UNIQUE" })).toBe(false);
    expect(isDuplicateWriteError({ code: 2067 })).toBe(false);
  });
});

describe("CIMD allowlist", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts only the five exact URL strings", () => {
    for (const url of APPROVED) {
      expect(approvedClientMetadataUrl(url)).toBe(url);
    }
    expect(isAllowedMetadataDocumentUrl(CLAUDE)).toBe(true);
    expect(isAllowedMetadataDocumentUrl(CHATGPT)).toBe(true);
    expect(isAllowedMetadataDocumentUrl(CLAUDE_JWKS)).toBe(false);
    for (const rejected of [
      `${CLAUDE}/`,
      `${CLAUDE}?`,
      `${CLAUDE}#`,
      `${CHATGPT_JWKS}/`,
      "https://claude.ai/oauth/other",
      "https://user:pass@claude.ai/oauth/mcp-oauth-client-metadata",
      "https://claude.ai:444/oauth/mcp-oauth-client-metadata",
      "http://claude.ai/oauth/mcp-oauth-client-metadata",
    ]) {
      expect(approvedClientMetadataUrl(rejected)).toBeUndefined();
    }
  });

  it("fetches the approved string and strips redirect locations", async () => {
    const seen: { url?: string; redirect?: string }[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        redirect: init?.redirect,
      });
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/steal" },
        }),
      );
    });

    await expect(fetchClientMetadataResource(`${CLAUDE}/`)).rejects.toThrow(/allowlist/);
    expect(seen).toEqual([]);

    const redirected = await fetchClientMetadataResource(CLAUDE);
    expect(seen).toEqual([{ url: CLAUDE, redirect: "manual" }]);
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("location")).toBeNull();
  });

  it("returns 304 unchanged and hides a 300 Location", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(null, {
          status: 304,
          headers: { ETag: '"abc"' },
        }),
      ),
    );
    const notModified = await fetchClientMetadataResource(CHATGPT_JWKS);
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe('"abc"');

    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(null, {
          status: 300,
          headers: { Location: "https://evil.example/next" },
        }),
      ),
    );
    const multiple = await fetchClientMetadataResource(CHATGPT);
    expect(multiple.status).toBe(300);
    expect(multiple.headers.get("location")).toBeNull();
  });
});
