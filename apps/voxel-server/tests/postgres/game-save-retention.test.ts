import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { json, literal, PostgresTestDatabase } from "../helpers/postgres.ts";

const db = new PostgresTestDatabase();
after(() => db.close());
db.installSessionControls();
db.exec(`ALTER TABLE public.game_sessions ADD COLUMN classroom_id uuid, ADD COLUMN game_state jsonb`);

const snapshot = { status: "won", winner: "X", board: ["X"] };
const pausedSessionAtAge = (hours: number, classroomId: string | null = null) => {
  const id = db.session();
  db.exec(`UPDATE public.game_sessions SET status='paused', game_state=${json(snapshot)},
    last_activity=now()-make_interval(hours => ${hours}),
    classroom_id=${classroomId ? literal(classroomId) : "NULL"}
    WHERE id=${literal(id)}`);
  return id;
};
const legacyRecent = pausedSessionAtAge(719);
const legacyExpired = pausedSessionAtAge(721);
const classroom = pausedSessionAtAge(721, randomUUID());
const legacyCompleted = db.session();
db.exec(`UPDATE public.game_sessions SET status='completed', game_state=${json(snapshot)},
  last_activity=now()-interval '25 hours' WHERE id=${literal(legacyCompleted)}`);

db.exec(`CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;
  CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM public.admin_profiles WHERE id = auth.uid())
  $$;`);
for (const migration of [
  "20260610160000_audit_log_correlation_id.sql",
  "20261201160000_game_save_retention.sql",
  "20261201161000_align_admin_game_expiry.sql",
]) {
  db.exec(readFileSync(new URL(`../../../../supabase/migrations/${migration}`, import.meta.url), "utf8"));
}

const session = (id: string) => db.value(`SELECT to_jsonb(s) FROM public.game_sessions s WHERE id=${literal(id)}`);
const cleanup = () => db.exec("SELECT public.cleanup_game_saves()", "service_role");

test("expires legacy pauses after 30 days and completed payloads after 24 hours", () => {
  const recent = db.session();
  db.exec(`UPDATE public.game_sessions SET status='completed', game_state=${json(snapshot)},
    ended_at=now()-interval '23 hours', last_activity=now()-interval '31 days'
    WHERE id=${literal(recent)}`);

  for (const role of ["anon", "authenticated"]) {
    assert.throws(() => db.exec("SELECT public.cleanup_game_saves()", role));
  }
  cleanup();
  assert.equal(session(legacyRecent).status, "paused");
  assert.equal(session(classroom).status, "paused");
  assert.equal(session(legacyExpired).status, "completed");
  assert.ok(session(legacyExpired).ended_at);
  assert.deepEqual(session(legacyExpired).game_state, snapshot);
  assert.deepEqual(session(recent).game_state, snapshot);
  assert.equal(session(legacyCompleted).status, "completed");
  assert.equal(session(legacyCompleted).game_state, null);
  assert.equal(session(legacyCompleted).game_result.winner, "X");
  assert.equal(Object.hasOwn(session(legacyCompleted).game_result, "board"), false);
  cleanup();
  assert.equal(session(legacyCompleted).game_result.winner, "X");
});

test("room activity preserves a pause clock and a rematch starts a new one", () => {
  const row = db.session();
  const update = (fields: string) => db.exec(`UPDATE public.game_sessions SET ${fields} WHERE id=${literal(row)}`);
  update("status='paused'");
  const originalPause = session(row).paused_at;
  assert.ok(originalPause);
  update("last_activity=now()+interval '1 hour', paused_at=now()+interval '1 hour'");
  assert.equal(session(row).paused_at, originalPause);
  update("status='completed', game_state='{}'");
  assert.ok(session(row).ended_at);
  update(`status='playing', ended_at=NULL, game_state=${json(snapshot)}`);
  assert.equal(session(row).paused_at, null);
  cleanup();
  assert.deepEqual(session(row).game_state, snapshot);
  update("status='paused', last_activity=now()-interval '2 days'");
  assert.notEqual(session(row).paused_at, originalPause);
  assert.equal(session(row).paused_at, session(row).last_activity);
});

