import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:net";

// No durable bearer file. After Host shutdown an old script cannot reach the issuing process.
// The queue is still the authority, including while a turn-end notification is in flight.
export class EditorPermits {
  private name = "";
  private server?: Server;
  private readonly issued = new Map<string, { attempt: string; expires: number; valid: () => boolean; used: Set<string> }>();

  revoke(attempt?: string) {
    if (!attempt) return;
    for (const [id, entry] of this.issued) if (entry.attempt === attempt) this.issued.delete(id);
    if (!this.issued.size && this.server) {
      this.server.close();
      this.server = undefined;
    }
  }

  issue(attempt: string, valid: () => boolean) {
    if (process.platform !== "win32") return "throw '当前受控执行脚本需要 Windows 命名管道。'";
    if (!this.server) {
      this.name = "amo-editmode-" + randomUUID();
      const server = createServer(socket => {
        socket.setTimeout(4000, () => socket.destroy());
        socket.on("error", () => socket.destroy());
        let input = "";
        socket.setEncoding("ascii");
        socket.on("data", data => {
          input += data;
          if (input.length > 128) { socket.destroy(); return; }
          if (!input.includes("\n") || socket.writableEnded) return;
          const [id, step] = input.trim().split(" ");
          const entry = id && this.issued.get(id);
          try {
            if (entry && step && /^(check|install|compile|test)$/.test(step) && !entry.used.has(step) && Date.now() < entry.expires && entry.valid()) {
              if (step !== "check") entry.used.add(step);
              socket.end("ok\n");
              return;
            }
          } catch { /* Lost store or ownership. Fail closed. */ }
          socket.end("expired\n");
        });
      });
      server.on("error", () => { if (this.server === server) this.server = undefined; });
      this.server = server.listen("\\\\.\\pipe\\" + this.name).unref();
    }
    const previous = [...this.issued].find(([, entry]) => entry.attempt === attempt);
    const id = previous && previous[1].expires > Date.now() ? previous[0] : randomUUID();
    const expires = Date.now() + 15 * 60_000;
    if (previous && id !== previous[0]) this.issued.delete(previous[0]);
    this.issued.set(id, { attempt, expires: previous?.[0] === id ? previous[1].expires : expires, valid, used: previous?.[1].used ?? new Set() });
    return String.raw`function Assert-AmoSlot([string]$step = 'check') {
    $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', '${this.name}', [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::Asynchronous)
    try {
      $pipe.Connect(3000)
      $request = [Text.Encoding]::ASCII.GetBytes('${id} ' + $step + [char]10)
      $pipe.Write($request, 0, $request.Length)
      $reader = [IO.StreamReader]::new($pipe)
      $reply = $reader.ReadLineAsync()
      if (!$reply.Wait(5000) -or $reply.Result -cne 'ok') { throw '占用已失效或本操作已启动。' }
    } finally { $pipe.Dispose() }
  }
  Assert-AmoSlot`;
  }
}
