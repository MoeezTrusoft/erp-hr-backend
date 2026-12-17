// HR-REC-POST-02 — where a requisition is posted: the website / LinkedIn / Indeed
// checklist, one JobPosting row per channel, statuses, and LinkedIn posts HR records.
import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";

process.env.HR_PORTAL_SECRET = "unit-test-portal-secret";

const T = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

let tables;
let seq;
const test1 = (row, k, v) => {
  if (v && typeof v === "object" && !(v instanceof Date)) {
    if ("in" in v) return v.in.includes(row[k]);
    if ("has" in v) return (row[k] ?? ["website"]).includes(v.has);
  }
  return (row[k] ?? (k === "channel" ? "website" : undefined)) === v;
};
const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => test1(row, k, v));
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
const model = (name) => ({
  findFirst: jest.fn(async ({ where, select } = {}) => {
    const row = tables[name].find((r) => matches(r, where));
    return row ? pick(row, select) : null;
  }),
  findMany: jest.fn(async ({ where, select } = {}) =>
    tables[name].filter((r) => matches(r, where)).map((r) => pick(r, select)),
  ),
  create: jest.fn(async ({ data }) => {
    const row = { id: ++seq, postedAt: new Date(Date.now() + seq), isActive: true, channel: "website", ...data };
    tables[name].push(row);
    return row;
  }),
  update: jest.fn(async ({ where, data }) => Object.assign(tables[name].find((r) => r.id === where.id), data)),
  updateMany: jest.fn(async ({ where, data }) => {
    const rows = tables[name].filter((r) => matches(r, where));
    rows.forEach((r) => Object.assign(r, data));
    return { count: rows.length };
  }),
});
const db = { jobRequisition: model("jobRequisition"), jobPosting: model("jobPosting"), employee: model("employee") };

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/utils/logs.js", () => ({ logAction: jest.fn(async () => null) }));

const svc = await import("../../src/services/jobPostings.service.js");
const { postRequisition } = await import("../../src/services/requisition.service.js");
const { closeRequisition } = await import("../../src/services/requisitionMgmt.service.js");
const jd = await import("../../src/services/jdMatching.service.js");
const { mcpCtx } = await import("../../src/mcp/context.js");

const asHr = (fn) => mcpCtx.run({ user: { tenantId: T, userId: 1 }, permissions: [] }, fn);
const req = (id) => tables.jobRequisition.find((r) => r.id === id);
const line = (view, channel) => view.postings.find((p) => p.channel === channel);

beforeEach(() => {
  seq = 100;
  delete process.env.HR_INDEED_FEED_LIVE;
  tables = {
    jobRequisition: [
      { id: 1, tenantId: T, title: "Backend Developer", status: "APPROVED", postingChannels: ["website", "linkedin", "indeed"], openings: 1, updatedAt: new Date() },
      { id: 2, tenantId: T, title: "Designer", status: "POSTED", postingChannels: ["linkedin"], openings: 1, updatedAt: new Date() },
      { id: 3, tenantId: OTHER, title: "Other company", status: "POSTED", postingChannels: ["website"], openings: 1, updatedAt: new Date() },
      { id: 4, tenantId: T, title: "Closed job", status: "CLOSED", postingChannels: ["website"], openings: 1, updatedAt: new Date() },
    ],
    jobPosting: [],
    employee: [{ id: 9, tenant_id: T, first_name: "Hamza", last_name: "Shahid", preferred_name: null }],
  };
});
afterEach(() => {
  delete process.env.HR_INDEED_FEED_LIVE;
});

describe("the where-to-post checklist", () => {
  it("keeps known channels in a fixed order and refuses unknown ones", () => {
    expect(svc.cleanPostingChannels(["Indeed", "website", "indeed"])).toEqual(["website", "indeed"]);
    expect(svc.cleanPostingChannels([])).toEqual([]);
    expect(() => svc.cleanPostingChannels(["facebook"])).toThrow(/Unknown posting channel/);
    expect(() => svc.cleanPostingChannels("website")).toThrow(/list/);
    expect(svc.channelsFromLegacy(["WEBSITE", "INTERNAL", "LINKEDIN"])).toEqual(["website", "linkedin"]);
  });

  it("shows every ticked channel as planned until the requisition is posted", async () => {
    const view = await asHr(() => svc.getRequisitionPostings({ tenantId: T, requisitionId: 1 }));
    expect(view.channels).toEqual(["website", "linkedin", "indeed"]);
    expect(view.postings.map((p) => [p.channel, p.status])).toEqual([
      ["website", "PLANNED"],
      ["linkedin", "PLANNED"],
      ["indeed", "PLANNED"],
    ]);
  });

  it("saves the checklist, and refuses a closed requisition or another company's", async () => {
    const view = await asHr(() => svc.saveRequisitionChannels({ tenantId: T, requisitionId: 1, channels: ["linkedin"] }));
    expect(req(1).postingChannels).toEqual(["linkedin"]);
    expect(view.postings.map((p) => p.channel)).toEqual(["linkedin"]);
    await expect(asHr(() => svc.saveRequisitionChannels({ tenantId: T, requisitionId: 4, channels: [] }))).rejects.toMatchObject({ status: 409 });
    await expect(asHr(() => svc.saveRequisitionChannels({ tenantId: T, requisitionId: 3, channels: [] }))).rejects.toMatchObject({ status: 404 });
  });
});

