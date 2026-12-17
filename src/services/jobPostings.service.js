// HR-REC-POST — where a requisition is posted.
//
// HR ticks the channels on the requisition ("where to post": website, LinkedIn,
// Indeed). Nothing goes out until the requisition is POSTED; then:
//   website   listed on the company website's careers page (automatic)
//   indeed    in the Indeed job feed (automatic once that feed is live)
//   linkedin  HR shares a feed post themselves and records its link here
// Each one that goes out is a JobPosting row (channel, who, when, link); closing
// the requisition takes the website and Indeed listings down. A LinkedIn post
// stays up until HR marks it removed, so the requisition shows it as a reminder.
import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma.js";
import logger from "../lib/logger.js";
import { mcpCtx } from "../mcp/context.js";
import { damParent, uploadDocument } from "./damMcp.client.js";
import { scopedData, scopedEmployeeWhere, scopedWhere } from "../lib/tenancy.js";
import { cleanCareerDetails, isPastClosing } from "./careerDetails.js";

export const POSTING_CHANNELS = Object.freeze(["website", "linkedin", "indeed"]);
const AUTOMATIC = new Set(["website", "indeed"]);
const DEFAULT_CHANNELS = Object.freeze(["website"]);

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

/** The channels HR ticked, in a fixed order; unknown or repeated ones are refused. */
export function cleanPostingChannels(raw) {
  if (!Array.isArray(raw)) throw fail("Choose where to post as a list of channels", 422);
  const picked = new Set();
  for (const value of raw) {
    const channel = String(value ?? "").trim().toLowerCase();
    if (!POSTING_CHANNELS.includes(channel)) throw fail(`Unknown posting channel: ${value}`, 422);
    picked.add(channel);
  }
  return POSTING_CHANNELS.filter((c) => picked.has(c));
}

/** Older callers send labels like "WEBSITE", "LINKEDIN", "INTERNAL": keep only the known ones. */
export const channelsFromLegacy = (raw) =>
  Array.isArray(raw)
    ? POSTING_CHANNELS.filter((c) => raw.some((v) => String(v ?? "").trim().toLowerCase() === c))
    : [];

export const channelsOf = (requisition) =>
  Array.isArray(requisition?.postingChannels) ? requisition.postingChannels : [...DEFAULT_CHANNELS];

/** Posted and its closing date (if any) not passed: it takes applications. */
export const openForApplications = (requisition, now = new Date()) =>
  requisition?.status === "POSTED" &&
  !isPastClosing(requisition.careerDetails ? cleanCareerDetails(requisition.careerDetails) : null, now);

/** Whether the requisition is on the website's careers page right now. */
export const listedOnWebsite = (requisition, now = new Date()) =>
  channelsOf(requisition).includes("website") && openForApplications(requisition, now);

const indeedFeedLive = () => process.env.HR_INDEED_FEED_LIVE === "true";

const postingView = (p) =>
  p
    ? {
        id: p.id,
        url: p.externalUrl ?? null,
        isActive: Boolean(p.isActive),
        postedAt: p.postedAt ?? null,
        postedByName: p.postedByName ?? null,
        closedAt: p.closedAt ?? null,
        caption: p.caption ?? null,
        imageMediaId: p.imageMediaId ?? null,
        // Published by the ERP to the connected company page (not recorded by hand).
        publishedByErp: Boolean(p.externalId),
      }
    : null;

/**
 * One line per channel: what HR ticked plus anything that actually went out.
 * status:
 *   PLANNED     ticked; goes out when the requisition is posted
 *   LIVE        on the website (or in the Indeed feed)
 *   EXPIRED     the closing date has passed, so the website no longer lists it
 *   WAITING     ticked for Indeed, but the Indeed feed is not live yet
 *   TO_DO       LinkedIn: HR still has to share the post
 *   POSTED      LinkedIn: shared, link recorded
 *   STILL_UP    LinkedIn: the requisition is closed but the post is still up
 *   TAKEN_DOWN  closed / removed
 *   NOT_POSTED  the requisition closed before it went out on this channel
 */
