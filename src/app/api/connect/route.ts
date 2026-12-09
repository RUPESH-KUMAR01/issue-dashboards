import { AppError, connect, handle } from "@/lib/newrelic";

export const POST = handle(async (req) => {
  const { key } = await req.json().catch(() => ({}));
  // Header-safe characters only: the key is sent as an HTTP header.
  if (typeof key !== "string" || !/^[\w-]{10,200}$/.test(key)) throw new AppError("Enter a New Relic User API key");
  return connect(key);
});
