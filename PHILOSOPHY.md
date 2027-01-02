# Philosophy

**English** · [Español](PHILOSOPHY.es.md)

`alavez` grew out of a fork of Jellyfin and then walked away from it. Keeping the sync
engine and dropping everything else was not a simplification for its own sake: the parts
that were dropped were in the way. This document says what the project is for, and — more
useful — what it refuses to do. When a decision is not obvious, it is settled here.

## A room, not a server

A server owns the media, decides who may see it, and sends it out. `alavez` owns nothing.
It is a room: a place where a handful of people who already have the same film press play
at the same moment.

Everything that follows comes from that one sentence. There is no library to curate, no
catalogue to browse, no metadata to fetch, no artwork to scrape, no users to manage, no
transcoding ladder, no bandwidth to plan. The network carries timing, text and a few
kilobytes of audio fingerprints. **It never carries video.**

## Zero bureaucracy, and what it costs

There are no accounts. There is no owner, no admin, no roles, no permissions. Anybody in
the room can add a video, reorder the playlist, remove an entry, start playback, pause
everybody and invite somebody else. A room is a link; holding the link is the whole of
membership.

This is deliberate and it has a price, which is stated plainly rather than hidden: **the
room offers no protection against the people in it.** Somebody you invited can empty the
playlist. That is an acceptable outcome for four friends watching a film together, and it
is the wrong model for anything else. If what is being shown would be damaged by a
stranger holding the link, `alavez` is the wrong tool — not misconfigured, wrong.

In exchange nobody sets anything up, nobody waits for an invitation to be approved, and
nobody is locked out of a film because the person who made the room went to bed.

## Everyone brings their own file

Each member plays their own copy, from their own disk, in their own player. Two copies of
the same film are rarely identical — different rips, different frame rates, different
audio tracks — so the room does not assume they are. Identical copies are matched by a
quick hash; different copies are matched by **correlating their audio**, which yields the
time offset and the time scale that map one timeline onto the other.

This is the one genuinely hard thing in the project, and it is the reason the engine was
worth keeping when the fork was not.

Streaming is not a fallback. There is no server copy to stream.

## The abstractions complete themselves

The only text field in the whole interface is the chat box.

You pick files; everything else is deduced. The title, the duration, the quick hash, the
representative frame, the path on your disk, whether your copy matches anybody else's and
by how much it is shifted — none of it is typed, and none of it is asked. Creating a room
is one button. Your name arrives filled in and you type over it if you care. Inviting is
copying a link. Adding videos opens your machine's own file dialog.

A form is a question the program could not answer by itself. Each one is a small failure.

## Nothing is demanded of the player

mpv plays what it is told and follows the clock. It is not asked to understand rooms,
tokens, playlists or hashes, and it is not patched, scripted around or wrapped in a
protocol of its own. The web room holds the knowledge and hands the player everything it
needs, including the path to the file.

The browser is the room: playlist, availability, chat, invitations. It is not a player.
Everything that used to exist so a browser could decode somebody's Matroska — the
WebAssembly build of ffmpeg, the fragmented-MP4 remuxer, the container sniffers, the
codec probes — is gone, and so are the four separate bugs it existed to work around.

## Measure, never predict

Whether two copies line up is **measured**, by correlating their audio, not guessed from a
table of codecs, frame rates or durations. This rule was learned the expensive way in the
fork it came from, where a table of codec names decided whether a file would play and each
wrong row was a room that joined, declared itself healthy and died seconds later.

A table is a prediction about two engines that do not know each other. A measurement is an
answer about *this* file.

The same rule reaches further than the files. A copy that drifts does not drift *randomly*: a
crystal is a few parts per million off and stays there, so the gap grows at a rate, and a rate
can be measured. Correcting the position over and over is a program treating the symptom
because it never looked at the cause; the agent reads the slope off its own gap and takes it
out of the playback rate, after which there is nothing left to correct. Fewer corrections is
not the goal. *No* corrections is, and the way there is a measurement.

## Comfort is a preference, accuracy is not

How far a member may drift before the room pulls them back is measured from their own network,
because correcting somebody by less than their own measurement error only makes the picture
stutter. But the number that comes out is about a *line*, and a room is watched by people:
sometimes two pictures a quarter of a second apart matter less than a picture that is never
touched, and only the person in front of the screen knows which evening this is.

So the slider in the room asks for **more** room to drift, never less. The coordinator keeps
the larger of what you asked for and what your line measures. Comfort is yours to choose;
accuracy your network does not have is not yours to claim.

## Nobody blocks anybody

A playlist starts whether or not everyone has everything in it. A member who does not have
the entry being played sits that one out, stays in the room, keeps talking in the chat and
comes back for the next entry. Playback is never held hostage to the slowest, the
least-prepared or the absent.

The same applies to a member who is buffering: one follower stalling does not freeze
everybody. Only the member whose clock the room follows can hold it up, and if it stalls
for long enough the room elects somebody else and carries on.

## A room ends when everybody has abandoned it

There is nobody to close a room and nobody who has to stay awake to keep it open. It lasts
while anybody in it is still reachable, and is wiped — playlist and all — once nobody is.

So restarting a room is everybody drifting off and somebody then making a new one. No owner
decides it, no leader is needed for it, and nobody has to be trusted with the decision.

Leaving is a button and takes you off the list; being unreachable is not, and keeps your place
for as long as the room lasts, so a power cut costs you nothing but the time you were away. The
difference matters at the end, too: a room whose last member **pressed leave** is over at once,
because somebody said so, while one whose last member simply **went dark** is kept twenty
minutes, because nobody did and the router may yet come back.

A new room is genuinely new: last night's link does not open it, and last night's identity is
not yours in it.

## Colour says whose problem it is

Availability is shown by the outline of each playlist entry, and the colour encodes
**whose problem it is**, not how many people have the file:

| Colour | Meaning | Who acts |
| --- | --- | --- |
| Red | You do not have it | You |
| Yellow | Somebody else does not have it | Them, or nobody |
| Green | Everybody has it | Nobody |

A file only you have is yellow, not red: nothing is wrong on your side, so nothing is
urgent for you. A dashed outline means a copy somewhere is a different rip and will be
aligned by audio. Colour never carries the meaning alone — every entry also says it in
words, and names who is missing.

## One repository

The coordinator, the local agent and the room live in one repository, built and released
together. The fork this replaced was split across three, and keeping a wire protocol
consistent across three repositories — with a path alias reaching out of one checkout into
another so a type-check could pass — cost more than it ever bought.

One repository, one protocol, one version.
