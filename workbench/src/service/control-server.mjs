import { createServer } from "node:net";

export class WorkbenchControlServer {
  constructor({ openUrl, stop }) {
    this.openUrl = openUrl;
    this.stop = stop;
    this.server = null;
    this.pipeName = null;
  }

  async start(pipeName) {
    if (this.server) return { running: true, pipeName: this.pipeName };
    this.pipeName = pipeName;
    this.server = createServer((socket) => {
      let text = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        text += chunk;
        if (text.length > 8192) socket.destroy();
        if (!text.includes("\n")) return;
        try {
          const request = JSON.parse(text.slice(0, text.indexOf("\n")));
          if (request.action === "open") socket.end(`${JSON.stringify({ ok: true, url: this.openUrl() })}\n`);
          else if (request.action === "stop") {
            socket.end(`${JSON.stringify({ ok: true, stopping: true })}\n`);
            setImmediate(() => this.stop());
          } else socket.end(`${JSON.stringify({ ok: false, error: "Unknown control action." })}\n`);
        } catch (error) {
          socket.end(`${JSON.stringify({ ok: false, error: error.message })}\n`);
        }
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(pipeName, resolve);
    });
    return { running: true, pipeName };
  }

  async close() {
    if (!this.server) return { stopped: false };
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => server.close(resolve));
    this.pipeName = null;
    return { stopped: true };
  }
}
