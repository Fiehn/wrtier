# Spike: one Work's Changes between two Devices through iroh, measured against Syncthing

Throwaway code for issue 01 of Device sync (`.scratch/wrtier-sync/issues/01-throwaway-test.md`,
[ADR 0026](../../docs/adr/0026-device-sync-sends-changes-between-devices-beside-syncthing.md)).
It answers whether iroh is good enough to build Device sync on. The results and the go/no-go go
in the issue's Comments.

It's a small Tauri app for Windows and Android with a plain text box for an editor. The text box
drives the History engine itself (the repository's root crate), so the Changes sent are the
app's real ones. A Change is made when a typing burst closes, 5 s after the last keystroke, as
in the app. Each Device keeps the Work's History in a `.db` file, as the app does.

There are two ways to carry the Changes, so both are measured with the same editor on the same
networks:

- **iroh**: a Change is sent to the other Device as soon as it's made, encoded compactly. On
  connecting, each side first sends what the other lacks. Arriving Changes are applied and saved
  into the History.
- **Syncthing folder**: the History lives in a Syncthing folder and Syncthing carries the file.
  The spike looks for outside writes and takes them in the way the app does: Conflict copies
  merged, new Changes read and applied, and this Device's own Changes saved again if the arriving
  file lacks them. iroh stays connected in this mode, but only for the clock pings that time the
  arrivals.

It's built like the app where that matters for stutter
([ADR 0025](../../docs/adr/0025-one-app-lock-with-commands-on-the-main-thread.md)): one lock over
all state, typing's commands synchronous on the main thread, and taking Changes in on a worker
under the same lock. The lock's waits and holds are measured.

It is not Device sync. It has no bundles (issue 02), no sealing (16), no Invites, and no
care for crafted input. It only syncs with the one peer it is paired with.

## Building and running

Everything happens in this folder. It's its own Cargo workspace, outside the app's.

```sh
npm install
npx tauri dev                                         # Windows
npx tauri build                                       # Windows, release (installer in src-tauri/target/release/bundle)
npx tauri android build --apk --target aarch64       # Android; install the APK with adb install -r <apk>
```

The Android project in `src-tauri/gen/android` was made with `tauri android init`, with one line
added: "All files access" (`MANAGE_EXTERNAL_STORAGE`), which only Syncthing mode needs.

The tests (`cd src-tauri && cargo test`) check the wire format, and two Devices exchanging
Changes in both directions, through iroh on one machine and through copied files and a Conflict
copy.

Each Device keeps its settings, its iroh key and Device ID, its iroh History (`work.db`) and the
connection record (`connections.jsonl`) in the app's data folder. On Windows that's
`%APPDATA%\com.rasmu.spikeiroh`. On Android it's private to the app, so read the phone's results
on the PC with **Peer's results**.

## The test

### 1. Pair

1. Start the app on both Devices. In **Settings**, give each a name ("PC", "Phone") and say which
   network it's on ("home wifi", "mobile data"). Change the network label whenever you change
   network: the relay record counts connections by it.
2. On the PC, open **This Device's ID**. Scan the code with the phone's camera (Google Lens can
   copy the text), and paste it into the phone's **Peer ID**. Save.

The phone dials the PC and redials when the connection drops. The PC accepts only the phone from
then on. The status line shows whether the connection is direct or through the relay, its round
trip, and the clock offset between the two Devices.

To start from a real Work, point the PC's **History for iroh** at a *copy* of one of its `.db`
files (never the Vault's own file). The phone then starts empty and gets the whole History when
they first connect. That transfer is reported separately, as "catching up".

### 2. Speed, stutter and bytes through iroh

1. With the phone on mobile data and the PC at home, press **Reset measuring** on both.
2. Write for a few minutes on the PC, then on the phone, then on both at once. Include pauses,
   because a Change is made only when a burst closes.
3. On the PC, press **Results**, then **Peer's results** for the phone's. Copy both into the
   issue.
 
### 3. The same through Syncthing

1. Share a new Syncthing folder between the two Devices that holds nothing else, such as `spike`.
   Pause the other folders the two Devices share, so Syncthing's byte counts are this folder's
   alone. Leave the folder's other settings at their defaults, since those are what the Author
   lives with today. Note its "Watch for changes" delay in the results (10 s by default).
2. On the phone, grant **All files access** to spike_iroh (Settings → Apps → spike_iroh).
3. In both apps' **Settings**, set **History in a Syncthing folder** to a `.db` inside it, such as
   `C:\Sync\spike\work.db` or `/storage/emulated/0/Sync/spike/work.db`, and choose **a Syncthing
   folder**. To compare on the same Work, put a copy of the same Work's `.db` there.
4. On the PC, fill in **Syncthing API key** (Syncthing → Actions → Settings → General). The
   spike then reads Syncthing's byte totals at Reset and at Results. It reads only plain
   `http://`, which is the desktop default. The phone's numbers aren't needed, because the
   PC's totals count both directions.
5. Reset on both, write the same way as in step 2, and copy the Results.

### 4. Packet capture: is it encrypted?

Use **Type a canary**: it types `WRTIER-CANARY-XXXXXX` into the Work, and that text then travels
in a Change. A capture of the traffic must not contain it.

**Direct.** Capture on the PC's network interface with Wireshark, filter `udp`, while the
Devices are connected directly (on the same Wi-Fi is easiest). Type a canary on the phone and wait
for it to arrive on the PC. In Wireshark, go to Edit → Find Packet, choose String and Packet bytes,
and search for `WRTIER-CANARY`. Nothing may be found. To make sure the capture holds the right
traffic, Statistics → Conversations should show a UDP flow with the phone that grows when you type.

**Through a relay.** The connection to iroh's public relays is TLS on port 443, so a capture
shows nothing useful either way. The meaningful test is whether the *relay* can read what it
forwards. To find out, run a relay of your own in dev mode, which speaks plain HTTP, so the
capture shows exactly what a relay sees:

```sh
cargo install iroh-relay --features server
iroh-relay --dev -c relay.toml        # in this folder; listens on port 3340 (allow it through the firewall)
```

1. On both Devices, set **Relay** to `http://<the PC's LAN address>:3340`, tick **Relay only**,
   save, and restart both apps. The status line must say "through the relay".
2. With the phone on the same Wi-Fi, capture on the PC's Wi-Fi interface with the filter
   `tcp port 3340`.
3. First check that the search works on plain text. A search for `GET /relay` should find the
   phone's request to the relay. Then type a canary on the phone and search for `WRTIER-CANARY`.
   Nothing may be found.

Untick **Relay only** and clear **Relay** afterwards. Connections made relay-only are left out of
the relay record.

### 5. How often the relay is needed

Every connection is recorded: its network label, whether and when it went direct, and how much
of its time it spent on the relay. Over a few days, connect from the networks you actually use,
such as home Wi-Fi, mobile data, and a café or work network. Update the label each time. Results
lists the totals per network.

### 6. Go or no-go

Record the decision in the issue. If typing stutters more with iroh than with Syncthing, look
for another way before issue 02 starts.

## Reading the results

- **Typing to arriving** is the time from a Change being made on the peer to it being taken in
  here, corrected by the clock offset the pings measured. A Change is made 5 s after the last
  keystroke of a burst, so the Author's wait is 5 s plus this number, through either transport.
  In Syncthing mode, the iroh connection only tells the other side when each Change was made.
- **Keystroke to paint** is the time from the input event to the frame that shows it.
  **Long frames while typing** counts frames longer than 50 ms within a second of a keystroke.
  **Main thread** is the lock as typing's commands see it. A wait over about 50 ms is the point
  where ADR 0025 says to revisit, and "take in" is the worker hold that applies what arrives.
- **Changes sent** is what Device sync's own data would be: the encoded Changes. **iroh on the
  wire** is the UDP payload of the whole connection. That includes QUIC and its encryption,
  acks, keep-alives, and the measuring frames (pings, made times, results), which are listed
  separately. **Syncthing** is Syncthing's own counters for all its connections since Reset.
- **Connections on record** lists, for each network, how many connections went direct, how soon
  they did, and the share of connected time spent through the relay.

The editor is a plain text box, not the app's CodeMirror editor. Its stutter numbers compare the
two transports in one editor. They are not the app's numbers.
