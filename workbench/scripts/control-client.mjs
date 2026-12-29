import { createConnection } from "node:net";

export function requestControl(pipeName, action, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(pipeName);
    let text = "";
    const timer = setTimeout(() => socket.destroy(new Error("Workbench control request timed out.")), timeoutMs);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify({ action })}\n`));
    socket.on("data", (chunk) => { text += chunk; });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("close", () => {
      clearTimeout(timer);
      try {
        const response = JSON.parse(text.trim());
        if (!response.ok) throw new Error(response.error || "Workbench control request failed.");
        resolve(response);
      } catch (error) {
        reject(error);
      }
    });
  });
}
