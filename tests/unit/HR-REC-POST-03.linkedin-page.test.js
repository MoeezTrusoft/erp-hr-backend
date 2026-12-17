// HR-REC-POST-03 — one-click posting to the company's LinkedIn page: connecting
// the page (sign-in state, encrypted tokens, page choice), publishing a prepared
// post with its image, and LinkedIn's errors. LinkedIn itself is faked.
import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { randomBytes } from "node:crypto";

process.env.HR_C4_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.HR_C4_BLIND_INDEX_KEY = randomBytes(32).toString("base64");

const T = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const ENV = {
  LINKEDIN_CLIENT_ID: "client-id",
  LINKEDIN_CLIENT_SECRET: "client-secret",
  LINKEDIN_REDIRECT_URI: "http://localhost:5173/hr/linkedin/connected",
};

let tables;
let seq;
const matches = (row, where = {}) =>
  Object.entries(where).every(([k, v]) => (row[k] ?? (k === "channel" ? "website" : undefined)) === v);
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
const model = (name) => ({
  findFirst: jest.fn(async ({ where, select } = {}) => {
    const row = tables[name].find((r) => matches(r, where));
    return row ? pick(row, select) : null;
  }),
  findMany: jest.fn(async ({ where, select } = {}) => tables[name].filter((r) => matches(r, where)).map((r) => pick(r, select))),
  create: jest.fn(async ({ data }) => {
    const row = { id: ++seq, postedAt: new Date(), isActive: true, ...data };
    tables[name].push(row);
    return row;
  }),
  update: jest.fn(async ({ where, data }) => Object.assign(tables[name].find((r) => r.id === where.id), data)),
});
const db = {
  jobRequisition: model("jobRequisition"),
  jobPosting: model("jobPosting"),
  employee: model("employee"),
  linkedInConnection: model("linkedInConnection"),
};
jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/utils/logs.js", () => ({ logAction: jest.fn(async () => null) }));

const svc = await import("../../src/services/linkedInPage.service.js");
const { littleText, authorizeUrl, linkedInSettings } = await import("../../src/lib/linkedInApi.js");
const { mcpCtx } = await import("../../src/mcp/context.js");
const asHr = (fn) => mcpCtx.run({ user: { tenantId: T, userId: 1 }, permissions: [] }, fn);

// A fake LinkedIn: records every call, answers like the real API.
let calls;
let pages;
const reply = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (h) => headers[h.toLowerCase()] ?? null },
  text: async () => (body == null ? "" : JSON.stringify(body)),
});
const fakeLinkedIn = (overrides = {}) =>
  jest.fn(async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    for (const [match, fn] of Object.entries(overrides)) if (u.includes(match)) return fn(u, init);
    if (u.endsWith("/oauth/v2/accessToken")) return reply(200, { access_token: "AT-1", expires_in: 5184000, scope: "w_organization_social,r_organization_admin" });
    if (u.includes("/rest/organizationAcls")) return reply(200, { elements: pages.map((p) => ({ organization: p.urn, role: "ADMINISTRATOR", state: "APPROVED" })) });
    if (u.includes("/rest/organizations/")) return reply(200, { localizedName: pages.find((p) => u.endsWith(p.urn.split(":").pop()))?.name });
    if (u.includes("/rest/images?action=initializeUpload")) return reply(200, { value: { uploadUrl: "https://upload.linkedin.test/img", image: "urn:li:image:777" } });
    if (u.startsWith("https://upload.linkedin.test")) return reply(201, null);
    if (u.endsWith("/rest/posts")) return reply(201, null, { "x-restli-id": "urn:li:share:999" });
    return reply(404, { message: "not faked" });
  });
const posted = () => calls.find((c) => c.url.endsWith("/rest/posts"));

