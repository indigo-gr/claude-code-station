// The part of a stub fzf that plays fzf's --listen server: it waits for the
// one request bin/ccs's background scan sends when it ends, and prints that
// request's body (`trigger(<key>)` or `change-list-label(<text>)`) so the
// stub can act on it the way fzf would.
//   node fake_fzf_listen.mjs <socket path> [seconds to wait]
// Exit: 0 a body was printed / 3 the socket could not be made (a sandbox
// that refuses to bind a Unix socket, say) / 4 nothing arrived in time.
import { createServer } from "node:net";

const [path, waitArg] = process.argv.slice(2);
const seconds = Number(waitArg ?? 20);

const server = createServer((c) => {
  let buf = "";
  c.on("data", (d) => {
    buf += d.toString();
    const head = buf.indexOf("\r\n\r\n");
    if (head < 0) return;
    const len = Number(/content-length:\s*(\d+)/i.exec(buf.slice(0, head))?.[1] ?? 0);
    const body = buf.slice(head + 4);
    if (Buffer.byteLength(body) < len) return;
    process.stdout.write(body.slice(0, len || undefined));
    // fzf answers 200 and keeps listening; here one request is all we need.
    c.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    server.close();
    process.exit(0);
  });
  c.on("error", () => {});
});
server.on("error", () => process.exit(3));
// The open server holds the process; the timer ends the wait.
server.listen(path, () => setTimeout(() => process.exit(4), seconds * 1000));
