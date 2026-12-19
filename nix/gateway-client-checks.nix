{ pkgs, ownOn, previewSystem, withPa, unitTextOf }:
let
  lib = pkgs.lib;
  helpers = import ./gateway-client.nix { inherit lib pkgs; };
  client = extra: ownOn.extendModules { modules = [ { users.users.alice = { isNormalUser = true; group = "users"; }; services.personal-assistant.gatewayClient = { enable = true; } // extra; } ]; };
  on = client { };
  applied = client { applyToServer = true; git.enable = true; git.pushOwners = [ "castlabs" ]; };
  manual = client { enroll.automatic = false; };
  fetchOff = (client { git.enable = true; git.fetchThroughRoute = false; }).config.services.personal-assistant.gatewayClient;
  services = on.config.systemd.services;
  relay = services.pandeck-relay;
  enroll = services.pandeck-relay-enroll;
  gc = on.config.services.personal-assistant.gatewayClient;
  refuses = system: builtins.any (a: !a.assertion && lib.hasPrefix "services.personal-assistant.gatewayClient:" a.message) system.config.assertions;
  noPreviewEnv = system: let env = system.config.systemd.services."pa-pr@".environment; in !(env ? ASSISTANT_GATEWAY_RELAY) && !(env ? GIT_CONFIG_GLOBAL);
  gitFile = pushOwners: fetchThroughRoute: pkgs.writeText "client-gitconfig" (helpers.gitConfig {
    home = "/build/home"; relayBin = "/build/relay-helper";
    socket = "/run/pandeck-relay/client.sock"; port = 8795;
    inherit pushOwners fetchThroughRoute;
  });
in {
  personal-assistant-gateway-client-units =
    assert relay.serviceConfig.User == "alice";
    assert relay.serviceConfig.Group == on.config.users.users.alice.group;
    assert lib.hasSuffix "/bin/pandeck-relay run --state-dir /var/lib/pandeck-relay --port 8795 --socket /run/pandeck-relay/client.sock" relay.serviceConfig.ExecStart;
    assert relay.unitConfig.ConditionPathExists == "/var/lib/pandeck-relay/edge.json";
    assert relay.serviceConfig.RuntimeDirectory == "pandeck-relay" && relay.serviceConfig.RuntimeDirectoryMode == "0700";
    assert relay.serviceConfig.RuntimeDirectoryPreserve == "yes" && relay.serviceConfig.RestartPreventExitStatus == 3;
    assert !relay.restartIfChanged && !enroll.restartIfChanged;
    assert relay.wantedBy == [ "multi-user.target" ];
    assert lib.elem "pandeck-relay-enroll.service" relay.after && lib.elem "pandeck-relay-enroll.service" relay.wants;
    assert enroll.serviceConfig.User == "root" && enroll.serviceConfig.Type == "oneshot" && enroll.serviceConfig.RemainAfterExit && enroll.serviceConfig.PrivateTmp;
    assert enroll.unitConfig.ConditionPathExists == "!/var/lib/pandeck-relay/edge.json";
    assert enroll.after == [ "pandeck-gateway-edge.service" ] && enroll.wants == enroll.after && enroll.before == [ "pandeck-relay.service" ];
    assert lib.hasInfix (builtins.unsafeDiscardStringContext (toString helpers.runAs)) enroll.serviceConfig.ExecStart && lib.hasInfix "/var/lib/pandeck-gateway/edge" enroll.serviceConfig.ExecStart && lib.hasInfix "8792" enroll.serviceConfig.ExecStart;
    assert lib.elem "d /var/lib/pandeck-relay 0700 alice ${relay.serviceConfig.Group} - -" on.config.systemd.tmpfiles.rules;
    assert builtins.any (p: lib.getName p == "pandeck-relay") on.config.environment.systemPackages;
    assert gc.git.fetchThroughRoute;
    assert !fetchOff.git.fetchThroughRoute;
    assert gc.environment == { ASSISTANT_GATEWAY_RELAY = "/run/pandeck-relay/client.sock,8795"; };
    assert applied.config.services.personal-assistant.gatewayClient.environment == gc.environment // { GIT_CONFIG_GLOBAL = applied.config.services.personal-assistant.gatewayClient.gitConfigFile; };
    assert applied.config.systemd.services.personal-assistant.environment.ASSISTANT_GATEWAY_RELAY == gc.environment.ASSISTANT_GATEWAY_RELAY;
    assert applied.config.systemd.services.personal-assistant.environment.GIT_CONFIG_GLOBAL == applied.config.services.personal-assistant.gatewayClient.gitConfigFile;
    assert lib.elem "pandeck-relay.service" applied.config.systemd.services.personal-assistant.after && lib.elem "pandeck-relay.service" applied.config.systemd.services.personal-assistant.wants;
    assert lib.all noPreviewEnv [ on applied manual ];
    assert !(manual.config.systemd.services ? pandeck-relay-enroll) && !(lib.elem "pandeck-relay-enroll.service" manual.config.systemd.services.pandeck-relay.after);
    pkgs.runCommand "gateway-client-units" { } ''
      grep -F 'ConditionPathExists=/var/lib/pandeck-relay/edge.json' ${unitTextOf on "pandeck-relay.service"}
      grep -Fx 'RestartPreventExitStatus=3' ${unitTextOf on "pandeck-relay.service"}
      grep -Fx 'RuntimeDirectoryPreserve=yes' ${unitTextOf on "pandeck-relay.service"}
      grep -F '${pkgs.util-linux}/bin/setpriv --reuid="$1" --regid="$2" --init-groups -- "''${@:3}"' ${helpers.runAs}
      grep -F 'insteadOf = https://github.com/' ${gc.gitConfigFile}
      if grep -F 'insteadOf' ${fetchOff.gitConfigFile}; then exit 1; fi
      touch "$out"
    '';
  personal-assistant-gateway-client-off =
    assert !(previewSystem.config.systemd.services ? pandeck-relay) && !(previewSystem.config.systemd.services ? pandeck-relay-enroll);
    assert !(builtins.any (r: lib.hasInfix "/var/lib/pandeck-relay" r) previewSystem.config.systemd.tmpfiles.rules);
    assert !(builtins.any (p: lib.getName p == "pandeck-relay") previewSystem.config.environment.systemPackages);
    assert lib.all (name: on.config.systemd.units.${name}.text == ownOn.config.systemd.units.${name}.text) [ "personal-assistant.service" "personal-assistant-gateway.service" "pandeck-vault.service" "pandeck-gateway-edge.service" "pandeck-gateway-setup.service" "pa-pr@.service" "pa-pr-gateway@.service" ];
    assert lib.all (field: services.personal-assistant.${field} == ownOn.config.systemd.services.personal-assistant.${field}) [ "environment" "wants" "after" "serviceConfig" ];
    assert lib.all (extra: refuses (client extra)) [
      { port = 8787; } { port = 8788; } { port = 8789; } { port = 8800; }
      { git.pushOwners = [ "Castlabs" ]; } { git.pushOwners = [ "a/b" ]; } { git.pushOwners = [ "a" "a" ]; }
      { stateDir = "/bad path"; }
    ];
    assert refuses (withPa { gatewayClient = { enable = true; enroll.automatic = true; }; });
    assert refuses (on.extendModules { modules = [ { services.personal-assistant.ownGateway.ui.enable = lib.mkForce false; } ]; });
    assert refuses (on.extendModules { modules = [ { services.personal-assistant.ownGateway.ui.allow.emails = lib.mkForce [ "a" "b" ]; } ]; });
    pkgs.runCommand "gateway-client-off" { } ''touch "$out"'';
  personal-assistant-gateway-client-scripts = pkgs.runCommand "gateway-client-scripts" {
    nativeBuildInputs = [ pkgs.python3 pkgs.git ];
  } ''
    python3 ${./gateway-client-test.py} ${helpers.enroll} ${gitFile [ "castlabs" ] false} ${gitFile [ ] false} ${gitFile [ ] true} ${gitFile [ "castlabs" ] true} ${pkgs.bash}/bin/bash
    touch "$out"
  '';
}
