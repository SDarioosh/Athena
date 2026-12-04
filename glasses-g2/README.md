# Athena on Even Realities G2 glasses

An [Even Hub](https://hub.evenrealities.com/docs/get-started/overview) app for the Even
Realities G2 smart glasses. On the glasses it shows your **Today** overview, **calendar**,
**to-dos** and **conversations** from Odysseus and Athena, and it **records conversations and
voice notes** from the glasses' four microphones into Athena.

There is no firmware to flash. G2 apps are web apps (HTML + TypeScript) that run inside the
Even Realities phone app's WebView. Through Even's SDK (`@evenrealities/even_hub_sdk`) they draw
text and lists on the glasses and read the touchpads and microphones. The glasses' own
firmware stays Even's.

```
G2 glasses ──BLE── Even app (phone) ── WebView: this app ──HTTPS (Tailscale)── Odysseus ── Athena
                                         ▲ touchpads, mic PCM        /api/codex/athena/*, calendar, todos
```

The app uses only routes the hub already has (the same ones as the phone relay and the PDAs),
with its own token from the hub's "Pair a phone" code:

| Screen | Hub route (scope) |
|---|---|
| Today | `GET /api/codex/insight/today` (insight:read), calendar, to-dos, latest conversation |
| Calendar (7 days) | `GET /api/codex/calendar/events` (calendar:read) |
| To-dos, tick off | `GET`/`POST /api/codex/todos` (todos:read/write); Athena's open action items when the hub has no checklists (`/api/codex/athena/action-items`, athena:read/write) |
| Conversations, one conversation (its transcript until Athena has summarized it) | `GET /api/codex/athena/conversations[/{id}[/transcript]]` (athena:read) |
| Record conversation, Voice note | `POST /api/codex/athena/chunk` (`codec=wav`, `kind` conversation or note), `POST …/sessions/{id}/end` (athena:ingest) |
| Pairing | `POST /api/pair/redeem` |

A hub from before the Athena names answers only `/api/codex/sound/*`: the app falls back to it
on a 404 once, as the phone relay does.

## On the glasses

| Gesture (temple or R1 ring) | Does |
|---|---|
| swipe up / down | move in a list, or turn a page |
| tap | open; start or stop recording; tick a to-do off (asks once) |
| double tap | back; on Home, the system's "exit?" dialog |

Home's rows show the next event today (`Today · next 14:30 Standup`) and the open to-dos
(`To-dos (3)`), fetched again every 5 minutes; an open Today or Calendar is fetched again
just as often, and when the Even app comes back to the foreground. A list longer than the
firmware's 20 rows turns pages with `‹ Previous` / `Next ›` rows (to-dos) or `‹ Newer` /
`Older ›` rows (conversations). When a screen can't load, it says why and a tap tries again.
When the hub can't be reached, Today says so instead of showing an empty day. Every list row
is cut to 63 UTF-8 bytes: the firmware rejects a whole list with one longer row.
Today keeps each event and to-do to one line (all-day events included, in time order; more
than four events say how many more are under Calendar). A to-do is only shown ticked off
once the hub says it did it. While a recording is saving, its screen says why it's waiting
(for example, the hub can't be reached) and keeps trying.

Recording: 16 kHz mono PCM from the glasses goes to Athena as 30-second WAV chunks, the same
format as the Echo, so Athena processes it like any other recording (VAD, whisper,
diarization, summary). Recording keeps going if you go back to other screens (the header
shows `● REC 01:23`, and Home shows one `● Recording …` row in place of the two record
rows). It stops when you tap Stop, or when Athena answers `stop` (trailing silence, or the
longest session). On the "saved" screen a tap goes back, so a stray tap can't start another
recording. Chunks that can't be sent wait in memory and are retried.
After about 20 minutes of failed uploads the recording stops, so audio isn't lost without you
knowing. Voice notes are `kind=note`, so the hub files their to-dos like the watch's.

## Owner setup

1. **Reach the hub from the phone.** The phone runs Tailscale, and Odysseus has an HTTPS
   address on the tailnet (for example `https://odysseus.<tailnet>.ts.net`).
2. **Allow the app's origin in Odysseus (CORS).** The WebView is a real browser, so the hub
   must allow the app's origin in `ALLOWED_ORIGINS`. Odysseus' compose file reads it from the
   hub checkout's `.env`; it's comma-separated, and the default is
   `http://localhost,http://127.0.0.1`. Open the app on the phone. Its page shows "Odysseus
   must allow this app's origin: …". Add that value to the defaults (the owner does this),
   then redeploy with `scripts/fork_deploy.sh deploy`. During development the origin is your
   dev server's (for example `http://192.168.1.20:5173`).
3. **Build and install:**
   ```bash
   cd glasses-g2 && npm ci
   ATHENA_HUB_URL=https://odysseus.<tailnet>.ts.net npm run pack   # → athena.ehpk
   ```
   `ATHENA_HUB_URL` goes into the package's network whitelist. It's written to
   `app.packed.json`, never to `app.json`. Then install the package with Even's CLI
   (`npx evenhub login`, `create`/`upload`, `promote <version> --to beta`), or during
   development load the dev server from a QR code (`npm run dev -- --host 0.0.0.0`, then
   `npx evenhub qr`).
4. **Pair:** in Odysseus open Settings → Integrations → Pair a phone and copy the link
   (`odysseus-pair:v1?url=…&code=…`). Paste it into the app's page on the phone, tap **Pair**,
   then **Test connection**. The token ("Phone relay <date>" in the hub's API tokens) is kept
   in the Even app's storage. **Unpair** forgets it. Revoke the token in the hub to cut the
   glasses off.

## Develop and test without glasses

Unit tests (no glasses, no hub):

```bash
npm ci
npm run typecheck && npm test    # 63 tests: recorder, hub client, screens, navigation
```

Even's official simulator (`@evenrealities/evenhub-simulator`, installed as a dev
dependency) renders the G2 display with the firmware's font and takes touchpad input. It has
an HTTP automation API. On Linux it needs WebKitGTK and a display:

```bash
sudo apt-get install -y libwebkit2gtk-4.1-0 libsoup-3.0-0 xvfb pulseaudio pulseaudio-utils libasound2-plugins
Xvfb :99 -screen 0 1600x1000x24 &      # headless; skip on a desktop
export DISPLAY=:99
npm run dev &                          # http://127.0.0.1:5173
```

A virtual microphone, so recording can be tested with a WAV file:

```bash
pulseaudio --daemonize=yes -n --load=module-native-protocol-unix \
  --load="module-null-sink sink_name=fakemic rate=16000 channels=1" --load=module-always-sink
pactl set-default-source fakemic.monitor
printf 'pcm.!default { type pulse }\nctl.!default { type pulse }\n' > ~/.asoundrc
```

Against the sandbox stack (hub `docs/fork/sandbox.md`: Athena and Odysseus on `:7010`,
started with `ALLOWED_ORIGINS=http://localhost,http://127.0.0.1,http://127.0.0.1:5173`),
make a pairing link as the sandbox admin and start the simulator with it.
`?pair=<link>` pairs on load, and `?debug=1` logs each screen's text for the automation:

```bash
LINK=$(curl -s -b cookies.txt -X POST 127.0.0.1:7010/api/modules/athena/pair \
  -H 'content-type: application/json' -d '{"url":"http://127.0.0.1:7010"}' | jq -r .link)
npx evenhub-simulator --no-glow --aid alsa:default --automation-port 9898 \
  "http://127.0.0.1:5173/?debug=1&pair=$(jq -rn --arg l "$LINK" '$l|@uri')" &
python3 scripts/sim_e2e.py --out test-output --speech fictional-note-16k.wav
```

`sim_e2e.py` goes through every screen with the simulator's touchpad input and checks each
screen's text. It saves a glasses screenshot of each one to `test-output/`, ticks a to-do
off, opens a conversation and turns its page. It also records a voice note: it plays the WAV
into the virtual mic, stops, and checks that the recording reached Athena. Make the speech
with Piper (fictional text only), as in the hub's sandbox "Voice barge-in" section.

### What the simulator can't show (check on the real glasses)

- The Even app's real WebView origin for an installed `.ehpk` (step 2 above), and Tailscale
  from the phone.
- Recording with the phone's screen off or the Even app in the background: whether the
  WebView keeps running and the mic keeps streaming. Also the BLE throughput of continuous mic
  audio next to display updates.
- List scrolling: in the simulator a rebuilt list sometimes keeps the previous list's scroll
  offset. The firmware scrolls lists natively.
- The system exit dialog, R1 ring input (`eventSource`), and the glasses' battery and wear
  status (the simulator doesn't send them).
- Readability of the 4-bit green font outdoors, and the line breaks of long titles.

## Files

- `src/main.ts`: boot; the phone page (pairing); wires the bridge, the display, the recorder
  and the app.
- `src/app.ts`: screens, navigation and gestures (no SDK; tested with fakes).
- `src/screens.ts`: the text of every screen (pure), with the 576×288 layout.
- `src/glasses.ts`: View → SDK containers (one-time startup page, flicker-free text updates,
  rebuilds for lists), serialized bridge calls, and bridge events → inputs.
- `src/recorder.ts`, `src/wav.ts`: microphone PCM → 30 s WAV chunks → hub, retries, stop.
- `src/hub.ts`: the hub client (token in the header only; old-route fallback);
  `src/settings.ts`: the pairing link and the Even app's storage.
- `src/text.ts`, `src/format.ts`: wrapping and paging with Even's font metrics
  (`@evenrealities/pretext`), dates.
- `scripts/pack.mjs`: `.ehpk` with the hub in the whitelist; `scripts/sim_e2e.py`: the
  simulator run.