export function postingStatuses(requisition, postings = [], now = new Date()) {
  const chosen = new Set(channelsOf(requisition));
  const rows = [...postings].sort((a, b) => new Date(b.postedAt) - new Date(a.postedAt));
  const byChannel = (c) => rows.filter((p) => (p.channel ?? "website") === c);
  const live = requisition.status === "POSTED";
  const closed = requisition.status === "CLOSED";

  return POSTING_CHANNELS.filter((c) => chosen.has(c) || byChannel(c).length).map((channel) => {
    const history = byChannel(channel);
    const latest = history[0] ?? null;
    const active = history.find((p) => p.isActive) ?? null;
    const base = { channel, chosen: chosen.has(channel), automatic: AUTOMATIC.has(channel) };
    let status;

    if (!live && !closed) status = "PLANNED";
    else if (channel === "linkedin") {
      if (active) status = live ? "POSTED" : "STILL_UP";
      else if (latest) status = "TAKEN_DOWN";
      else status = live ? "TO_DO" : "NOT_POSTED";
    } else if (closed) status = latest ? "TAKEN_DOWN" : "NOT_POSTED";
    else if (!chosen.has(channel)) status = "TAKEN_DOWN"; // unticked after it went out
    else if (channel === "website") status = listedOnWebsite(requisition, now) ? "LIVE" : "EXPIRED";
    else if (!indeedFeedLive()) status = "WAITING";
    else status = openForApplications(requisition, now) ? "LIVE" : "EXPIRED";

    return {
      ...base,
      status,
      posting: postingView(active ?? latest),
      history: history.map(postingView),
    };
  });
}

const REQ_SELECT = { id: true, title: true, status: true, postingChannels: true, careerDetails: true, linkedInPost: true };

async function loadRequisition(tenantId, requisitionId, db = prisma) {
  const requisition = await db.jobRequisition.findFirst({
    where: scopedWhere(tenantId, { id: Number(requisitionId) }),
    select: REQ_SELECT,
  });
  if (!requisition) throw fail("Requisition not found", 404);
  return requisition;
}

const loadPostings = (tenantId, requisitionId, db = prisma) =>
  db.jobPosting.findMany({
    where: scopedWhere(tenantId, { requisitionId: Number(requisitionId) }),
    orderBy: { postedAt: "desc" },
    take: 50,
  });

async function view(tenantId, requisitionId, db = prisma) {
  const requisition = await loadRequisition(tenantId, requisitionId, db);
  const postings = await loadPostings(tenantId, requisitionId, db);
  return {
    requisitionId: requisition.id,
    status: requisition.status,
    channels: channelsOf(requisition),
    postings: postingStatuses(requisition, postings),
    linkedInPost: linkedInDraftOf(requisition),
  };
}

export const getRequisitionPostings = ({ tenantId, requisitionId }) => view(tenantId, requisitionId);

/** Who is acting, for "posted by": the employee's name, else nothing. */
export async function actorName(employeeId, tenantId, db = prisma) {
  const id = Number(employeeId);
  if (!Number.isInteger(id) || id < 1) return null;
  const e = await db.employee
    .findFirst({
      where: scopedEmployeeWhere(tenantId, { id }),
      select: { first_name: true, last_name: true, preferred_name: true },
    })
    .catch(() => null);
  if (!e) return null;
  const name = [e.preferred_name || e.first_name, e.last_name].filter(Boolean).join(" ").trim();
  return name || null;
}

/** HR-REC-POST: save "where to post". Closed requisitions are left as they were. */
export async function saveRequisitionChannels({ tenantId, requisitionId, channels }) {
  const requisition = await loadRequisition(tenantId, requisitionId);
  if (requisition.status === "CLOSED") throw fail("This requisition is closed", 409);
  const clean = cleanPostingChannels(channels);
  await prisma.jobRequisition.update({ where: { id: requisition.id }, data: { postingChannels: clean } });
  // Already posted: a newly ticked automatic channel goes out now, an unticked one comes down.
  if (requisition.status === "POSTED") {
    await goLive({ tenantId, requisitionId: requisition.id, channels: clean });
    await takeDown({ tenantId, requisitionId: requisition.id, keep: clean });
  }
  return view(tenantId, requisition.id);
}

/**
 * The requisition was just POSTED: record the website and Indeed listings it
 * now has (one active row per channel). LinkedIn waits for HR to share it.
 */
export async function goLive({ tenantId, requisitionId, channels, employeeId = null, db = prisma }) {
  const picked = (channels ?? channelsOf(await loadRequisition(tenantId, requisitionId, db))).filter((c) =>
    AUTOMATIC.has(c),
  );
  if (!picked.length) return [];
  const active = await db.jobPosting.findMany({
    where: scopedWhere(tenantId, { requisitionId: Number(requisitionId), isActive: true, channel: { in: picked } }),
    select: { channel: true },
  });
  const missing = picked.filter((c) => !active.some((p) => p.channel === c));
  if (!missing.length) return [];
  const postedByName = await actorName(employeeId, tenantId, db);
  return Promise.all(
    missing.map((channel) =>
      db.jobPosting.create({
        data: scopedData(tenantId, {
          requisitionId: Number(requisitionId),
          channel,
          isActive: true,
          postedById: Number.isInteger(Number(employeeId)) && Number(employeeId) > 0 ? Number(employeeId) : null,
          postedByName,
        }),
      }),
    ),
  );
}

