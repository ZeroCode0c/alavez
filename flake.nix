{
  description = "A watch party where everybody plays their own copy of the film";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };
        packages = pkgs.callPackage ./nix/packages.nix { inherit self; };
      in
      {
        inherit packages;

        # The room is served by the coordinator, so the one to install is `alavez`.
        apps.default = flake-utils.lib.mkApp {
          drv = packages.alavez;
          name = "alavez";
        };
        apps.agent = flake-utils.lib.mkApp {
          drv = packages.alavez-agent;
          name = "alavez-agent";
        };

        devShells.default = pkgs.mkShell {
          # Everything `make check` runs, plus what the agent shells out to.
          packages = with pkgs; [
            cargo
            rustc
            rustfmt
            clippy
            nodejs_24
            ffmpeg-headless
            mpv
          ];
        };
      })
    // {
      # The system half: `nixctl.alavez` turns on the coordinator; the agent is a package.
      nixosModules.default = import ./nix/module.nix self;
      overlays.default = final: prev:
        prev.callPackage ./nix/packages.nix { inherit self; pkgs = final; };
    };
}
