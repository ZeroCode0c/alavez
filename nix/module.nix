# The coordinator as a system service.
#
# There is nothing to configure about a room, because a room has no settings: no accounts, no
# owner, no permissions. What a machine decides is where to listen and whether to open the
# port, and that is the whole of this.
self:
{ config, lib, pkgs, ... }:
let
  cfg = config.services.alavez;
in
{
  options.services.alavez = {
    enable = lib.mkEnableOption "the alavez coordinator";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.alavez;
      defaultText = lib.literalExpression "alavez.packages.\${system}.alavez";
      description = "The coordinator, with the room served from inside it.";
    };

    address = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      example = "0.0.0.0";
      description = ''
        What to listen on. The default is this machine only, deliberately: a room token is the
        whole of membership, so a coordinator on a public address with a guessable link is a
        room anybody can join. See the project's `SECURITY.md`.
      '';
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 8347;
      description = "What port to listen on.";
    };

    openFirewall = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Whether to let the port through the firewall. Off unless asked for.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [{
      assertion = !cfg.openFirewall || cfg.address != "127.0.0.1";
      message = "services.alavez.openFirewall has nothing to open while address is 127.0.0.1.";
    }];

    systemd.services.alavez = {
      description = "alavez coordinator";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" ];

      serviceConfig = {
        ExecStart = "${lib.getExe cfg.package} --bind ${cfg.address}:${toString cfg.port}";
        Restart = "on-failure";
        RestartSec = 2;

        # It holds room state in memory, reads no files of its own and writes none. So it is
        # given nothing: no home, no media, no network beyond the socket it listens on.
        DynamicUser = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
        NoNewPrivileges = true;
        RestrictAddressFamilies = [ "AF_INET" "AF_INET6" ];
        RestrictNamespaces = true;
        RestrictRealtime = true;
        LockPersonality = true;
        MemoryDenyWriteExecute = true;
        SystemCallArchitectures = "native";
        SystemCallFilter = [ "@system-service" "~@privileged" "~@resources" ];
        CapabilityBoundingSet = lib.mkIf (cfg.port >= 1024) [ "" ];
        AmbientCapabilities = lib.mkIf (cfg.port < 1024) [ "CAP_NET_BIND_SERVICE" ];
      };
    };

    networking.firewall.allowedTCPPorts = lib.mkIf cfg.openFirewall [ cfg.port ];
  };
}
