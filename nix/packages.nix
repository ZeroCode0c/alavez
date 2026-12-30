# The three pieces, as three derivations.
#
# They are separate because they run in different places: the coordinator on whichever machine
# everybody can reach, the room in a browser, the agent next to each person's mpv. Only the
# first two ever live together, and `alavez` is that pair -- the server with the built room
# inside it, so there is nothing to point `--web` at by hand.
{ lib
, pkgs
, self
, rustPlatform ? pkgs.rustPlatform
, buildNpmPackage ? pkgs.buildNpmPackage
, stdenvNoCC ? pkgs.stdenvNoCC
, makeWrapper ? pkgs.makeWrapper
, nodejs_24 ? pkgs.nodejs_24
, ffmpeg-headless ? pkgs.ffmpeg-headless
, mpv ? pkgs.mpv
, zenity ? pkgs.zenity
, desktop-file-utils ? pkgs.desktop-file-utils
}:
let
  version = "0.1.0";
  root = ../.;
  # Only what a build actually reads, so a change to the docs or to another piece does not
  # rebuild this one.
  sourceOf = paths:
    lib.fileset.toSource {
      inherit root;
      fileset = lib.fileset.unions (map (p: root + "/${p}") paths);
    };
  # The revision this was built from, for `alavez --version` and for anybody trying to work
  # out which build is running. A dirty tree says so rather than claiming a revision.
  rev = self.rev or self.dirtyRev or "unknown";
in
rec {
  default = alavez;

  /* The room: a built static page, and nothing that plays anything.

     There is no `<video>`, no `<audio>` and no `<canvas>` in it by design -- the room shows
     who holds what and what everybody is doing; mpv does the playing.
  */
  alavez-web = buildNpmPackage {
    pname = "alavez-web";
    inherit version;
    # The room reads the shared catalogue at the top of the repository -- the strings the room
    # and the agent both say, kept in one place so they cannot drift -- so its source is the two
    # directories together, with the build run in `web` where its lockfile is.
    src = sourceOf [ "web" "i18n" ];
    sourceRoot = "source/web";
    npmDepsHash = "sha256-0BmfZbaDZtEv9KlgC50mWuKUpMGP51TFxzhC3MWvmPQ=";

    # `npm run build` typechecks first, which is the point of running it here rather than
    # calling vite: a page that does not typecheck is not a page.
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -r dist/* $out/
      runHook postInstall
    '';

    meta = {
      description = "The alavez room: the playlist, who holds what, and the chat";
      homepage = "https://github.com/ZeroCode0c/alavez";
      license = lib.licenses.mit;
      platforms = lib.platforms.all;
    };
  };

  /* The coordinator, with the room served from inside it.

     One port, one binary, no media. It never opens, reads or serves a media file: the only
     bytes it holds of anybody's film are an audio fingerprint and one thumbnail.
  */
  alavez = rustPlatform.buildRustPackage {
    pname = "alavez";
    inherit version;
    src = sourceOf [ "coordinator" ];
    sourceRoot = "source/coordinator";
    cargoLock.lockFile = ../coordinator/Cargo.lock;

    nativeBuildInputs = [ makeWrapper ];

    # The default `--web` is a relative path, which is right for a working copy and wrong for
    # a store path, so it is pointed at the built room here and can still be overridden.
    postInstall = ''
      wrapProgram $out/bin/alavez --add-flags "--web ${alavez-web}"
    '';

    passthru = { inherit alavez-web rev; };

    meta = {
      description = "The alavez coordinator: the room's clock, its playlist and who keeps time";
      homepage = "https://github.com/ZeroCode0c/alavez";
      license = lib.licenses.mit;
      mainProgram = "alavez";
      platforms = lib.platforms.unix;
    };
  };

  /* The local half of a member: the files, mpv, and nothing it decides.

     No build step and no bundler. Its only dependencies are the type checker and the types,
     both of which are for the repository rather than for running it: Node strips the types
     itself, so what ships is the source.

     It also installs a desktop entry, which is the only part of this project that has to be
     registered with the desktop rather than merely put on a path: it is what makes the button
     in the room open the agent instead of a terminal.
  */
  alavez-agent = stdenvNoCC.mkDerivation {
    pname = "alavez-agent";
    inherit version;
    # The agent carries its own catalogue, so this is the one piece that stands alone.
    src = sourceOf [ "agent" ];
    sourceRoot = "source/agent";

    nativeBuildInputs = [ makeWrapper desktop-file-utils ];
    dontBuild = true;

    installPhase = ''
      runHook preInstall
      mkdir -p $out/lib/alavez-agent
      cp -r src i18n package.json $out/lib/alavez-agent/

      # ffmpeg, mpv and a file dialog are how it reads a duration, a fingerprint and a frame,
      # how it plays anything at all, and how it asks which copy you have. Wrapped in rather
      # than left to the person's PATH: the agent asks for each of them and says so when one
      # is missing, and on this system it is not.
      #
      # The dialog used to be the hole in that sentence. `media/pick.ts` tries zenity, qarma,
      # kdialog and yad and gives up with "no file dialog here; type a path instead" when it
      # finds none -- so on a machine with none of the four installed, the one thing a member
      # has to do, hand over their copy, had no window at all. It worked here by luck, because
      # yad happened to be in the system profile. zenity is the one closed over because it is
      # the lightest of the four to carry: on top of what the agent already pulls in it adds
      # some 253 MB, against 431 for yad (which drags webkitgtk behind it) and 987 for kdialog
      # (Qt and the KDE frameworks). It is also first in that list, so it is the one that
      # answers, and every machine therefore gets the same dialog.
      makeWrapper ${lib.getExe nodejs_24} $out/bin/alavez-agent \
        --add-flags $out/lib/alavez-agent/src/main.ts \
        --set-default ALAVEZ_FFMPEG ${lib.getExe' ffmpeg-headless "ffmpeg"} \
        --set-default ALAVEZ_FFPROBE ${lib.getExe' ffmpeg-headless "ffprobe"} \
        --prefix PATH : ${lib.makeBinPath [ mpv zenity ]}

      # The desktop entry that claims `alavez://`, so the button in the room can start all of
      # this and nobody has to open a terminal to join a room. Its Exec is rewritten to the
      # absolute path of the wrapper installed just above, so the handover does not depend on
      # the desktop session's PATH containing the profile -- which is exactly the kind of thing
      # that fails silently, since a scheme nothing answers does nothing and says nothing.
      install -Dm644 desktop/alavez.desktop $out/share/applications/alavez.desktop
      substituteInPlace $out/share/applications/alavez.desktop \
        --replace-fail "Exec=alavez-agent " "Exec=$out/bin/alavez-agent "
      desktop-file-validate $out/share/applications/alavez.desktop
      runHook postInstall
    '';

    meta = {
      description = "The alavez agent: holds the files, holds mpv, and obeys the room";
      homepage = "https://github.com/ZeroCode0c/alavez";
      license = lib.licenses.mit;
      mainProgram = "alavez-agent";
      platforms = lib.platforms.unix;
    };
  };
}
