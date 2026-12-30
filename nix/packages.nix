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
  */
  alavez-agent = stdenvNoCC.mkDerivation {
    pname = "alavez-agent";
    inherit version;
    # The agent carries its own catalogue, so this is the one piece that stands alone.
    src = sourceOf [ "agent" ];
    sourceRoot = "source/agent";

    nativeBuildInputs = [ makeWrapper ];
    dontBuild = true;

    installPhase = ''
      runHook preInstall
      mkdir -p $out/lib/alavez-agent
      cp -r src i18n package.json $out/lib/alavez-agent/

      # ffmpeg and mpv are how it reads a duration, a fingerprint and a frame, and how it
      # plays anything at all. Wrapped in rather than left to the person's PATH: the agent
      # asks for each of them and says so when one is missing, and on this system it is not.
      makeWrapper ${lib.getExe nodejs_24} $out/bin/alavez-agent \
        --add-flags $out/lib/alavez-agent/src/main.ts \
        --set-default ALAVEZ_FFMPEG ${lib.getExe' ffmpeg-headless "ffmpeg"} \
        --set-default ALAVEZ_FFPROBE ${lib.getExe' ffmpeg-headless "ffprobe"} \
        --prefix PATH : ${lib.makeBinPath [ mpv ]}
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