describe("posting and closing", () => {
  it("posting lists the website and Indeed automatically and leaves LinkedIn to HR", async () => {
    await asHr(() => postRequisition(1, undefined, "9", T));
    expect(req(1).status).toBe("POSTED");
    const rows = tables.jobPosting.filter((p) => p.requisitionId === 1);
    expect(rows.map((p) => [p.channel, p.isActive, p.postedByName])).toEqual([
      ["website", true, "Hamza Shahid"],
      ["indeed", true, "Hamza Shahid"],
    ]);
    const view = await asHr(() => svc.getRequisitionPostings({ tenantId: T, requisitionId: 1 }));
    expect(line(view, "website").status).toBe("LIVE");
    expect(line(view, "indeed").status).toBe("WAITING");
    expect(line(view, "linkedin").status).toBe("TO_DO");
  });

  it("shows Indeed live once its feed is", async () => {
    await asHr(() => postRequisition(1, undefined, "9", T));
    process.env.HR_INDEED_FEED_LIVE = "true";
    const view = await asHr(() => svc.getRequisitionPostings({ tenantId: T, requisitionId: 1 }));
    expect(line(view, "indeed").status).toBe("LIVE");
  });

  it("takes an older caller's channel list when posting", async () => {
    await asHr(() => postRequisition(1, undefined, "9", T, { postingChannels: ["LINKEDIN", "INTERNAL"] }));
    expect(req(1).postingChannels).toEqual(["linkedin"]);
    expect(tables.jobPosting).toEqual([]);
  });

  it("posting twice does not list the job twice", async () => {
    await asHr(() => postRequisition(1, undefined, "9", T));
    req(1).status = "APPROVED";
    await asHr(() => postRequisition(1, undefined, "9", T));
    expect(tables.jobPosting.filter((p) => p.channel === "website")).toHaveLength(1);
  });

  it("closing takes the website and Indeed down but keeps a LinkedIn post as still up", async () => {
    await asHr(() => postRequisition(1, undefined, "9", T));
    await asHr(() =>
      svc.recordPosting({ tenantId: T, requisitionId: 1, channel: "linkedin", url: "https://www.linkedin.com/feed/update/urn:li:activity:7123/", employeeId: 9 }),
    );
    await asHr(() => closeRequisition(1, T)).catch(() => null); // the managed view it returns is not under test
    expect(req(1).status).toBe("CLOSED");
    const view = await asHr(() => svc.getRequisitionPostings({ tenantId: T, requisitionId: 1 }));
    expect(line(view, "website").status).toBe("TAKEN_DOWN");
    expect(line(view, "website").posting.closedAt).toBeInstanceOf(Date);
    expect(line(view, "indeed").status).toBe("TAKEN_DOWN");
    expect(line(view, "linkedin").status).toBe("STILL_UP");
  });

  it("unticking an automatic channel on a posted requisition takes it down; ticking it puts it back", async () => {
    await asHr(() => postRequisition(1, undefined, "9", T));
    let view = await asHr(() => svc.saveRequisitionChannels({ tenantId: T, requisitionId: 1, channels: ["linkedin", "indeed"] }));
    expect(line(view, "website")).toMatchObject({ chosen: false, status: "TAKEN_DOWN" });
    view = await asHr(() => svc.saveRequisitionChannels({ tenantId: T, requisitionId: 1, channels: ["website", "linkedin", "indeed"] }));
    expect(line(view, "website").status).toBe("LIVE");
    expect(tables.jobPosting.filter((p) => p.channel === "website" && p.isActive)).toHaveLength(1);
  });

  it("a passed closing date shows the website listing as expired", async () => {
    await asHr(() => postRequisition(1, undefined, "9", T));
    req(1).careerDetails = { closingDate: "2020-01-31" };
    const view = await asHr(() => svc.getRequisitionPostings({ tenantId: T, requisitionId: 1 }));
    expect(line(view, "website").status).toBe("EXPIRED");
  });
});

