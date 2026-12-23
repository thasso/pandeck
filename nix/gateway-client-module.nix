{ config, lib, pkgs, paPkgs, gatewayUnitConfig, ogSafePath, ogPorts, ogAdmin }:
let
  cfg = config.services.personal-assistant;
  gc = cfg.gatewayClient;
  og = cfg.ownGateway;
  pr = cfg.prDeployments;
  helpers = import ./gateway-client.nix { inherit lib; pkgs = paPkgs; };
  socket = "/run/pandeck-relay/client.sock";
  group = config.users.users.${cfg.user}.group;
  email = if gc.enroll.email != null then gc.enroll.email
    else if lib.length og.ui.allow.emails == 1 then builtins.head og.ui.allow.emails else "";
in {
  options.services.personal-assistant.gatewayClient = {
    enable = lib.mkEnableOption "the enrolled gateway client relay";
    stateDir = lib.mkOption { type = lib.types.str; default = "/var/lib/pandeck-relay"; description = "Private relay identity directory."; };
    port = lib.mkOption { type = lib.types.port; default = 8795; description = "Loopback relay port."; };
    applyToServer = lib.mkOption { type = lib.types.bool; default = false; description = "Give only the production server the client environment."; };
    enroll.automatic = lib.mkOption { type = lib.types.bool; default = og.enable; description = "Enroll against this host's own gateway after a page sign-in."; };
    enroll.email = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; description = "Signed-in email, or the sole ownGateway.ui.allow.emails entry."; };
    git.enable = lib.mkOption { type = lib.types.bool; default = false; description = "Apply gateway git credentials and URL rewrites."; };
    git.fetchThroughRoute = lib.mkOption { type = lib.types.bool; default = og.enable; description = "Route https://github.com fetches through the relay. Enable this for GitHub PAT access on a gateway without a GitHub App."; };
    git.pushOwners = lib.mkOption { type = lib.types.listOf lib.types.str; default = [ ]; description = "Lowercase GitHub owners whose pushes use the relay route. With fetchThroughRoute, explicit HTTPS GitHub push URLs also use the route regardless of owner."; };
    gitConfigFile = lib.mkOption {
      type = lib.types.str; readOnly = true;
      default = builtins.toFile "pandeck-relay-gitconfig" (helpers.gitConfig {
        home = "/home/${cfg.user}"; relayBin = "/run/current-system/sw/bin/pandeck-relay";
        inherit socket; inherit (gc) port; inherit (gc.git) pushOwners fetchThroughRoute;
      });
      description = "Generated gitconfig, inert until git.enable.";
    };
    environment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str; readOnly = true;
      default = { ASSISTANT_GATEWAY_RELAY = "${socket},${toString gc.port}"; }
        // lib.optionalAttrs gc.git.enable { GIT_CONFIG_GLOBAL = gc.gitConfigFile; };
      description = "Client environment for a host-defined second instance on a fresh DATA_DIR.";
    };
  };
  config = lib.mkIf (cfg.enable && gc.enable) {
    assertions = map (a: a // { message = "services.personal-assistant.gatewayClient: ${a.message}"; }) [
      { assertion = ogSafePath gc.stateDir; message = "stateDir must be a safe absolute path"; }
      { assertion = gc.port >= 1 && !(lib.elem gc.port ([ cfg.port cfg.gateway.port ] ++ lib.optionals og.enable ogPorts)) && (!pr.enable || gc.port < pr.portBase); message = "relay port must be distinct and below the preview range"; }
      { assertion = lib.all (owner: builtins.match "[a-z0-9][a-z0-9-]{0,38}" owner != null) gc.git.pushOwners && lib.length (lib.unique gc.git.pushOwners) == lib.length gc.git.pushOwners; message = "pushOwners must be unique lowercase GitHub owners"; }
      { assertion = !gc.enroll.automatic || (og.enable && og.ui.enable); message = "automatic enrollment requires ownGateway and its page"; }
      { assertion = !gc.enroll.automatic || gc.enroll.email != null || lib.length og.ui.allow.emails == 1; message = "automatic enrollment needs an email or exactly one allowed email"; }
    ];
    systemd.tmpfiles.rules = [ "d ${gc.stateDir} 0700 ${cfg.user} ${group} - -" ];
    environment.systemPackages = [ (paPkgs.writeShellScriptBin "pandeck-relay" ''
      exec ${cfg.package}/bin/pandeck-relay "$@"
    '') ];
    systemd.services.pandeck-relay = {
      description = "Pandeck gateway client relay";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ] ++ lib.optional gc.enroll.automatic "pandeck-relay-enroll.service";
      wants = [ "network-online.target" ] ++ lib.optional gc.enroll.automatic "pandeck-relay-enroll.service";
      restartIfChanged = false;
      unitConfig = gatewayUnitConfig // { ConditionPathExists = "${gc.stateDir}/edge.json"; };
      environment.HOME = gc.stateDir;
      serviceConfig = {
        User = cfg.user; Group = group;
        ExecStart = "${cfg.package}/bin/pandeck-relay run --state-dir ${gc.stateDir} --port ${toString gc.port} --socket ${socket}";
        RuntimeDirectory = "pandeck-relay"; RuntimeDirectoryMode = "0700";
        RuntimeDirectoryPreserve = "yes";
        UMask = "0077"; Restart = "on-failure"; RestartSec = 2;
        RestartPreventExitStatus = 3;
        KillMode = "mixed"; TimeoutStopSec = "30s";
        ProtectHome = true; NoNewPrivileges = true; PrivateTmp = true;
      };
    };
    systemd.services.pandeck-relay-enroll = lib.mkIf gc.enroll.automatic {
      description = "Enroll Pandeck relay with the own gateway";
      restartIfChanged = false;
      after = [ "pandeck-gateway-edge.service" ]; wants = [ "pandeck-gateway-edge.service" ];
      before = [ "pandeck-relay.service" ];
      unitConfig.ConditionPathExists = "!${gc.stateDir}/edge.json";
      serviceConfig = {
        User = "root"; Type = "oneshot"; RemainAfterExit = true;
        RuntimeDirectory = "pandeck-relay-enroll"; RuntimeDirectoryMode = "0755";
        UMask = "0077"; PrivateTmp = true; TimeoutStartSec = "3min";
        ExecStart = lib.escapeShellArgs [ "${helpers.enroll}" "${helpers.runAs}" ogAdmin "${cfg.package}/bin/pandeck-relay" og.user og.group cfg.user group "${og.stateDir}/edge" gc.stateDir (toString og.edge.enrollPort) email "${config.networking.hostName} pandeck" "/run/pandeck-relay-enroll/ca.pem" "120" ];
      };
    };
  };
}