/** Take the automatic listings down (requisition closed, or a channel unticked). LinkedIn stays as it is. */
export async function takeDown({ tenantId, requisitionId, keep = [], db = prisma }) {
  const channels = [...AUTOMATIC].filter((c) => !keep.includes(c));
  if (!channels.length) return 0;
  const { count } = await db.jobPosting.updateMany({
    where: scopedWhere(tenantId, { requisitionId: Number(requisitionId), isActive: true, channel: { in: channels } }),
    data: { isActive: false, closedAt: new Date() },
  });
  return count;
}

const LINKEDIN_HOST = /(^|\.)linkedin\.com$/i;

/** A LinkedIn post's link: https, on linkedin.com. */
export function cleanLinkedInUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw fail("Paste the full link to the LinkedIn post", 422);
  }
  if (url.protocol !== "https:" || !LINKEDIN_HOST.test(url.hostname)) {
    throw fail("That isn't a LinkedIn link. Paste the link to the post on linkedin.com", 422);
  }
  if (url.href.length > 600) throw fail("That link is too long", 422);
  return url.href;
}

/** HR shared the job on LinkedIn: record the post so the requisition shows where it is. */
export async function recordPosting({ tenantId, requisitionId, channel, url, externalId = null, employeeId = null }) {
  if (channel !== "linkedin") throw fail("Only LinkedIn posts are recorded by hand", 422);
  const requisition = await loadRequisition(tenantId, requisitionId);
  if (requisition.status !== "POSTED") throw fail("Post the requisition before sharing it on LinkedIn", 409);
  const link = cleanLinkedInUrl(url);
  const duplicate = await prisma.jobPosting.findFirst({
    where: scopedWhere(tenantId, { requisitionId: requisition.id, channel, isActive: true, externalUrl: link }),
    select: { id: true },
  });
  if (!duplicate) {
    const draft = linkedInDraftOf(requisition);
    await prisma.jobPosting.create({
      data: scopedData(tenantId, {
        requisitionId: requisition.id,
        channel,
        externalUrl: link,
        isActive: true,
        caption: draft?.caption ?? null,
        imageMediaId: draft?.image?.mediaId ?? null,
        externalId: externalId ? String(externalId).slice(0, 200) : null,
        postedById: Number.isInteger(Number(employeeId)) && Number(employeeId) > 0 ? Number(employeeId) : null,
        postedByName: await actorName(employeeId, tenantId),
      }),
    });
  }
  if (!channelsOf(requisition).includes(channel)) {
    await prisma.jobRequisition.update({
      where: { id: requisition.id },
      data: { postingChannels: cleanPostingChannels([...channelsOf(requisition), channel]) },
    });
  }
  return view(tenantId, requisition.id);
}

/** HR removed the LinkedIn post (or wants it shown as removed). */
export async function closePosting({ tenantId, requisitionId, postingId }) {
  const requisition = await loadRequisition(tenantId, requisitionId);
  const posting = await prisma.jobPosting.findFirst({
    where: scopedWhere(tenantId, { id: Number(postingId), requisitionId: requisition.id }),
    select: { id: true, channel: true, isActive: true },
  });
  if (!posting) throw fail("Posting not found", 404);
  if (posting.channel !== "linkedin") {
    throw fail("Website and Indeed listings come down by closing the requisition or unticking them", 409);
  }
  if (posting.isActive) {
    await prisma.jobPosting.update({ where: { id: posting.id }, data: { isActive: false, closedAt: new Date() } });
  }
  return view(tenantId, requisition.id);
}

// ── The LinkedIn post HR prepares ──────────────────────────────────────────