describe("LinkedIn posts HR records", () => {
  const url = "https://www.linkedin.com/posts/trusofttech_hiring-activity-7123";

  it("records the post link with who posted it, once", async () => {
    let view = await asHr(() => svc.recordPosting({ tenantId: T, requisitionId: 2, channel: "linkedin", url, employeeId: 9 }));
    view = await asHr(() => svc.recordPosting({ tenantId: T, requisitionId: 2, channel: "linkedin", url, employeeId: 9 }));
    expect(tables.jobPosting).toHaveLength(1);
    expect(line(view, "linkedin")).toMatchObject({
      status: "POSTED",
      posting: { url, isActive: true, postedByName: "Hamza Shahid" },
    });
  });

  it("refuses links that are not LinkedIn, and requisitions that are not posted", async () => {
    for (const bad of ["not a link", "http://www.linkedin.com/posts/x", "https://evil.example/linkedin.com"]) {
      await expect(asHr(() => svc.recordPosting({ tenantId: T, requisitionId: 2, channel: "linkedin", url: bad }))).rejects.toMatchObject({ status: 422 });
    }
    await expect(asHr(() => svc.recordPosting({ tenantId: T, requisitionId: 1, channel: "linkedin", url }))).rejects.toMatchObject({ status: 409 });
    await expect(asHr(() => svc.recordPosting({ tenantId: T, requisitionId: 2, channel: "website", url }))).rejects.toMatchObject({ status: 422 });
  });

  it("ticks LinkedIn when HR records a post on a requisition that didn't have it ticked", async () => {
    req(2).postingChannels = ["website"];
    await asHr(() => svc.recordPosting({ tenantId: T, requisitionId: 2, channel: "linkedin", url }));
    expect(req(2).postingChannels).toEqual(["website", "linkedin"]);
  });

  it("marks a LinkedIn post removed; website listings can't be removed this way", async () => {
    let view = await asHr(() => svc.recordPosting({ tenantId: T, requisitionId: 2, channel: "linkedin", url }));
    view = await asHr(() => svc.closePosting({ tenantId: T, requisitionId: 2, postingId: line(view, "linkedin").posting.id }));
    expect(line(view, "linkedin").status).toBe("TAKEN_DOWN");

    await asHr(() => postRequisition(1, undefined, "9", T));
    const website = tables.jobPosting.find((p) => p.channel === "website");
    await expect(asHr(() => svc.closePosting({ tenantId: T, requisitionId: 1, postingId: website.id }))).rejects.toMatchObject({ status: 409 });
    await expect(asHr(() => svc.closePosting({ tenantId: T, requisitionId: 1, postingId: 9999 }))).rejects.toMatchObject({ status: 404 });
  });
});

describe("the careers website", () => {
  it("lists only posted jobs with Website ticked; others still open by direct link", async () => {
    const token = jd.portalToken(T);
    const { items } = await jd.listPortalJobs({ token });
    expect(items.map((j) => j.id)).toEqual([]); // #2 is LinkedIn-only, #1 not posted yet
    req(1).status = "POSTED";
    expect((await jd.listPortalJobs({ token })).items.map((j) => j.id)).toEqual([1]);
    const direct = await jd.getPortalJob({ token, slug: "designer-2" });
    expect(direct.id).toBe(2);
  });

  it("lists the jobs ticked for Indeed for the website's Indeed feed", async () => {
    const token = jd.portalToken(T);
    req(2).status = "POSTED";
    req(2).postingChannels = ["linkedin", "indeed"];
    expect((await jd.listPortalJobs({ token, channel: "indeed" })).items.map((j) => j.id)).toEqual([2]);
    expect((await jd.listPortalJobs({ token })).items.map((j) => j.id)).toEqual([]);
    await expect(jd.listPortalJobs({ token, channel: "linkedin" })).rejects.toMatchObject({ status: 400 });
  });

  it("the requisition's JD view carries its channels", () => {
    expect(jd.__test.jdView(req(2)).postingChannels).toEqual(["linkedin"]);
    expect(jd.__test.jdView({ ...req(2), postingChannels: undefined }).postingChannels).toEqual(["website"]);
  });
});

