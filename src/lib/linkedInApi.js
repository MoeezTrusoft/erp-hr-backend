// HR-REC-POST — LinkedIn's API for posting to a company page (Community
// Management API). Needs a LinkedIn app with that product approved; its keys
// come from the environment:
//
//   LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET  the app's keys (HR adds them)
//   LINKEDIN_REDIRECT_URI   the ERP page LinkedIn returns to after sign-in; it must
//                           be listed in the app (…/hr/linkedin/connected)
//   LINKEDIN_SCOPES         default "w_organization_social r_organization_admin"
//   LINKEDIN_API_VERSION    LinkedIn's monthly API version, YYYYMM (default below)
//
// Only this file talks to LinkedIn. fetchImpl is injectable for tests.
/* global fetch, AbortSignal, URLSearchParams -- Node 18+ built-ins */

export const DEFAULT_SCOPES = "w_organization_social r_organization_admin";
export const DEFAULT_API_VERSION = "202610";
const AUTH = "https://www.linkedin.com/oauth/v2";
const API = "https://api.linkedin.com/rest";
const TIMEOUT_MS = 20_000;

export class LinkedInError extends Error {
  constructor(message, { status = 502, code, linkedInStatus } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.linkedInStatus = linkedInStatus;
  }
}

export function linkedInSettings(env = process.env) {
  const clientId = String(env.LINKEDIN_CLIENT_ID || "").trim();
  const clientSecret = String(env.LINKEDIN_CLIENT_SECRET || "").trim();
  const redirectUri = String(env.LINKEDIN_REDIRECT_URI || "").trim();
  return {
    configured: Boolean(clientId && clientSecret && redirectUri),
    clientId,
    clientSecret,
    redirectUri,
    scopes: String(env.LINKEDIN_SCOPES || DEFAULT_SCOPES).trim().split(/[\s,]+/).filter(Boolean),
    version: /^\d{6}$/.test(String(env.LINKEDIN_API_VERSION || "")) ? env.LINKEDIN_API_VERSION : DEFAULT_API_VERSION,
  };
}

/** The LinkedIn sign-in page HR is sent to. */
export function authorizeUrl(settings, state) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: settings.clientId,
    redirect_uri: settings.redirectUri,
    state,
    scope: settings.scopes.join(" "),
  });
  return `${AUTH}/authorization?${q}`;
}

// LinkedIn's errors as something HR can act on.
function explain(status, body) {
  const said = body?.message || body?.error_description || body?.error || "";
  if (status === 401) return new LinkedInError("The LinkedIn connection has expired. Connect the page again.", { status: 401, code: "EXPIRED", linkedInStatus: status });
  if (status === 403)
    return new LinkedInError(
      "LinkedIn refused: the connected account must be an admin of the page, and the app needs Community Management API access.",
      { status: 403, code: "FORBIDDEN", linkedInStatus: status },
    );
  if (status === 429) return new LinkedInError("LinkedIn's posting limit was reached. Try again later.", { status: 429, code: "RATE_LIMIT", linkedInStatus: status });
  if (status === 426 || /version/i.test(said))
    return new LinkedInError("LinkedIn no longer accepts this API version. Update LINKEDIN_API_VERSION.", { status: 502, code: "VERSION", linkedInStatus: status });
  return new LinkedInError(`LinkedIn could not do that${said ? `: ${String(said).slice(0, 200)}` : ""}.`, { status: 502, linkedInStatus: status });
}

async function send(fetchImpl, url, init) {
  let res;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new LinkedInError(`LinkedIn could not be reached (${err.message}).`, { status: 502 });
  }
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { message: text.slice(0, 200) };
  }
  if (!res.ok) throw explain(res.status, body);
  return { res, body };
}

const apiHeaders = (settings, accessToken, json = true) => ({
  Authorization: `Bearer ${accessToken}`,
  "LinkedIn-Version": settings.version,
  "X-Restli-Protocol-Version": "2.0.0",
  ...(json ? { "Content-Type": "application/json" } : {}),
});

