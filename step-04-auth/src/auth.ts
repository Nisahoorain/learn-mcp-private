import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import {
  getOrgAdapter,
  organization,
  type OrganizationOptions,
} from "better-auth/plugins/organization";
import { fetchClientMetadataResource, isAllowedMetadataDocumentUrl } from "./cimd-fetch";

/**
 * Personal organizations are created by the session hook, not by public
 * organization endpoints. Creation is refused for a signed-in caller.
 * 1.7.29 has no flag that disables only slug changes, so the update hook
 * rejects a slug in the public payload and still allows the other fields.
 * A direct adapter write does not run these endpoint gates.
 */
export const organizationOptions = {
  creatorRole: "admin",
  allowUserToCreateOrganization: false,
  organizationHooks: {
    beforeUpdateOrganization: async ({ organization: update }) => {
      if (typeof update.slug === "string") {
        throw new APIError("BAD_REQUEST", {
          message: "Organization slug cannot be changed",
        });
      }
    },
  },
} satisfies OrganizationOptions;

const PERSONAL_ADMIN_ROLE = "admin";

type AuthEnv = Env & {
  DB: D1Database;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
};

type OrganizationRecord = { id?: unknown } | null;

type MembershipRecord = { userId?: unknown; role?: unknown };

/**
 * The adapter methods this step uses. The installed organization adapter has
 * no unique membership constraint, so a second insert may succeed or, once a
 * unique index exists, throw. Callers re-read after either outcome.
 */
export type PersonalOrganizationAdapter = {
  findOrganizationBySlug: (slug: string) => Promise<OrganizationRecord>;
  createOrganization: (data: {
    organization: { name: string; slug: string; createdAt: Date };
  }) => Promise<{ id?: unknown }>;
  createMember: (data: {
    organizationId: string;
    userId: string;
    role: string;
    createdAt: Date;
  }) => Promise<unknown>;
  deleteOrganization: (organizationId: string) => Promise<unknown>;
  listMembers: (data: {
    organizationId: string;
    limit?: number;
    filter?: { field: string; value: string };
  }) => Promise<{ members: MembershipRecord[]; total: number }>;
};

function authBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("BETTER_AUTH_URL must be an absolute URL.");
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1" ||
    url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("BETTER_AUTH_URL must be https, or http on a loopback host.");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error("BETTER_AUTH_URL must not include credentials, a query, or a fragment.");
  }
  if (url.pathname !== "" && url.pathname !== "/") {
    throw new Error("BETTER_AUTH_URL must be the origin, without a path.");
  }
  return url.origin;
}

/**
 * One slug per user id. A hash avoids truncating two different ids onto the
 * same slug and then treating that shared organization as personal.
 */
export async function personalOrganizationSlug(userId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(userId));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `personal-${hex}`;
}