export const MAX_CAPTION_CHARS = 3000; // LinkedIn's limit for a post
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = {
  "image/png": (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47,
  "image/jpeg": (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/webp": (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP",
  "image/gif": (b) => b.length > 6 && b.toString("ascii", 0, 4) === "GIF8",
};
const EXT = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

const cleanFileName = (name, mimeType) => {
  const base = String(name ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim().slice(0, 120);
  return base || `linkedin-post${EXT[mimeType] || ""}`;
};

/** The caption: trimmed, at most LinkedIn's 3,000 characters. Empty = none. */
export function cleanCaption(raw) {
  if (raw == null) return null;
  const text = String(raw).replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").trim();
  if (!text) return null;
  if (text.length > MAX_CAPTION_CHARS) {
    throw fail(`The caption is ${text.length} characters; LinkedIn allows ${MAX_CAPTION_CHARS}`, 422);
  }
  return text;
}

/** An image chosen from DAM: { mediaId, fileName, mimeType }. */
export function cleanImageRef(raw) {
  if (raw == null) return null;
  const mediaId = Number(raw.mediaId);
  if (!Number.isInteger(mediaId) || mediaId < 1) throw fail("Choose the image again", 422);
  const mimeType = String(raw.mimeType ?? "").toLowerCase();
  if (mimeType && !mimeType.startsWith("image/")) throw fail("Choose an image (PNG, JPG, WebP or GIF)", 422);
  return { mediaId, fileName: cleanFileName(raw.fileName, mimeType), mimeType: mimeType || null };
}

/** An image HR uploads: base64 PNG / JPG / WebP / GIF, checked by its bytes, up to 5 MB. */
export function decodeImage(upload) {
  const mimeType = String(upload?.mimeType ?? "").toLowerCase().replace("image/jpg", "image/jpeg");
  const check = IMAGE_TYPES[mimeType];
  if (!check) throw fail("Upload a PNG, JPG, WebP or GIF image", 422);
  const b64 = String(upload?.base64Content ?? "").replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw fail("The image could not be read. Choose it again", 422);
  if (Math.floor((b64.length * 3) / 4) > MAX_IMAGE_BYTES + 3) throw fail("The image must be 5 MB or smaller", 413);
  const buffer = Buffer.from(b64, "base64");
  if (buffer.length > MAX_IMAGE_BYTES) throw fail("The image must be 5 MB or smaller", 413);
  if (!check(buffer)) throw fail("That file isn't the image type it says it is", 422);
  return { buffer, mimeType, fileName: cleanFileName(upload?.fileName, mimeType) };
}

export function linkedInDraftOf(requisition) {
  const d = requisition?.linkedInPost;
  if (!d || typeof d !== "object") return null;
  let image = null;
  try {
    image = d.image ? cleanImageRef(d.image) : null;
  } catch {
    image = null;
  }
  const caption = typeof d.caption === "string" && d.caption.trim() ? d.caption : null;
  return caption || image ? { caption, image, updatedAt: d.updatedAt ?? null } : null;
}

const currentUser = () => {
  const user = mcpCtx.getStore()?.user;
  return user?.userId != null ? { userId: user.userId, email: user.email } : null;
};

/**
 * Save the LinkedIn post HR is preparing. caption: text or null; image: a DAM
 * image { mediaId, fileName, mimeType }, null to remove it, or left out to keep
 * it; upload: a new image file, stored in DAM under the requisition.
 */
export async function saveLinkedInDraft({ tenantId, requisitionId, caption, image, upload, deps = {} }) {
  const requisition = await loadRequisition(tenantId, requisitionId);
  if (requisition.status === "CLOSED") throw fail("This requisition is closed", 409);
  const current = linkedInDraftOf(requisition);
  const nextCaption = caption === undefined ? current?.caption ?? null : cleanCaption(caption);
  let nextImage = image === undefined ? current?.image ?? null : cleanImageRef(image);

  if (upload) {
    const file = decodeImage(upload);
    const store = deps.uploadDocument ?? uploadDocument;
    let stored;
    try {
      stored = await store({
        tenantId,
        user: currentUser(),
        parent: damParent.requisition(requisition.id),
        fileName: file.fileName,
        mimeType: file.mimeType,
        buffer: file.buffer,
        title: `LinkedIn post - ${requisition.title}`,
        tags: ["linkedin-post"],
      });
    } catch (error) {
      logger.warn({ requisitionId: requisition.id, err: error?.message }, "hr: LinkedIn image upload failed");
      throw fail(error?.message || "The image could not be stored. Please try again.", 502);
    }
    nextImage = { mediaId: stored.id, fileName: stored.fileName || file.fileName, mimeType: file.mimeType };
  }

  const draft = nextCaption || nextImage ? { caption: nextCaption, image: nextImage, updatedAt: new Date().toISOString() } : null;
  await prisma.jobRequisition.update({
    where: { id: requisition.id },
    data: { linkedInPost: draft ?? Prisma.DbNull },
  });
  return view(tenantId, requisition.id);
}

export const __test = { postingView, REQ_SELECT };