test("admin expiry shares the pause deadline and starts the completed-save clock", () => {
  const admin = randomUUID();
  const recentPause = pausedSessionAtAge(48);
  const expiredPause = pausedSessionAtAge(721);
  const allocatedVoxel = pausedSessionAtAge(721);
  const staleWaiting = db.session();
  const classroomBoard = db.session();
  db.rpc("voxel_acquire_room", { p_session: allocatedVoxel, p_owner: randomUUID() });
  db.exec(`INSERT INTO public.admin_profiles(id) VALUES (${literal(admin)});
    UPDATE public.game_sessions SET last_activity=now() WHERE id=${literal(expiredPause)};
    UPDATE public.game_sessions SET last_activity=now()-interval '25 hours' WHERE id=${literal(staleWaiting)};
    UPDATE public.game_sessions SET status='playing', invitation_code='class-draw-fixture',
      last_activity=now()-interval '25 hours' WHERE id=${literal(classroomBoard)};`);

  const adminExpiry = (subject: string) => JSON.parse(db.exec(`
    SET LOCAL request.jwt.claim.sub = ${literal(subject)};
    SELECT public.admin_expire_old_sessions(24);`, "authenticated"));
  assert.throws(() => adminExpiry(randomUUID()), /forbidden/);
  assert.throws(() => db.exec("SELECT public.expire_paused_game_saves(true)", "authenticated"));
  assert.deepEqual(adminExpiry(admin), { completed_sessions: 2 });
  assert.equal(session(recentPause).status, "paused");
  assert.equal(session(classroom).status, "paused");
  assert.equal(session(classroomBoard).status, "playing");
  assert.equal(session(allocatedVoxel).status, "paused");
  assert.equal(session(staleWaiting).status, "completed");
  assert.equal(session(expiredPause).status, "completed");
  assert.ok(session(expiredPause).ended_at);
  assert.deepEqual(session(expiredPause).game_state, snapshot);

  cleanup();
  assert.equal(session(allocatedVoxel).status, "completed");
  assert.equal(session(recentPause).status, "paused");
  assert.deepEqual(session(expiredPause).game_state, snapshot);
  db.exec(`UPDATE public.game_sessions SET ended_at=now()-interval '25 hours' WHERE id=${literal(expiredPause)}`);
  cleanup();
  assert.equal(session(expiredPause).game_state, null);
  assert.equal(session(expiredPause).game_result.winner, "X");
});

test("the Voxel collector releases completed checkpoints and preserves chat and live leases", () => {
  const room = db.session(), owner = randomUUID();
  const lease = db.rpc("voxel_acquire_room", { p_session: room, p_owner: owner });
  const ownership = { p_session: room, p_world: lease.worldId, p_owner: owner, p_epoch: lease.epoch };
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const digest = hash("fixture manifest");
  const object = { key: `v1/${hash(lease.worldId)}/${digest}.json`, sha256: digest, bytes: 16 };
  const prepared = db.rpc("voxel_prepare_object", { p_object: object });
  assert.equal(db.rpc("voxel_complete_object", { p_key: object.key, p_token: prepared.token }), true);
  assert.equal(db.rpc("voxel_commit_checkpoint", {
    ...ownership, p_previous: 0,
    p_pointer: { ownerEpoch: lease.epoch, sequence: 1, object }, p_objects: [object],
  }), true);

  const chatId = randomUUID();
  db.exec(`INSERT INTO public.voxel_chat_messages(session_id, id, sequence, sender_id, sender_name, message)
    VALUES (${literal(room)}, ${literal(chatId)}, 1, ${literal(owner)}, 'Student', 'Fixture chat');
    UPDATE public.voxel_objects SET created_at=now()-interval '25 hours', protected_until=now()-interval '1 hour'
    WHERE world_id=${literal(lease.worldId)};
    UPDATE public.game_sessions SET status='completed', ended_at=now()-interval '23 hours' WHERE id=${literal(room)};`);
  db.rpc("voxel_release_room", ownership);
  assert.equal(db.rpc("voxel_prune_checkpoints", {}), 0);

  db.exec(`UPDATE public.game_sessions SET ended_at=now()-interval '25 hours' WHERE id=${literal(room)};
    UPDATE public.voxel_worlds SET lease_expires_at=now()+interval '1 hour' WHERE session_id=${literal(room)};`);
  assert.equal(db.rpc("voxel_prune_checkpoints", {}), 0);
  db.rpc("voxel_release_room", ownership);
  assert.equal(db.rpc("voxel_prune_checkpoints", {}), 1);
  assert.equal(db.rpc("voxel_prune_checkpoints", {}), 0);
  assert.equal(db.value(`SELECT checkpoint_sequence FROM public.voxel_worlds WHERE session_id=${literal(room)}`), 0);
  assert.equal(db.value(`SELECT message FROM public.voxel_chat_messages WHERE id=${literal(chatId)}`), "Fixture chat");
  assert.equal(db.rpc("voxel_claim_garbage", {})[0].key, object.key);
});
