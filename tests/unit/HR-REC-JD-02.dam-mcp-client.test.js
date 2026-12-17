// HR-REC-JD-02 — HR reaches the DAM over MCP (tools/call), never its REST routes.
import { describe, it, expect, jest } from "@jest/globals";

const { callDamTool, downloadDocument, uploadDocument } = await import("../../src/services/damMcp.client.js");

const T = "11111111-1111-1111-1111-111111111111";
const env = { DAM_MCP_URL: "http://dam.test/mcp", DAM_MCP_INTERNAL_SECRET: "s".repeat(64) };
const rpcReply = (payload, { isError = false } = {}) => (_url, init) => {
  const { id } = JSON.parse(init.body);
  return Promise.resolve(
    new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { isError, content: [{ type: "text", text: JSON.stringify(payload) }] } }), {
      headers: { "content-type": "application/json" },
    }),
  );
};

describe("DAM MCP client", () => {
  it("calls a DAM tool over MCP with the internal credential, the company and a scoped parent capability", async () => {
    const fetchImpl = jest.fn(rpcReply({ ok: true }));
    await callDamTool("dam_asset_get", { id: "1" }, { tenantId: T, user: { userId: 7, email: "hr@x.io" }, parent: { type: "OTHER", id: "hr-candidate:3" }, fetchImpl, env });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://dam.test/mcp");
    expect(JSON.parse(init.body)).toMatchObject({ method: "tools/call", params: { name: "dam_asset_get", arguments: { id: "1" } } });
    expect(init.headers).toMatchObject({
      "x-mcp-internal": env.DAM_MCP_INTERNAL_SECRET,
      "x-caller-service": "hr",
      "x-tenant-id": T,
      "x-user-id": "7",
      "x-access-parent-type": "OTHER",
      "x-access-parent-id": "hr-candidate:3",
      "x-access-capability-verified": "true",
    });
    expect(JSON.parse(init.headers["x-user-permissions"])).toEqual({ "dam.asset": ["read"] });
  });

  it("downloads through a DAM-signed link from dam_asset_download_url", async () => {
    const fetchImpl = jest.fn((url, init) =>
      url === env.DAM_MCP_URL
        ? rpcReply({ url: "http://storage.test/o/cv.pdf?sig=1", expiresIn: 300 })(url, init)
        : Promise.resolve(new Response(Buffer.from("%PDF-1.4 hello"), { headers: { "content-type": "application/pdf", "content-disposition": 'attachment; filename="cv.pdf"' } })),
    );
    const dl = await downloadDocument({ tenantId: T, assetId: 9, fetchImpl, env });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).params).toMatchObject({ name: "dam_asset_download_url", arguments: { assetId: "9" } });
    expect(dl).toMatchObject({ mimeType: "application/pdf", fileName: "cv.pdf" });
    expect(dl.buffer.toString()).toContain("%PDF");
  });

  it("refuses a link carrying credentials, and turns a DAM refusal into a readable 404", async () => {
    const bad = jest.fn(rpcReply({ url: "http://u:p@storage.test/x", expiresIn: 300 }));
    await expect(downloadDocument({ tenantId: T, assetId: 9, fetchImpl: bad, env })).rejects.toThrow(/invalid download link/);
    const refused = jest.fn(rpcReply({ error: "Media not found", status: 404 }, { isError: true }));
    await expect(callDamTool("dam_asset_download_url", { assetId: "9" }, { tenantId: T, fetchImpl: refused, env })).rejects.toMatchObject({ status: 404 });
  });

  it("is not configured without the DAM MCP url and credential, and needs a company", async () => {
    await expect(callDamTool("dam_asset_get", {}, { tenantId: T, env: {} })).rejects.toMatchObject({ status: 503 });
    await expect(callDamTool("dam_asset_get", {}, { tenantId: null, env, fetchImpl: jest.fn() })).rejects.toMatchObject({ status: 400 });
  });

  it("uploads with dam_asset_upload and the create grant, and returns the new asset id", async () => {
    const fetchImpl = jest.fn(rpcReply({ items: [{ id: 55, filename: "jd.pdf" }] }));
    const r = await uploadDocument({ tenantId: T, parent: { type: "OTHER", id: "hr-requisition:5" }, fileName: "jd.pdf", mimeType: "application/pdf", buffer: Buffer.from("x"), fetchImpl, env });
    expect(r).toEqual({ id: 55, fileName: "jd.pdf" });
    const [, init] = fetchImpl.mock.calls[0];
    expect(JSON.parse(init.body).params).toMatchObject({ name: "dam_asset_upload", arguments: { fileName: "jd.pdf", base64Content: Buffer.from("x").toString("base64") } });
    expect(JSON.parse(init.headers["x-user-permissions"])).toEqual({ "dam.asset": ["read", "create"] });
    expect(init.headers["x-user-id"]).toBeUndefined();
  });
});
