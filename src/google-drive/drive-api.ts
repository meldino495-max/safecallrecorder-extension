import { DRIVE_API, DRIVE_UPLOAD } from "./config";
import { clearGoogleTokenCache, getGoogleAuthToken } from "./auth";

export type DriveFolder = { id: string; name: string; parents?: string[] };

export const DRIVE_ROOT_LABEL = "我的云端硬盘";

/** `我的云端硬盘 / 父文件夹 / 当前文件夹` */
export function driveFolderPathFromChain(
  files: Array<{ id: string; name: string; parents?: string[] }>,
  folderId: string
): string | undefined {
  const byId = new Map(files.map((file) => [file.id, file]));
  const names: string[] = [];
  let current: string | undefined = folderId;
  const seen = new Set<string>();
  for (let i = 0; current && i < 20 && !seen.has(current); i++) {
    seen.add(current);
    const file = byId.get(current);
    if (!file?.name) break;
    const parent = file.parents?.map((id) => id.trim()).find((id) => id && id !== "root");
    if (!parent) break;
    names.unshift(file.name);
    current = parent;
  }
  if (!names.length) return undefined;
  return `${DRIVE_ROOT_LABEL} / ${names.join(" / ")}`;
}

async function authHeaders(interactive: boolean): Promise<HeadersInit> {
  const token = await getGoogleAuthToken(interactive);
  return { Authorization: `Bearer ${token}` };
}

async function fetchDrive(
  url: string,
  init: RequestInit,
  interactive: boolean
): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { ...(await authHeaders(interactive)), ...(init.headers as Record<string, string> | undefined) }
  });
  if (res.status !== 401 || interactive) return res;
  await clearGoogleTokenCache();
  return fetch(url, {
    ...init,
    headers: { ...(await authHeaders(false)), ...(init.headers as Record<string, string> | undefined) }
  });
}

function sanitizeDriveId(id: string | undefined): string | undefined {
  const trimmed = id?.trim();
  if (!trimmed) return undefined;
  // Drive file IDs are alphanumeric with _ and -; reject quote/query injection.
  if (!/^[A-Za-z0-9_-]{6,256}$/.test(trimmed)) {
    throw new Error("无效的 Google Drive 文件夹 ID。");
  }
  return trimmed;
}

function isTrustedGoogleUploadUrl(uploadUrl: string): boolean {
  try {
    const parsed = new URL(uploadUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "www.googleapis.com" ||
      host.endsWith(".googleapis.com") ||
      host.endsWith(".googleusercontent.com")
    );
  } catch {
    return false;
  }
}

export async function listDriveFolders(parentId?: string, search = ""): Promise<DriveFolder[]> {
  const parent = sanitizeDriveId(parentId) || "root";
  const term = search.trim();
  if (/^https?:/i.test(term)) {
    const match = term.match(/^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]+)(?:[/?#]|$)/i);
    if (!match) throw new Error("请复制 Google Drive 文件夹链接。");
    return [await writableFolder(match[1]!)];
  }
  const escaped = term.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  const filter = term ? "name contains '" + escaped + "'" : "'" + parent + "' in parents";
  const params = new URLSearchParams({
    q: filter + " and mimeType='application/vnd.google-apps.folder' and trashed=false",
    fields: "nextPageToken,files(id,name,parents)", pageSize: "100", orderBy: "name",
    supportsAllDrives: "true", includeItemsFromAllDrives: "true"
  });
  const folders: DriveFolder[] = [];
  while (true) {
    const res = await fetchDrive(DRIVE_API + "/files?" + params, {}, false);
    if (!res.ok) throw new Error("无法列出 Google Drive 文件夹：" + (await res.text() || res.statusText));
    const data = await res.json() as { files?: DriveFolder[]; nextPageToken?: string };
    folders.push(...(data.files || []));
    if (!data.nextPageToken) return folders;
    params.set("pageToken", data.nextPageToken);
  }
}

export async function writableFolder(id: string): Promise<DriveFolder> {
  const safe = sanitizeDriveId(id);
  if (!safe) throw new Error("缺少文件夹 ID");
  const res = await fetchDrive(DRIVE_API + "/files/" + safe +
    "?supportsAllDrives=true&fields=id,name,parents,mimeType,trashed,capabilities(canAddChildren)", {}, false);
  if (!res.ok) throw new Error("无法访问文件夹（" + res.status + "）。请核对账号、共享权限，或重新连接 Drive 并允许读取文件信息。");
  const folder = await res.json();
  if (folder.trashed || folder.mimeType !== "application/vnd.google-apps.folder" || !folder.capabilities?.canAddChildren)
    throw new Error("请选择未删除且允许添加文件的文件夹。");
  return folder;
}

export async function createDriveFolder(name: string, parentId?: string): Promise<DriveFolder> {
  const body: Record<string, unknown> = {
    name,
    mimeType: "application/vnd.google-apps.folder"
  };
  const safeParent = sanitizeDriveId(parentId);
  if (safeParent) body.parents = [safeParent];
  const res = await fetchDrive(`${DRIVE_API}/files?supportsAllDrives=true`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  }, true);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`无法创建文件夹：${text || res.statusText}`);
  }
  const folder = (await res.json()) as DriveFolder;
  return folder;
}

