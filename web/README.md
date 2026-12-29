# web

The room. Served by the coordinator, so there is one thing to deploy.

It holds the playlist with its availability outlines, the member list, the chat and the
invite link — and it hands `mpv` everything it needs through the coordinator, including the
path of the file on the machine that will play it.

It is **not** a player. No `<video>`, no WebAssembly ffmpeg, no remuxer, no codec probing.
Everything the fork needed so a browser could decode somebody's Matroska is gone with it.

The design is on the canvas the room was drawn from: playlist rows with a thumbnail, the
title, the matched path, the availability count and a Watch button; members and chat beside
them; one button to add videos and one link to invite.
