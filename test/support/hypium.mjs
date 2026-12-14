import { once } from "node:events";
import net from "node:net";

// The client sends the next request only after it has consumed the previous reply.
export async function serveAgent(t, onRequest, port = 0) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      if (pending) throw new Error("Incomplete Hypium request");
    });
    socket.on("error", error => { if (error.code !== "ECONNRESET") throw error; });
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      pending += chunk;
      if (!pending.endsWith("}")) return;
      let request;
      try { request = JSON.parse(pending); }
      catch (error) {
        // A chunk can stop at the end of a nested object. The envelope ends with the request ID.
        if (error instanceof SyntaxError && !pending.includes('"request_id":')) return;
        throw error;
      }
      pending = "";
      onRequest(socket, request);
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return server;
}