async function getDriveFolder(id: string): Promise<DriveFolder | undefined> {
  let safe: string | undefined;
  try {
    safe = sanitizeDriveId(id);
  } catch {
    return undefined;
  }
  if (!safe) return undefined;
  const res = await fetchDrive(`${DRIVE_API}/files/${safe}?supportsAllDrives=true&fields=id,name,parents`, {}, false);
  if (!res.ok) return undefined;
  return (await res.json()) as DriveFolder;
}

/** Full path from My Drive. Missing parents stop the walk instead of failing the label. */
export async function resolveDriveFolderPath(folderId: string): Promise<string | undefined> {
  const files: DriveFolder[] = [];
  let current: string | undefined;
  try {
    current = sanitizeDriveId(folderId);
  } catch {
    return undefined;
  }
  const seen = new Set<string>();
  for (let i = 0; current && i < 20 && !seen.has(current); i++) {
    seen.add(current);
    const file = await getDriveFolder(current);
    if (!file?.id || !file.name) break;
    files.push(file);
    const parent = file.parents?.map((id) => id.trim()).find((id) => id && id !== "root");
    if (!parent) break;
    try {
      current = sanitizeDriveId(parent);
    } catch {
      break;
    }
  }
  return driveFolderPathFromChain(files, folderId);
}

export async function ensureDefaultDriveFolder(): Promise<DriveFolder> {
  try {
    const existing = await listDriveFolders();
    const found = existing.find((f) => f.name === "SafeCallRecorder");
    if (found) return found;
  } catch {
    // drive.file may not list unrelated folders; create below.
  }
  return createDriveFolder("SafeCallRecorder");
}

export async function uploadDriveFile(
  blob: Blob,
  fileName: string,
  mimeType: string,
  folderId: string,
  onProgress?: (loaded: number, total: number) => void
): Promise<{ id: string; name: string; webViewLink?: string }> {
  const safeFolder = sanitizeDriveId(folderId);
  if (!safeFolder) throw new Error("缺少有效的 Google Drive 文件夹 ID。");
  const init = await fetchDrive(`${DRIVE_UPLOAD}/files?supportsAllDrives=true&uploadType=resumable&fields=id,name,webViewLink`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: fileName,
      parents: [safeFolder],
      mimeType
    })
  }, false);
  if (!init.ok) {
    const text = await init.text();
    throw new Error(`无法开始上传：${text || init.statusText}`);
  }
  const uploadUrl = init.headers.get("Location");
  if (!uploadUrl) throw new Error("Google Drive 未返回上传地址");
  if (!isTrustedGoogleUploadUrl(uploadUrl)) {
    throw new Error("Google Drive 返回了不可信的上传地址，已中止。");
  }

  const file = await putBlobWithProgress(uploadUrl, blob, mimeType, onProgress);
  return file;
}

function putBlobWithProgress(
  uploadUrl: string,
  blob: Blob,
  mimeType: string,
  onProgress?: (loaded: number, total: number) => void
): Promise<{ id: string; name: string; webViewLink?: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl);
    xhr.setRequestHeader("Content-Type", mimeType || "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (!onProgress) return;
      const total = event.lengthComputable ? event.total : blob.size;
      onProgress(event.loaded, total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as { id: string; name: string; webViewLink?: string });
        } catch {
          reject(new Error("上传完成但无法解析 Google Drive 响应"));
        }
        return;
      }
      reject(new Error(`上传失败：${xhr.responseText || xhr.statusText || xhr.status}`));
    };
    xhr.onerror = () => reject(new Error("上传失败：网络错误"));
    xhr.onabort = () => reject(new Error("上传已取消"));
    xhr.send(blob);
  });
}