function recordId(value: { id?: unknown } | null | undefined): string | undefined {
  const id = value?.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * A D1 or SQLite unique-constraint failure. The message must say
 * "UNIQUE constraint failed", including when that text is only on `cause`.
 * A generic SQLITE_CONSTRAINT, a foreign key, or a NOT NULL failure is not
 * a duplicate, so the caller fails closed.
 */
export function isDuplicateWriteError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current != null && depth < 6; depth += 1) {
    if (typeof current === "string") {
      return current.toLowerCase().includes("unique constraint failed");
    }
    if (typeof current !== "object") {
      return false;
    }
    const record = current as { message?: unknown; cause?: unknown };
    if (
      typeof record.message === "string" &&
      record.message.toLowerCase().includes("unique constraint failed")
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

/**
 * One membership row per organization and user. The organization plugin's
 * schema option cannot carry a composite index, so schema generation reads
 * this plugin. The unique slug stays on the organization plugin.
 */
export const memberUniqueness = {
  id: "member-uniqueness",
  schema: {
    member: {
      fields: {},
      indexes: [
        {
          fields: ["organizationId", "userId"] as const,
          unique: true,
        },
      ],
    },
  },
};

type MembershipState = "admin" | "none" | "foreign" | "ambiguous";

/**
 * Reads every membership of the personal organization. "admin" means every
 * stored row is this user's admin membership. Another person's row is foreign
 * and must not be adopted. A partial page cannot be verified.
 */
async function personalMembershipState(
  adapter: PersonalOrganizationAdapter,
  organizationId: string,
  userId: string,
): Promise<MembershipState> {
  const listed = await adapter.listMembers({ organizationId, limit: 100 });
  if (!Array.isArray(listed.members) || listed.total !== listed.members.length) {
    return "ambiguous";
  }
  if (listed.members.length === 0) {
    return "none";
  }
  const onlyThisAdmin = listed.members.every(
    (member) => member.userId === userId && member.role === PERSONAL_ADMIN_ROLE,
  );
  return onlyThisAdmin ? "admin" : "foreign";
}

/**
 * Returns the personal organization id for this user, or undefined when the
 * session must not be stored. The slug is deterministic. A concurrent request
 * that creates the organization first is recovered only when this user can be
 * verified as its admin and nobody else is a member.
 */
export async function resolvePersonalOrganization(
  adapter: PersonalOrganizationAdapter,
  userId: string,
): Promise<string | undefined> {
  const slug = await personalOrganizationSlug(userId);
  let createdOrganizationId: string | undefined;
  try {
    let organizationId = recordId(await adapter.findOrganizationBySlug(slug));
    if (organizationId === undefined) {
      try {
        organizationId = recordId(
          await adapter.createOrganization({
            organization: { name: "Personal", slug, createdAt: new Date() },
          }),
        );
        createdOrganizationId = organizationId;
      } catch (error) {
        if (!isDuplicateWriteError(error)) {
          return undefined;
        }
        organizationId = recordId(await adapter.findOrganizationBySlug(slug));
      }
    }
    if (organizationId === undefined) {
      return undefined;
    }

    const existing = await personalMembershipState(adapter, organizationId, userId);
    if (existing === "admin") {
      return organizationId;
    }
    if (existing !== "none") {
      if (createdOrganizationId !== undefined) {
        await adapter.deleteOrganization(createdOrganizationId).catch(() => undefined);
      }
      return undefined;
    }

    try {
      await adapter.createMember({
        organizationId,
        userId,
        role: PERSONAL_ADMIN_ROLE,
        createdAt: new Date(),
      });
    } catch (error) {
      // A duplicate insert is recovered only when the re-read shows this
      // user's admin membership. Any other write error is fatal.
      if (!isDuplicateWriteError(error)) {
        if (createdOrganizationId !== undefined) {
          await adapter.deleteOrganization(createdOrganizationId).catch(() => undefined);
        }
        return undefined;
      }
    }

    const verified = await personalMembershipState(adapter, organizationId, userId);
    if (verified === "admin") {
      return organizationId;
    }
    if (createdOrganizationId !== undefined) {
      await adapter.deleteOrganization(createdOrganizationId).catch(() => undefined);
    }
    return undefined;
  } catch {
    if (createdOrganizationId !== undefined) {
      await adapter.deleteOrganization(createdOrganizationId).catch(() => undefined);
    }
    return undefined;
  }
}

function activeOrganizationId(session: Record<string, unknown>): string | undefined {
  const value = session["activeOrganizationId"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Builds a Better Auth instance for one request. The caller passes that
 * request's bindings. Nothing here is kept for the next request.
 */
export function createAuth(env: AuthEnv) {
  const secret = env.BETTER_AUTH_SECRET.trim();
  if (secret.length === 0) {
    throw new Error("BETTER_AUTH_SECRET is empty.");
  }
  const baseURL = authBaseUrl(env.BETTER_AUTH_URL);
  const resource = `${baseURL}/mcp`;

  return betterAuth({
    baseURL,
    secret,
    database: env.DB,
    disabledPaths: ["/token"],
    databaseHooks: {
      session: {
        create: {
          before: async (session, context) => {
            // A missing request context has no adapter. Returning false
            // stops the session insert.
            try {
              if (context == null) {
                return false;
              }
              const adapter = getOrgAdapter(context.context, organizationOptions);
              const organizationId = await resolvePersonalOrganization(adapter, session.userId);
              if (organizationId === undefined) {
                return false;
              }
              return { data: { ...session, activeOrganizationId: organizationId } };
            } catch {
              return false;
            }
          },
        },
      },
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      organization(organizationOptions),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource,
        // page is required by the option type. shouldRedirect stays false,
        // so the sign-in flow does not stop on that page.
        postLogin: {
          page: "/consent",
          shouldRedirect: () => false,
          consentReferenceId: ({ session }) => {
            const orgId = activeOrganizationId(session);
            if (orgId === undefined) {
              throw new Error("The session has no active organization.");
            }
            return orgId;
          },
        },
        customAccessTokenClaims: ({ referenceId }) =>
          typeof referenceId === "string" && referenceId.length > 0 ? { org_id: referenceId } : {},
      }),
      cimd({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource,
        isMetadataDocumentUrlAllowed: (clientIdUrl) => isAllowedMetadataDocumentUrl(clientIdUrl),
      }),
      memberUniqueness,
    ],
  });
}