/** Swaps the sign-in code (or a refresh token) for tokens. */
export async function exchangeToken(settings, { code, refreshToken }, fetchImpl = fetch) {
  const form = new URLSearchParams(
    refreshToken
      ? { grant_type: "refresh_token", refresh_token: refreshToken }
      : { grant_type: "authorization_code", code, redirect_uri: settings.redirectUri },
  );
  form.set("client_id", settings.clientId);
  form.set("client_secret", settings.clientSecret);
  const { body } = await send(fetchImpl, `${AUTH}/accessToken`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!body?.access_token) throw new LinkedInError("LinkedIn did not return a sign-in token.");
  const now = Date.now();
  return {
    accessToken: body.access_token,
    expiresAt: new Date(now + Number(body.expires_in || 0) * 1000),
    refreshToken: body.refresh_token || null,
    refreshExpiresAt: body.refresh_token_expires_in ? new Date(now + Number(body.refresh_token_expires_in) * 1000) : null,
    scopes: body.scope || null,
  };
}

/** The company pages the signed-in account administers: [{ urn, name }]. */
export async function adminPages(settings, accessToken, fetchImpl = fetch) {
  const q = "q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=50";
  const { body } = await send(fetchImpl, `${API}/organizationAcls?${q}`, { headers: apiHeaders(settings, accessToken, false) });
  const urns = [...new Set((body?.elements || []).map((e) => e.organization).filter((u) => /^urn:li:organization:\d+$/.test(u || "")))];
  const pages = [];
  for (const urn of urns.slice(0, 20)) {
    let name = null;
    try {
      const { body: org } = await send(fetchImpl, `${API}/organizations/${urn.split(":").pop()}`, {
        headers: apiHeaders(settings, accessToken, false),
      });
      name = org?.localizedName || null;
    } catch {
      // The name is only for display; the page can still be chosen.
    }
    pages.push({ urn, name: name || `Page ${urn.split(":").pop()}` });
  }
  return pages;
}

/** Uploads an image for the page; returns its urn:li:image id. LinkedIn takes JPG, PNG and GIF. */
export async function uploadImage(settings, accessToken, { owner, buffer, mimeType }, fetchImpl = fetch) {
  const { body } = await send(fetchImpl, `${API}/images?action=initializeUpload`, {
    method: "POST",
    headers: apiHeaders(settings, accessToken),
    body: JSON.stringify({ initializeUploadRequest: { owner } }),
  });
  const uploadUrl = body?.value?.uploadUrl;
  const image = body?.value?.image;
  if (!uploadUrl || !image) throw new LinkedInError("LinkedIn did not accept the image upload.");
  await send(fetchImpl, uploadUrl, {
    method: "PUT",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": mimeType || "application/octet-stream" },
    body: buffer,
  });
  return image;
}

// LinkedIn post text is "little text": these characters must be escaped, and a
// hashtag is written as {hashtag|\#|word} to stay a real, clickable hashtag.
const RESERVED = /[\\|{}@[\]()<>#*_~]/g;
const escapeLittle = (s) => s.replace(RESERVED, (c) => `\\${c}`);
export function littleText(text) {
  const out = [];
  let last = 0;
  for (const m of String(text).matchAll(/(^|\s)#([\p{L}\p{N}_]+)/gu)) {
    const start = m.index + m[1].length;
    out.push(escapeLittle(String(text).slice(last, start)));
    out.push(`{hashtag|\\#|${m[2].replace(RESERVED, (c) => `\\${c}`)}}`);
    last = start + 1 + m[2].length;
  }
  out.push(escapeLittle(String(text).slice(last)));
  return out.join("");
}

/**
 * Publishes a post on the page. With an image it is an image post; otherwise
 * LinkedIn shows the job link's preview card. Returns { id, url }.
 */
export async function createPost(settings, accessToken, { author, text, imageUrn, imageAlt, link, linkTitle }, fetchImpl = fetch) {
  const post = {
    author,
    commentary: littleText(text),
    visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  };
  if (imageUrn) post.content = { media: { id: imageUrn, ...(imageAlt ? { altText: imageAlt.slice(0, 4000) } : {}) } };
  else if (link) post.content = { article: { source: link, ...(linkTitle ? { title: linkTitle.slice(0, 400) } : {}) } };
  const { res, body } = await send(fetchImpl, `${API}/posts`, {
    method: "POST",
    headers: apiHeaders(settings, accessToken),
    body: JSON.stringify(post),
  });
  const id = res.headers.get("x-restli-id") || res.headers.get("x-linkedin-id") || body?.id;
  if (!id) throw new LinkedInError("LinkedIn did not confirm the post.");
  return { id, url: `https://www.linkedin.com/feed/update/${id}/` };
}
