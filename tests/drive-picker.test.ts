import { afterEach, expect, it, vi } from "vitest";
import { listDriveFolders } from "../src/google-drive/drive-api";
vi.mock("../src/google-drive/auth", () => ({ getGoogleAuthToken: async () => "mock" }));
afterEach(() => { vi.unstubAllGlobals(); });
it("continues after an empty partial page and searches outside root", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({nextPageToken:"a+b"}))
    .mockResolvedValueOnce(Response.json({files:[{id:"folder1",name:"Calls"}]}));
  vi.stubGlobal("fetch", request);
  expect(await listDriveFolders(undefined,"Calls")).toHaveLength(1);
  const params = new URL(request.mock.calls[1]![0]).searchParams;
  expect(params.get("pageToken")).toBe("a+b");
  expect(params.get("q")).not.toContain("in parents");
});
it("rejects a read-only folder link", async () => {
  vi.stubGlobal("fetch", async () => Response.json({
    mimeType:"application/vnd.google-apps.folder", capabilities:{canAddChildren:false}
  }));
  await expect(listDriveFolders(undefined,"https://drive.google.com/drive/u/0/folders/abcdef?usp=sharing")).rejects.toThrow("允许添加文件");
});