beforeEach(() => {
  seq = 100;
  calls = [];
  pages = [{ urn: "urn:li:organization:42", name: "Trusoft Technologies" }];
  tables = {
    jobRequisition: [
      { id: 1, tenantId: T, title: "Backend Developer", status: "POSTED", postingChannels: ["website"], linkedInPost: { caption: "We're hiring! Apply: https://trusoft.pk/careers/backend-developer-1?src=linkedin #hiring", image: null } },
      { id: 2, tenantId: T, title: "Designer", status: "APPROVED", postingChannels: ["linkedin"], linkedInPost: { caption: "Soon" } },
      { id: 3, tenantId: T, title: "No caption", status: "POSTED", postingChannels: ["linkedin"], linkedInPost: null },
    ],
    jobPosting: [],
    employee: [{ id: 9, tenant_id: T, first_name: "Hamza", last_name: "Shahid", preferred_name: null }],
    linkedInConnection: [],
  };
});

async function connect(fetchImpl = fakeLinkedIn()) {
  const { authorizeUrl: link } = await asHr(() => svc.startConnect({ tenantId: T, employeeId: 9, env: ENV }));
  const state = new URL(link).searchParams.get("state");
  return asHr(() => svc.finishConnect({ tenantId: T, code: "CODE", state, employeeId: 9, env: ENV, fetchImpl }));
}

