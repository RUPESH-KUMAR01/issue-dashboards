import { handle, listIssues, session } from "@/lib/newrelic";

export const GET = handle(async (req) => {
  const account = Number(new URL(req.url).searchParams.get("account"));
  return listIssues(await session(account), account);
});
