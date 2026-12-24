import { sqlGet, sqlRun } from "./sql-bridge";

const freeLimit = 3;

export async function remainingUses(id: number) {
  const row = await sqlGet<{ member: number; used: number }>(
    "SELECT member, used FROM playlist_ai_usage WHERE creator_id = ?", [id]
  );
  return row?.member ? null : Math.max(0, freeLimit - (row?.used ?? 0));
}

export async function hasCredit(id: number) {
  return Boolean(await sqlGet(
    "SELECT id FROM playlist_ai_orders WHERE creator_id=? AND tx IS NOT NULL AND spent=0 AND (reserved_until IS NULL OR reserved_until < ?) LIMIT 1",
    [id, Date.now()]
  ));
}

async function useCredit(id: number, generate: () => Promise<Response>) {
  const lease = crypto.randomUUID();
  const order = await sqlGet<{id: string}>(
    `UPDATE playlist_ai_orders SET lease=?, reserved_until=? WHERE id=(
      SELECT id FROM playlist_ai_orders WHERE creator_id=? AND tx IS NOT NULL
      AND spent=0 AND (reserved_until IS NULL OR reserved_until < ?) LIMIT 1
    ) RETURNING id`, [lease, Date.now() + 120_000, id, Date.now()]);
  if (!order) {
    return Response.json({ error: "No AI requests available. Use the manual form." },
      { status: 403, headers: { "X-AI-Remaining": "0" } });
  }
  let completed = false;
  try {
    const response = await generate();
    completed = response.ok;
    response.headers.set("X-AI-Remaining", "0");
    response.headers.set("X-AI-Credit", String(!completed || await hasCredit(id)));
    return response;
  } finally {
    await sqlRun("UPDATE playlist_ai_orders SET spent=?, lease=NULL, reserved_until=NULL WHERE id=? AND lease=?",
      [Number(completed), order.id, lease]);
  }
}

export async function withPlaylistUsage(id: number, generate: () => Promise<Response>) {
  // Reserve before contacting either provider. Concurrent tabs share the same limit.
  const reservation = await sqlGet<{ member: number; used: number }>(
    `INSERT INTO playlist_ai_usage (creator_id, used) VALUES (?, 1)
     ON CONFLICT(creator_id) DO UPDATE SET used = used + (1 - member)
     WHERE member = 1 OR used < ?
     RETURNING member, used`, [id, freeLimit]
  );
  if (!reservation) return useCredit(id, generate);
  if (reservation.member) return generate();
  let completed = false;
  try {
    const response = await generate();
    completed = response.ok;
    if (completed) response.headers.set("X-AI-Remaining", String(freeLimit - reservation.used));
    return response;
  } finally {
    if (!completed) {
      await sqlRun("UPDATE playlist_ai_usage SET used = used - 1 WHERE creator_id = ?", [id]);
    }
  }
}