describe("connecting the company's LinkedIn page", () => {
  it("is off until the LinkedIn app's keys are set", async () => {
    expect(await asHr(() => svc.getStatus({ tenantId: T, env: {} }))).toMatchObject({ configured: false, connected: false });
    await expect(asHr(() => svc.startConnect({ tenantId: T, env: {} }))).rejects.toMatchObject({ status: 409, message: /LINKEDIN_CLIENT_ID/ });
  });

  it("sends HR to LinkedIn's sign-in with the app, the return page and the page-posting scopes", async () => {
    const { authorizeUrl: link } = await asHr(() => svc.startConnect({ tenantId: T, env: ENV }));
    const u = new URL(link);
    expect(u.origin + u.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(u.searchParams.get("client_id")).toBe("client-id");
    expect(u.searchParams.get("redirect_uri")).toBe(ENV.LINKEDIN_REDIRECT_URI);
    expect(u.searchParams.get("scope")).toBe("w_organization_social r_organization_admin");
    expect(u.searchParams.get("state")).toMatch(/^[\w-]{30,}$/);
  });

  it("connects the page the account administers, storing the token encrypted", async () => {
    const status = await connect();
    expect(status).toMatchObject({ connected: true, page: { urn: "urn:li:organization:42", name: "Trusoft Technologies" }, connectedByName: "Hamza Shahid" });
    expect(JSON.stringify(status)).not.toContain("AT-1");
    const row = tables.linkedInConnection[0];
    expect(row.tenantId).toBe(T);
    expect(row.accessTokenEnc).toMatch(/^c4\.v1:/);
    expect(row.accessTokenEnc).not.toContain("AT-1");
    expect(row.pendingState).toBeNull();
    const token = calls.find((c) => c.url.endsWith("/accessToken"));
    expect(new URLSearchParams(token.init.body).get("code")).toBe("CODE");
  });

  it("refuses a sign-in it did not start, an old one, or one used twice", async () => {
    await asHr(() => svc.startConnect({ tenantId: T, env: ENV }));
    await expect(asHr(() => svc.finishConnect({ tenantId: T, code: "C", state: "forged-state-value", env: ENV, fetchImpl: fakeLinkedIn() }))).rejects.toMatchObject({ status: 400 });

    const { authorizeUrl: link } = await asHr(() => svc.startConnect({ tenantId: T, env: ENV }));
    const state = new URL(link).searchParams.get("state");
    tables.linkedInConnection[0].pendingStateAt = new Date(Date.now() - 11 * 60_000);
    await expect(asHr(() => svc.finishConnect({ tenantId: T, code: "C", state, env: ENV, fetchImpl: fakeLinkedIn() }))).rejects.toMatchObject({ status: 400 });

    await connect();
    const used = new URL((await asHr(() => svc.startConnect({ tenantId: T, env: ENV }))).authorizeUrl).searchParams.get("state");
    await asHr(() => svc.finishConnect({ tenantId: T, code: "C", state: used, env: ENV, fetchImpl: fakeLinkedIn() }));
    await expect(asHr(() => svc.finishConnect({ tenantId: T, code: "C", state: used, env: ENV, fetchImpl: fakeLinkedIn() }))).rejects.toMatchObject({ status: 400 });
  });

  it("asks HR to pick when the account runs several pages, and refuses a page it doesn't run", async () => {
    pages = [
      { urn: "urn:li:organization:42", name: "Trusoft Technologies" },
      { urn: "urn:li:organization:43", name: "Trusoft Careers" },
    ];
    const status = await connect();
    expect(status.page).toBeNull();
    expect(status.pages.map((p) => p.name)).toEqual(["Trusoft Technologies", "Trusoft Careers"]);
    await expect(asHr(() => svc.choosePage({ tenantId: T, organizationUrn: "urn:li:organization:1", env: ENV }))).rejects.toMatchObject({ status: 422 });
    const chosen = await asHr(() => svc.choosePage({ tenantId: T, organizationUrn: "urn:li:organization:43", env: ENV }));
    expect(chosen).toMatchObject({ page: { name: "Trusoft Careers" }, pages: [] });
  });

  it("refuses an account that is not an admin of any page", async () => {
    pages = [];
    await expect(connect()).rejects.toMatchObject({ status: 403, message: /not an admin/ });
    expect(tables.linkedInConnection[0].accessTokenEnc).toBeUndefined();
  });

  it("disconnects, deleting the tokens; each company has its own connection", async () => {
    await connect();
    const other = await mcpCtx.run({ user: { tenantId: OTHER } }, () => svc.getStatus({ tenantId: OTHER, env: ENV }));
    expect(other.connected).toBe(false);
    const status = await asHr(() => svc.disconnect({ tenantId: T, env: ENV }));
    expect(status.connected).toBe(false);
    expect(tables.linkedInConnection[0].accessTokenEnc).toBeNull();
  });
});

describe("publishing a requisition's post to the page", () => {
  it("posts the caption with the job link and records it under Where it's posted", async () => {
    await connect();
    const view = await asHr(() => svc.publish({ tenantId: T, requisitionId: 1, employeeId: 9, env: ENV, fetchImpl: fakeLinkedIn() }));
    const call = posted();
    expect(call.init.headers).toMatchObject({ Authorization: "Bearer AT-1", "X-Restli-Protocol-Version": "2.0.0" });
    expect(call.init.headers["LinkedIn-Version"]).toMatch(/^\d{6}$/);
    const body = JSON.parse(call.init.body);
    expect(body).toMatchObject({ author: "urn:li:organization:42", visibility: "PUBLIC", lifecycleState: "PUBLISHED" });
    expect(body.commentary).toContain("{hashtag|\\#|hiring}");
    expect(body.content.article.source).toBe("https://trusoft.pk/careers/backend-developer-1?src=linkedin");

    const row = tables.jobPosting[0];
    expect(row).toMatchObject({ channel: "linkedin", externalId: "urn:li:share:999", externalUrl: "https://www.linkedin.com/feed/update/urn:li:share:999/", postedByName: "Hamza Shahid" });
    expect(view.postings.find((p) => p.channel === "linkedin")).toMatchObject({ status: "POSTED" });
    expect(view.postings.find((p) => p.channel === "linkedin").posting.publishedByErp).toBe(true);
  });

  it("uploads the post's image to LinkedIn first", async () => {
    await connect();
    tables.jobRequisition[0].linkedInPost.image = { mediaId: 55, fileName: "poster.png", mimeType: "image/png" };
    const downloadDocument = jest.fn(async () => ({ buffer: Buffer.from("png-bytes"), mimeType: "image/png" }));
    await asHr(() => svc.publish({ tenantId: T, requisitionId: 1, env: ENV, fetchImpl: fakeLinkedIn(), deps: { downloadDocument } }));
    expect(downloadDocument).toHaveBeenCalledWith(expect.objectContaining({ tenantId: T, assetId: 55, parent: { type: "OTHER", id: "hr-requisition:1" } }));
    const init = JSON.parse(calls.find((c) => c.url.includes("initializeUpload")).init.body);
    expect(init.initializeUploadRequest.owner).toBe("urn:li:organization:42");
    expect(calls.find((c) => c.url.startsWith("https://upload.linkedin.test")).init.body.toString()).toBe("png-bytes");
    expect(JSON.parse(posted().init.body).content.media.id).toBe("urn:li:image:777");
    expect(tables.jobPosting[0].imageMediaId).toBe(55);
  });

  it("refuses when it can't post: not connected, no page, not posted, no caption, WebP image", async () => {
    await expect(asHr(() => svc.publish({ tenantId: T, requisitionId: 1, env: ENV }))).rejects.toMatchObject({ status: 409, message: /Connect/ });
    pages = [
      { urn: "urn:li:organization:42", name: "A" },
      { urn: "urn:li:organization:43", name: "B" },
    ];
    await connect();
    await expect(asHr(() => svc.publish({ tenantId: T, requisitionId: 1, env: ENV }))).rejects.toMatchObject({ message: /Choose which/ });
    await asHr(() => svc.choosePage({ tenantId: T, organizationUrn: "urn:li:organization:42", env: ENV }));
    await expect(asHr(() => svc.publish({ tenantId: T, requisitionId: 2, env: ENV }))).rejects.toMatchObject({ status: 409, message: /Post the requisition/ });
    await expect(asHr(() => svc.publish({ tenantId: T, requisitionId: 3, env: ENV }))).rejects.toMatchObject({ status: 422, message: /caption/ });
    tables.jobRequisition[0].linkedInPost.image = { mediaId: 5, mimeType: "image/webp" };
    await expect(asHr(() => svc.publish({ tenantId: T, requisitionId: 1, env: ENV }))).rejects.toMatchObject({ status: 422, message: /PNG, JPG or GIF/ });
    expect(posted()).toBeUndefined();
  });

  it("explains LinkedIn's refusals, and an expired connection", async () => {
    await connect();
    const forbidden = fakeLinkedIn({ "/rest/posts": () => reply(403, { message: "Not enough permissions" }) });
    await expect(asHr(() => svc.publish({ tenantId: T, requisitionId: 1, env: ENV, fetchImpl: forbidden }))).rejects.toMatchObject({ status: 403, message: /admin of the page/ });
    expect(tables.jobPosting).toHaveLength(0);

    tables.linkedInConnection[0].expiresAt = new Date(Date.now() - 1000);
    expect((await asHr(() => svc.getStatus({ tenantId: T, env: ENV }))).expired).toBe(true);
    await expect(asHr(() => svc.publish({ tenantId: T, requisitionId: 1, env: ENV, fetchImpl: fakeLinkedIn() }))).rejects.toMatchObject({ status: 401, message: /expired/ });
  });

  it("refreshes an expired token when LinkedIn gave a refresh token", async () => {
    const withRefresh = fakeLinkedIn({
      "/oauth/v2/accessToken": (u, init) =>
        new URLSearchParams(init.body).get("grant_type") === "refresh_token"
          ? reply(200, { access_token: "AT-2", expires_in: 5184000 })
          : reply(200, { access_token: "AT-1", expires_in: 5184000, refresh_token: "RT-1", refresh_token_expires_in: 31536000 }),
    });
    await connect(withRefresh);
    tables.linkedInConnection[0].expiresAt = new Date(Date.now() - 1000);
    await asHr(() => svc.publish({ tenantId: T, requisitionId: 1, env: ENV, fetchImpl: withRefresh }));
    expect(posted().init.headers.Authorization).toBe("Bearer AT-2");
  });
});

describe("LinkedIn's post text format", () => {
  it("escapes LinkedIn's special characters and keeps hashtags clickable", () => {
    expect(littleText("Job (remote) @home_now #hiring #QA_Lead!")).toBe(
      "Job \\(remote\\) \\@home\\_now {hashtag|\\#|hiring} {hashtag|\\#|QA\\_Lead}!",
    );
    expect(littleText("C# dev\n• Node")).toBe("C\\# dev\n• Node");
  });

  it("uses LinkedIn's settings from the environment", () => {
    const s = linkedInSettings({ ...ENV, LINKEDIN_API_VERSION: "202701", LINKEDIN_SCOPES: "a,b" });
    expect(s).toMatchObject({ configured: true, version: "202701", scopes: ["a", "b"] });
    expect(linkedInSettings({ LINKEDIN_API_VERSION: "bad" }).version).toMatch(/^\d{6}$/);
    expect(authorizeUrl(s, "st")).toContain("scope=a+b");
  });
});
