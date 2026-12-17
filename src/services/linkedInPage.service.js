// HR-REC-POST — the company's LinkedIn page, connected once by an admin of
// that page, so HR can publish a requisition's prepared post (caption + image)
// to it in one click. Until the LinkedIn app's keys are set, "configured" is
// false and HR keeps posting by hand (Copy, Open LinkedIn, paste the link).
import { randomBytes, timingSafeEqual } from "node:crypto";
import prisma from "../lib/prisma.js";
import logger from "../lib/logger.js";
import { decryptString, encryptString } from "../lib/crypto.js";
import * as api from "../lib/linkedInApi.js";
import { mcpCtx } from "../mcp/context.js";
import { scopedData, scopedWhere } from "../lib/tenancy.js";
import { damParent, downloadDocument } from "./damMcp.client.js";
import { actorName, linkedInDraftOf, recordPosting } from "./jobPostings.service.js";

const fail = (message, status = 409) => Object.assign(new Error(message), { status });
const STATE_TTL_MS = 10 * 60_000;
const LINKEDIN_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif"]);

const load = (tenantId) => prisma.linkedInConnection.findFirst({ where: scopedWhere(tenantId, {}) });
const employeeIdOf = (employeeId) => (Number.isInteger(Number(employeeId)) && Number(employeeId) > 0 ? Number(employeeId) : null);
const currentUser = () => {
  const user = mcpCtx.getStore()?.user;
  return user?.userId != null ? { userId: user.userId, email: user.email } : null;
};

async function save(tenantId, row, data) {
  if (row) return prisma.linkedInConnection.update({ where: { id: row.id }, data });
  return prisma.linkedInConnection.create({ data: scopedData(tenantId, data) });
}

const NOT_CONNECTED = {
  connected: false,
  page: null,
  pages: [],
  expiresAt: null,
  expired: false,
  connectedByName: null,
  connectedAt: null,
};

/** What HR sees about the LinkedIn page connection. Never includes tokens. */
export function statusOf(row, { env = process.env, now = new Date() } = {}) {
  const { configured } = api.linkedInSettings(env);
  if (!row?.accessTokenEnc) return { configured, ...NOT_CONNECTED };
  const refreshable = row.refreshTokenEnc && (!row.refreshExpiresAt || row.refreshExpiresAt > now);
  return {
    configured,
    connected: true,
    page: row.organizationUrn ? { urn: row.organizationUrn, name: row.organizationName } : null,
    // While the account runs several pages, HR picks the one to post to.
    pages: row.organizationUrn ? [] : Array.isArray(row.organizations) ? row.organizations : [],
    expiresAt: row.expiresAt,
    expired: Boolean(row.expiresAt && row.expiresAt <= now && !refreshable),
    connectedByName: row.connectedByName,
    connectedAt: row.connectedAt,
  };
}

export async function getStatus({ tenantId, env }) {
  return statusOf(await load(tenantId), { env });
}

/** Starts connecting: returns LinkedIn's sign-in page, which comes back to the ERP with a code. */
export async function startConnect({ tenantId, employeeId = null, env }) {
  const settings = api.linkedInSettings(env);
  if (!settings.configured) {
    throw fail(
      "The LinkedIn app is not set up yet. Add LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET and LINKEDIN_REDIRECT_URI to the HR service.",
      409,
    );
  }
  const state = randomBytes(24).toString("base64url");
  await save(tenantId, await load(tenantId), {
    pendingState: state,
    pendingStateAt: new Date(),
    pendingById: employeeIdOf(employeeId),
  });
  return { authorizeUrl: api.authorizeUrl(settings, state) };
}

const sameState = (a, b) => {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};

/** LinkedIn sent HR back with a code: swap it for tokens and find the pages they administer. */
export async function finishConnect({ tenantId, code, state, employeeId = null, env, fetchImpl }) {
  const settings = api.linkedInSettings(env);
  if (!settings.configured) throw fail("The LinkedIn app is not set up yet.", 409);
  const row = await load(tenantId);
  const fresh = row?.pendingStateAt && Date.now() - new Date(row.pendingStateAt).getTime() < STATE_TTL_MS;
  if (!row || !sameState(row.pendingState, state) || !fresh) {
    throw fail("This LinkedIn sign-in is out of date or was not started here. Start connecting again.", 400);
  }
  // The sign-in can be used once, whatever happens next.
  await save(tenantId, row, { pendingState: null, pendingStateAt: null });

  const tokens = await api.exchangeToken(settings, { code: String(code || "") }, fetchImpl);
  const pages = await api.adminPages(settings, tokens.accessToken, fetchImpl);
  if (!pages.length) {
    throw fail("This LinkedIn account is not an admin of any company page. Sign in with an account that administers the page.", 403);
  }
  const one = pages.length === 1 ? pages[0] : null;
  const saved = await save(tenantId, row, {
    accessTokenEnc: encryptString(tokens.accessToken),
    refreshTokenEnc: tokens.refreshToken ? encryptString(tokens.refreshToken) : null,
    expiresAt: tokens.expiresAt,
    refreshExpiresAt: tokens.refreshExpiresAt,
    scopes: tokens.scopes,
    organizationUrn: one?.urn ?? null,
    organizationName: one?.name ?? null,
    organizations: one ? null : pages,
    connectedById: employeeIdOf(employeeId),
    connectedByName: await actorName(employeeId, tenantId),
    connectedAt: new Date(),
  });
  logger.info({ tenantId, pages: pages.length }, "hr: LinkedIn page connected");
  return statusOf(saved, { env });
}

