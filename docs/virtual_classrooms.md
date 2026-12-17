# Virtual Classrooms with LiveKit

The Virtual Classrooms platform enables dynamic, standalone virtual classrooms built on shared platform infrastructure (LiveKit SFU + Supabase DB/Auth). Decoupled from the main playground user authentication, any student or substitute teacher can join a classroom using only an invite link and display name.

---

## 🚀 Key Features

### 1. Guest Entry and Host Authority
- **Unauthenticated Entry**: Guests can join any active classroom by opening the invite link (`/classroom/:roomCode`) and entering a display name.
- **Server-issued Hosts**: Authenticated teachers and admins receive host authority in their LiveKit token. Host metadata is issued and updated only by the application server.
- **Persistent Co-hosts**: Promoting a connected participant now sends a one-time enrollment secret directly to that participant over a targeted LiveKit data packet. The browser exchanges it for a one-year, opaque `HttpOnly` cookie; no secret appears in the classroom URL. Future visits receive a stable delegated LiveKit identity and full room-management scopes.
- **Scoped Server Authority**: Delegates can change student chat, whiteboard, microphone, camera, and screen-share settings; promote another co-host; and remove a participant through server-authorized endpoints. They cannot end or archive the persistent classroom.

### 2. High-Quality Video, Audio & Presentation Stage
- **LiveKit SFU Integration**: High-definition video/audio streaming with active speaker highlight badges and dynamic grid layouts.
- **Screen Share Focus**: Dedicated presentation stage when a host or permitted student shares their screen.
- **Microphone & Camera Toggles**: Media controls with visual status indicators.
- **Robust Hardware Init**: Safely handles missing camera/mic hardware or browser permission blocks (`Starting videoinput failed`) without blocking room connection.
- **Connection Timeout Race**: WebRTC connection is raced with a 10s timeout to prevent page freezes when PeerConnection negotiation fails.
- **Exclusive Presenter**: One server-authorized participant publishes the presentation track. The classroom creator starts with ownership, may transfer or reclaim it, and disconnected presenters receive a 15-second reconnect grace period before deterministic host handoff.
- **Local Material Library**: Presenter files stay in the presenter browser, with a 12-hour IndexedDB recovery cache and a thumbnail material picker. Hiding the room-wide media board retains each item’s page, zoom, pan, time, rate, and volume.
- **Static Document Conversion**: PDF, PPT, and PPTX files are temporarily converted to page images by the isolated Railway `document-converter` service. Jobs are limited to 50 MB/150 pages and deleted after download or expiry.

### 3. Integrated Excalidraw Whiteboard
- **Collaborative Real-time Board**: Each active drawing session (`class-draw-{roomCode}`) has one canonical Yjs document held by the game server. Permitted drawers send deltas to that server, which applies and broadcasts them; LiveKit is reserved for media, chat, and room controls.
- **Reliable Join and Reconnect**: On every connection, the server sends the full canonical state through `DRAWING_SYNC`. The canvas renders it before acknowledging readiness through `DRAWING_SYNC_ACK`, and the server does not accept live deltas from that socket until the acknowledgement. This keeps late joiners and refreshed browsers from replacing the current board with empty or stale state.
- **Viewport Focus Sync & Lock**:
  - The teacher's scroll position and zoom level are synchronized to all students in real-time.
  - Students without drawing privileges have their board locked to the host's view, preventing them from panning or zooming away from the teacher's focus point.
- **Clean Whiteboard UI**: Hides all redundant top bars, headers, and footer statistics to maximize board real estate inside the classroom.
- **Durable Active State**: The drawing `game_sessions.game_state` is a periodic and lifecycle checkpoint of the server's live board, used to rebuild it after a game-server restart. It is not used to hydrate active joins. Explicit clears are persisted immediately, and the board is cleared when the classroom ends.
- **Classroom-only Access**: The RTC service issues a signed, classroom-scoped board capability for each admitted participant. It can join only that active classroom's hidden drawing session, never an ordinary game. Classroom boards are excluded from Playground resume discovery and recess-end eviction; ordinary child game sockets retain the normal recess gate.

