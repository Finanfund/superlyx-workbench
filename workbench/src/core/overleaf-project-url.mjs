const OVERLEAF_ORIGINS = new Set(["https://www.overleaf.com", "https://cn.overleaf.com"]);
const OVERLEAF_PROJECT_ID = /^[a-f0-9]{24}$/i;

export function parseOverleafProjectUrl(value) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    throw Object.assign(new Error("请输入完整的 Overleaf 项目链接。"), { code: "INVALID_OVERLEAF_URL" });
  }
  if (!OVERLEAF_ORIGINS.has(url.origin)) {
    throw Object.assign(new Error("仅支持 cn.overleaf.com 或 www.overleaf.com 的 HTTPS 项目链接。"), { code: "INVALID_OVERLEAF_URL" });
  }
  const match = url.pathname.match(/^\/project\/([a-f0-9]{24})\/?$/i);
  if (!match || !OVERLEAF_PROJECT_ID.test(match[1])) {
    throw Object.assign(new Error("Overleaf 链接必须指向 /project/<24 位项目 ID>。"), { code: "INVALID_OVERLEAF_URL" });
  }
  return { origin: url.origin, projectId: match[1].toLowerCase(), url: `${url.origin}/project/${match[1].toLowerCase()}` };
}