/** HR picks which of the account's pages to post to. */
export async function choosePage({ tenantId, organizationUrn, env }) {
  const row = await load(tenantId);
  if (!row?.accessTokenEnc) throw fail("Connect the LinkedIn page first.", 409);
  const pages = Array.isArray(row.organizations) ? row.organizations : [];
  const page = pages.find((p) => p.urn === organizationUrn) || (row.organizationUrn === organizationUrn ? { urn: row.organizationUrn, name: row.organizationName } : null);
  if (!page) throw fail("That page is not one this LinkedIn account administers.", 422);
  return statusOf(await save(tenantId, row, { organizationUrn: page.urn, organizationName: page.name, organizations: null }), { env });
}

/** Forgets the connection and its tokens. (Access can also be removed in LinkedIn's settings.) */
export async function disconnect({ tenantId, env }) {
  const row = await load(tenantId);
  if (row) {
    await save(tenantId, row, {
      accessTokenEnc: null,
      refreshTokenEnc: null,
      expiresAt: null,
      refreshExpiresAt: null,
      scopes: null,
      organizationUrn: null,
      organizationName: null,
      organizations: null,
      connectedById: null,
      connectedByName: null,
      connectedAt: null,
      pendingState: null,
      pendingStateAt: null,
    });
  }
  return statusOf(null, { env });
}

/** A usable access token, refreshed when LinkedIn gave a refresh token. */
async function accessToken(tenantId, row, settings, fetchImpl) {
  const soon = Date.now() + 60_000;
  if (!row.expiresAt || new Date(row.expiresAt).getTime() > soon) return decryptString(row.accessTokenEnc);
  const refreshable = row.refreshTokenEnc && (!row.refreshExpiresAt || new Date(row.refreshExpiresAt).getTime() > soon);
  if (!refreshable) throw fail("The LinkedIn connection has expired. Connect the page again.", 401);
  const tokens = await api.exchangeToken(settings, { refreshToken: decryptString(row.refreshTokenEnc) }, fetchImpl);
  await save(tenantId, row, {
    accessTokenEnc: encryptString(tokens.accessToken),
    refreshTokenEnc: tokens.refreshToken ? encryptString(tokens.refreshToken) : row.refreshTokenEnc,
    expiresAt: tokens.expiresAt,
    refreshExpiresAt: tokens.refreshExpiresAt ?? row.refreshExpiresAt,
  });
  return tokens.accessToken;
}

const publishing = new Set(); // one publish at a time per requisition (double clicks)

/**
 * Publishes the requisition's prepared LinkedIn post (caption + optional image)
 * to the connected page, and records it like a hand-recorded post.
 */
export async function publish({ tenantId, requisitionId, employeeId = null, env, fetchImpl, deps = {} }) {
  const settings = api.linkedInSettings(env);
  if (!settings.configured) throw fail("The LinkedIn app is not set up yet.", 409);
  const row = await load(tenantId);
  if (!row?.accessTokenEnc) throw fail("Connect the company's LinkedIn page first.", 409);
  if (!row.organizationUrn) throw fail("Choose which LinkedIn page to post to first.", 409);

  const requisition = await prisma.jobRequisition.findFirst({
    where: scopedWhere(tenantId, { id: Number(requisitionId) }),
    select: { id: true, title: true, status: true, linkedInPost: true },
  });
  if (!requisition) throw fail("Requisition not found", 404);
  if (requisition.status !== "POSTED") throw fail("Post the requisition before sharing it on LinkedIn", 409);
  const draft = linkedInDraftOf(requisition);
  const caption = String(draft?.caption || "").trim();
  if (!caption) throw fail("Write the LinkedIn caption first.", 422);
  if (draft?.image?.mimeType && !LINKEDIN_IMAGE_TYPES.has(draft.image.mimeType)) {
    throw fail("LinkedIn takes PNG, JPG or GIF images. Replace the image, or remove it.", 422);
  }

  const key = `${tenantId}:${requisition.id}`;
  if (publishing.has(key)) throw fail("This post is already being published.", 409);
  publishing.add(key);
  try {
    const token = await accessToken(tenantId, row, settings, fetchImpl);
    let imageUrn = null;
    if (draft?.image?.mediaId) {
      const download = deps.downloadDocument ?? downloadDocument;
      const file = await download({
        tenantId,
        user: currentUser(),
        parent: damParent.requisition(requisition.id),
        assetId: draft.image.mediaId,
      }).catch((err) => {
        throw fail(err?.message || "The image could not be read from the asset library.", 502);
      });
      const type = file.mimeType || draft.image.mimeType;
      if (!LINKEDIN_IMAGE_TYPES.has(type)) throw fail("LinkedIn takes PNG, JPG or GIF images. Replace the image, or remove it.", 422);
      imageUrn = await api.uploadImage(settings, token, { owner: row.organizationUrn, buffer: file.buffer, mimeType: type }, fetchImpl);
    }
    const link = caption.match(/https?:\/\/\S+/)?.[0] ?? null;
    const post = await api.createPost(
      settings,
      token,
      {
        author: row.organizationUrn,
        text: caption,
        imageUrn,
        imageAlt: imageUrn ? `We're hiring: ${requisition.title}` : null,
        link,
        linkTitle: `We're hiring: ${requisition.title}`,
      },
      fetchImpl,
    );
    logger.info({ tenantId, requisitionId: requisition.id, post: post.id }, "hr: LinkedIn post published");
    return await recordPosting({ tenantId, requisitionId: requisition.id, channel: "linkedin", url: post.url, externalId: post.id, employeeId });
  } finally {
    publishing.delete(key);
  }
}