### 4. Comprehensive Host Control Panel
- **Grant Host Status**: Promote substitute teachers / co-presenters to server-backed in-room Hosts.
- **Kick Participant (`הוצא מהכיתה`)**: Removes the participant through LiveKit's server API and revokes their current room token, rather than relying on a client-side disconnect request.
- **Host-Permission Gated Student Chat**: Chat disabled by default for students, unlocked only with host permission.
- **Host-Permission Gated Screen Share**: Screen sharing locked by default for non-hosts, unlocked only with host permission. The backend updates participant publish-source permissions immediately when the setting changes.
- **Mute All Students (`השתק את כל התלמידים`)**: Global microphone mute trigger.
- **Lower All Hands (`הורד כל הידיים`)**: Clear hand raises.
- **End Classroom (`סים שיעור וסגור כיתה`)**: Authenticated teacher/admin action that terminates the session, deletes LiveKit room memory, and completes the drawing session.

### 5. Admin Monitoring, Spectating & Room Lifecycle (`/admin`)
- **Real-time Active Classrooms Monitor**: Displays active classroom count, titles, hosts, and room codes.
- **🕵️ Invisible Spectate (Stealth Mode)**: Join as a hidden observer (`spectate=invisible`) with camera and mic disabled, completely filtered from grids and lists.
- **👁️ Visible Spectate**: Join as an official supervisor with an Admin Badge (`spectate=visible`).
- **Room Persistence**: Configure classrooms as temporary (`⏳ זמנית`) or permanent (`📌 קבועה`). Permanent rooms are protected from cleanup.
- **Automated Background Cleanup (Cron)**: A 6-hour Node.js server interval removes non-persistent rooms that ended or have stale `last_activity`, then clears matching drawing sessions and LiveKit rooms.
- **Manual Cleanup Button (`🧹 ניקוי כיתות ישנות`)**: Authenticated administrators run the same cleanup with a validated 1-365-day threshold.
- **Security Check Optimization**: Short-circuits admin validations when `?spectate=...` is absent, preventing unnecessary external database lookups and optimizing connection speeds.

---

## 🛠️ Codebase Layout

| Layer | File / Component | Description |
|---|---|---|
| **Database** | `supabase/migrations/` | Schema/RLS for classrooms plus server-only delegate, enrollment, and cookie-session records |
| **Backend API** | `apps/classroom-server/src/livekitService.ts` | LiveKit classroom token issuance, permission synchronization, removal, cleanup, and trusted enrollment delivery |
| **Backend API** | `apps/classroom-server/src/routes.ts` | Classroom token, delegate activation, settings, removal, promotion, lifecycle, and cleanup routes |
| **Document converter** | `apps/document-converter/` | Ephemeral LibreOffice/Poppler document rasterization and ZIP packaging |
| **Frontend UI** | `apps/web/src/pages/ClassroomPage.tsx` | Interactive classroom page: authenticated lifecycle calls, server-issued host controls, and Socket.IO board hydration |
| **Frontend UI** | `apps/web/src/pages/TeacherPage.tsx` | Teacher tab for creating classrooms (scoped to creator `teacher_id`) & copying links |
| **Frontend UI** | `apps/web/src/pages/AdminPage.tsx` | Admin tab for real-time monitoring, stealth modes, persistence toggles, and manual cleanup |
| **Frontend UI** | `apps/web/src/games/drawing/DrawingCanvas.tsx` | Yjs state sync, authoritative clear revision handling, and viewport controls |
| **Routing** | `apps/web/src/App.tsx` | Public route `/classroom/:roomCode` |

## Deployment note

The source now runs in the independent [classroom service](../apps/classroom-server/README.md).
Build the web app with `VITE_CLASSROOM_SERVER_URL` and deploy the service separately.
The workspace extraction is local; hosted routing, webhook delivery and browser
qualification still require verification before production cutover.

The classroom page must call the RTC service from an allowed `CORS_ORIGIN` with credentials enabled. In production, serve the web app and RTC service from the same site (or a same-site subdomain) so browsers retain the secure delegate cookie. The cookie is `HttpOnly`, `Secure`, `SameSite=None` in production, and is accepted only by delegate endpoints with an allow-listed browser `Origin`.

Deploy `apps/document-converter/Dockerfile` as a separate one-replica Railway service. Set the same `DOCUMENT_CONVERTER_SHARED_SECRET` on it and `classroom-server`, set `DOCUMENT_CONVERTER_URL` on `classroom-server`, and allow the Vercel classroom origin through the converter’s `CORS_ORIGIN`. The service needs ephemeral disk only; horizontal replicas require a shared job store and are intentionally unsupported.