describe("the LinkedIn post HR prepares", () => {
  const png = (bytes = 64) => {
    const b = Buffer.alloc(bytes, 7);
    b.writeUInt32BE(0x89504e47, 0);
    return b.toString("base64");
  };
  const upload = (over = {}) => ({ fileName: "hiring.png", mimeType: "image/png", base64Content: png(), ...over });
  const store = jest.fn(async ({ fileName }) => ({ id: 777, fileName }));
  beforeEach(() => store.mockClear());

  it("saves the caption and an uploaded image into DAM under the requisition", async () => {
    const view = await asHr(() =>
      svc.saveLinkedInDraft({ tenantId: T, requisitionId: 2, caption: "  Job Title: Designer \r\n\r\nApply: link  ", upload: upload(), deps: { uploadDocument: store } }),
    );
    expect(store).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: T, mimeType: "image/png", tags: ["linkedin-post"], parent: { type: "OTHER", id: "hr-requisition:2" } }),
    );
    expect(view.linkedInPost).toMatchObject({
      caption: "Job Title: Designer\n\nApply: link",
      image: { mediaId: 777, fileName: "hiring.png", mimeType: "image/png" },
    });
  });

  it("keeps the image when only the caption changes, swaps in a DAM image, and removes it", async () => {
    await asHr(() => svc.saveLinkedInDraft({ tenantId: T, requisitionId: 2, caption: "One", upload: upload(), deps: { uploadDocument: store } }));
    let view = await asHr(() => svc.saveLinkedInDraft({ tenantId: T, requisitionId: 2, caption: "Two" }));
    expect(view.linkedInPost).toMatchObject({ caption: "Two", image: { mediaId: 777 } });
    view = await asHr(() =>
      svc.saveLinkedInDraft({ tenantId: T, requisitionId: 2, image: { mediaId: "55", fileName: "poster.jpg", mimeType: "image/jpeg" } }),
    );
    expect(view.linkedInPost).toMatchObject({ caption: "Two", image: { mediaId: 55, fileName: "poster.jpg" } });
    view = await asHr(() => svc.saveLinkedInDraft({ tenantId: T, requisitionId: 2, caption: null, image: null }));
    expect(view.linkedInPost).toBeNull();
  });

  it("refuses captions over LinkedIn's limit, non-images and files that lie about their type", async () => {
    await expect(asHr(() => svc.saveLinkedInDraft({ tenantId: T, requisitionId: 2, caption: "x".repeat(3001) }))).rejects.toMatchObject({ status: 422 });
    await expect(asHr(() => svc.saveLinkedInDraft({ tenantId: T, requisitionId: 2, image: { mediaId: 5, mimeType: "application/pdf" } }))).rejects.toMatchObject({ status: 422 });
    expect(() => svc.decodeImage(upload({ mimeType: "application/pdf" }))).toThrow(/PNG, JPG/);
    expect(() => svc.decodeImage(upload({ mimeType: "image/jpeg" }))).toThrow(/isn't the image type/);
    expect(() => svc.decodeImage(upload({ base64Content: "not base64!" }))).toThrow(/could not be read/);
    expect(() => svc.decodeImage(upload({ base64Content: png(5 * 1024 * 1024 + 10) }))).toThrow(/5 MB/);
    expect(svc.decodeImage(upload({ fileName: "", mimeType: "image/jpg", base64Content: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]).toString("base64") }))).toMatchObject({
      mimeType: "image/jpeg",
      fileName: "linkedin-post.jpg",
    });
    expect(store).not.toHaveBeenCalled();
  });

  it("refuses a closed requisition, and reports a DAM failure", async () => {
    await expect(asHr(() => svc.saveLinkedInDraft({ tenantId: T, requisitionId: 4, caption: "x" }))).rejects.toMatchObject({ status: 409 });
    const broken = jest.fn(async () => {
      throw new Error("The asset library could not complete the request. Please try again.");
    });
    await expect(
      asHr(() => svc.saveLinkedInDraft({ tenantId: T, requisitionId: 2, upload: upload(), deps: { uploadDocument: broken } })),
    ).rejects.toMatchObject({ status: 502, message: /asset library/ });
  });

  it("a recorded LinkedIn post keeps the caption and image it went out with", async () => {
    await asHr(() => svc.saveLinkedInDraft({ tenantId: T, requisitionId: 2, caption: "We're hiring", upload: upload(), deps: { uploadDocument: store } }));
    const view = await asHr(() =>
      svc.recordPosting({ tenantId: T, requisitionId: 2, channel: "linkedin", url: "https://www.linkedin.com/posts/x" }),
    );
    expect(line(view, "linkedin").posting).toMatchObject({ caption: "We're hiring", imageMediaId: 777 });
  });
});
