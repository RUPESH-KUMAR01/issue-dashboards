import { buildDashboard, type BuildEvent } from "@/lib/agent";
import { AppError, handle, session } from "@/lib/newrelic";

export const maxDuration = 300;
export async function POST(req: Request) {
  let body: ReadableStream | undefined;
  const failed = await handle(async () => {
    const { account, issueId, question = null } = await req.json().catch(() => ({}));
    if (typeof account !== "number" || typeof issueId !== "string") throw new AppError("Missing account or issue");
    if (question !== null && (typeof question !== "string" || !question.trim() || question.length > 500)) throw new AppError("Ask a question of up to 500 characters");
    const s = await session(account);
    body = new ReadableStream({
      async start(out) {
        let open = true;
        const send = (e: BuildEvent) => { if (!open) return; try { out.enqueue(new TextEncoder().encode(JSON.stringify(e) + "\n")); } catch { open = false; } }; // the reader may have left
        try { await buildDashboard(s, account, issueId, question, send); }
        catch (e) {
          if (!(e instanceof AppError)) console.error(e);
          send({ t: "error", message: e instanceof AppError ? e.message : "Something went wrong on the server" });
        }
        if (open) out.close();
      },
    });
    return null;
  })(req);
  return body ? new Response(body, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } }) : failed;
}