The converter propagates the classroom request correlation ID inside its signed ticket. Railway logs identify conversion jobs by job ID, document name, classroom room code, and format, but never record tickets, result access tokens, or document contents.

### Classroom security logging deployment

Configure LiveKit to POST webhooks to the publicly reachable
`https://<classroom-server-host>/webhooks/livekit` endpoint. For LiveKit Cloud,
use Settings → Webhooks and select a signing API key matching this service's
`LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`. The browser's ability to join a room
does not establish that webhook delivery is configured. Use the dashboard's test
event action, then verify real `participant_joined` and `participant_left`
deliveries receive 2xx responses. See
https://docs.livekit.io/intro/basics/rooms-participants-tracks/webhooks-events/.
The webhook URL must target `classroom-server`, not the drawing `game-server`.

Search `classroom-server` logs for `CLASSROOM_PARTICIPANT_LEFT` after both the
Leave Class button and closing a tab. Webhooks log `evidenceSource=webhook`;
the 30-second LiveKit polling fallback logs `evidenceSource=reconciliation`
once a previously observed or recorded participant is absent. Tab closure may
also wait for LiveKit's disconnect detection. Polling cannot guarantee evidence
of visits occurring entirely between polls; webhook delivery remains necessary.
Missing webhook delivery cannot be diagnosed solely from a board socket's
disconnect log. Neither a leave button click nor a board socket disconnect is
treated as proof of media-room departure.

Set `CLASSROOM_CLIENT_IP_SOURCE=railway` on `classroom-server` only for requests
entering through Railway public HTTP ingress. Railway documents `X-Real-IP` as
the client address: https://docs.railway.com/networking/public-networking/specs-and-limits.
This mode trusts that header; restrict private/direct paths to the classroom
endpoint so a caller cannot bypass ingress and supply its own header. Do not use
this mode behind additional proxies without verifying which address is supplied.
The existing Express proxy setting is not the source of security-log IPs.

For a deployment accepting client connections directly without proxies, select
`direct` (socket peer only; forwarding headers ignored). The default is
`unavailable`: classroom outcomes still log, but no IP is asserted. Missing,
malformed, multi-address or scoped-address inputs also produce
`context.ipStatus=unavailable`; arbitrary forwarded headers are never a fallback.
Invalid source configuration stops startup.

Before relying on IP evidence, test from two known external networks and send
forged `X-Real-IP` and `X-Forwarded-For` headers through the public endpoint. Verify
the logged address remains the real external address, IPv4/IPv6 behave as
expected, and direct/private callers cannot impersonate public ingress. This is
a deployment acceptance check, not something local unit tests can establish.
Also verify token issuance links to actual join/leave records through
`context.admissionId`, re-entry blocks are visible, and secrets/content are absent.
Hosting/log-drain retention and authorized school-staff access apply to these
records; the application creates no IP database copy. See `docs/LOGGING.md` for
event fields and investigation filters.

## Recovery and operational checks

- **Connection.** A transient LiveKit reconnect keeps the room UI and displays reconnecting state. A terminal disconnect releases the join UI for another attempt. Test a brief interruption separately from a permanent drop, teacher removal or class end. Check actual media after signaling resumes.
- **Visibility.** The server persists visibility and records the audit before broadcasting. The visibility response reports `delivery` as `sent` or `empty`. After an unavailable or missing-room error, [the notifier](../apps/classroom-server/src/livekitService.ts) accepts a missing room or confirms zero participants. An active room or failed lookup preserves the error. Check persisted state before retrying a failed notification. On rejoin verify the presenter and visibility.
- **Publishing.** The publisher checks the room during track publication and before announcing the presentation. A failed attempt stops tracks and cleans up. Interrupt a publish during reconnect and verify that the audience receives the intended media after recovery.
- **Drawing.** The game server emits `DRAWING_INITIAL_SYNC_DELAYED` or `DRAWING_RECOVERY_SYNC_DELAYED` at 15 seconds without an acknowledgement. Match the warning to a later completion or disconnect and check `delayed`. A matching late acknowledgement can still complete sync. Duplicate acknowledgements are ignored. Count one outcome per sync attempt.

These are code paths to verify during rollout. See [production troubleshooting](production-troubleshooting.md) for evidence sources and correlation limits.
