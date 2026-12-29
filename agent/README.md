# agent

Runs on each member's machine. It is the only piece that touches files.

What it owns:

- the files you pick, and their **paths** — it opens your desktop's own file dialog
- the quick hash (SPQH1) of each file, so identical copies match without any audio work
- the SPFP1 feature track of an entry it contributes, so other members can align against it
- the representative frame, extracted with `ffmpeg`
- the `mpv` process, driven over its IPC socket, and the room's clock

What it does not own: any decision. The room tells it what to play and when; it plays.

Starting point: the TypeScript client of the fork this project replaces
(`syncplay-mpv` — mpv IPC, the OSD, the file dialog, the sample capture). Its transport and
its authentication are rewritten for the new wire, so the code arrives as code, without its
history. Porting it to Rust later would give each guest a single binary instead of a Node
runtime; that is not decided.
