{
  description = "Pandeck: Bun/WebSocket server + React web UI";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      # devbox is x86_64-linux. The app package is Linux-only, like its Bun
      # bundle; darwin keeps the stt-model packages for local development.
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});

      # Speech-to-text model catalog, read ONCE here and shared by the
      # `stt-model-<id>` packages below, which may not hardcode a model id:
      # adding one is a single edit to config/stt-models.json. The NixOS module
      # does NOT read it — dictation is an optional host capability there, so it
      # deploys no weights and only takes a directory path.
      sttCatalog = (builtins.fromJSON (builtins.readFile ./config/stt-models.json)).models;
      ttsCatalog = (builtins.fromJSON (builtins.readFile ./config/tts-models.json)).models;

      # The own gateway's helper scripts (docs/deployment.md "Own gateway
      # units"). Every input is an argument, so the module fixes the
      # production paths in its units and the `personal-assistant-own-gateway-
      # scripts` check drives the same store paths against a stub admin. The
      # module passes its paPkgs, the checks their pkgs: both are this flake's
      # nixpkgs. None prints a key, a secret or a PIN.
      ownGatewayScripts = pkgs:
        let
          tools = pkgs.lib.makeBinPath [ pkgs.coreutils pkgs.gnugrep pkgs.jq pkgs.openssl ];
          # render <base.json> <out>: <base.json> plus one credential from
          # $CREDENTIALS_DIRECTORY at <field>, written 0600 by rename. A
          # missing or empty credential leaves no <out>.
          renderer = name: credential: field: pkgs.writeShellScript name ''
            set -euo pipefail
            export PATH=${tools}
            base="$1"
            out="$2"
            rm -f "$out"
            secret="''${CREDENTIALS_DIRECTORY:-}/${credential}"
            if [ -z "''${CREDENTIALS_DIRECTORY:-}" ] || [ ! -f "$secret" ] \
              || ! grep -q '[^[:space:]]' "$secret"; then
              echo "${name}: credential ${credential} is missing or empty" >&2
              exit 1
            fi
            umask 077
            tmp=$(mktemp "$out.XXXXXX")
            trap 'rm -f "$tmp"' EXIT
            jq --rawfile secret "$secret" \
              '${field} = ($secret | sub("[\r\n]+$"; ""))' "$base" > "$tmp"
            chmod 0600 "$tmp"
            mv -f "$tmp" "$out"
            trap - EXIT
          '';
        in {
          # setup <admin> <stateDir> <recipientKeyFile> <uiTlsDir | ->: the
          # software seal key (made once, never replaced) as a recipient, the
          # vault-edge pairing, and the page's self-signed loopback pair when
          # a TLS directory is given and the pair is missing. Each step reuses
          # what exists, so every run is idempotent.
          setup = pkgs.writeShellScript "pandeck-gateway-setup" ''
            set -euo pipefail
            export PATH=${tools}
            admin="$1"
            state="$2"
            key="$3"
            tls="$4"
            umask 077
            work=$(mktemp -d)
            trap 'rm -rf "$work"' EXIT
            # Inspect persisted recipients BEFORE making a key or writing any
            # metadata. Adding a recipient is not relocation or resealing.
            if ! listing=$("$admin" --state-dir "$state/vault" vault-recipient list); then
              echo "setup: cannot read recipients; no changes made" >&2
              exit 1
            fi
            software=$'^[0-9a-f]{64}\tsoftware\t(/[^\t]+)$'
            piv=$'^[0-9a-f]{64}\tpiv\tslot [^\t]+$'
            registeredKid=
            if [ -n "$listing" ]; then
              while IFS= read -r row; do
                if [[ "$row" =~ $software ]]; then
                  if [ "''${BASH_REMATCH[1]}" != "$key" ] || [ ! -f "$key" ]; then
                    echo "setup: software recipient key path is fixed after first setup; restore the registered key and configuration" >&2
                    exit 1
                  fi
                  rowKid="''${row%%$'\t'*}"
                  if [ -n "$registeredKid" ] && [ "$registeredKid" != "$rowKid" ]; then
                    echo "setup: conflicting software recipients; no changes made" >&2
                    exit 1
                  fi
                  registeredKid="$rowKid"
                elif ! [[ "$row" =~ $piv ]]; then
                  echo "setup: unexpected recipient row; no changes made" >&2
                  exit 1
                fi
              done <<< "$listing"
            fi
            if [ ! -e "$key" ]; then
              openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 \
                -out "$work/recipient-key.pem"
              chmod 0600 "$work/recipient-key.pem"
              mv "$work/recipient-key.pem" "$key"
              echo "setup: made the vault's software seal key"
            fi
            openssl pkey -in "$key" -pubout -out "$work/recipient.pub"
            if [ -n "$registeredKid" ]; then
              fingerprint=$(openssl pkey -pubin -in "$work/recipient.pub" -outform DER | openssl dgst -sha256 -r)
              if [ "''${fingerprint%% *}" != "$registeredKid" ]; then
                echo "setup: registered software key changed; restore the original key before restarting" >&2
                exit 1
              fi
            fi
            "$admin" --state-dir "$state/vault" vault-recipient add \
              --pem "$work/recipient.pub" --private-key "$key"
            "$admin" --state-dir "$state/vault" vault-init \
              --host 127.0.0.1 --host localhost > "$work/vault-cert.pem"
            "$admin" --state-dir "$state/edge" vault-pair \
              --vault-cert "$work/vault-cert.pem" > "$work/edge-cert.pem"
            "$admin" --state-dir "$state/vault" vault-init \
              --edge-cert "$work/edge-cert.pem" > /dev/null
            echo "setup: vault and edge paired"
            if [ "$tls" != - ] && { [ ! -e "$tls/key.pem" ] || [ ! -e "$tls/cert.pem" ]; }; then
              openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
                -nodes -days 3650 -subj /CN=localhost \
                -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
                -keyout "$work/ui-key.pem" -out "$work/ui-cert.pem"
              chmod 0600 "$work/ui-key.pem"
              chmod 0644 "$work/ui-cert.pem"
              mv -f "$work/ui-key.pem" "$tls/key.pem"
              mv -f "$work/ui-cert.pem" "$tls/cert.pem"
              echo "setup: made the page's loopback certificate"
            fi
          '';

          # unlock <admin> <vaultStateDir> <socket> <timeoutSeconds>: after a
          # vault start, unlock it only when every recipient is provably a
          # software key, which needs no PIN. Fail-closed: a missing socket, a
          # failed or empty listing, or any row that is not a well-formed
          # `software` or `piv` row exits 1 without unlocking; a `piv`
          # recipient leaves the vault locked for an unlock by hand (exit 0).
          # The fixed line it sends is never in argv or the environment.
          unlock = pkgs.writeShellScript "pandeck-vault-unlock" ''
            set -euo pipefail
            export PATH=${tools}
            admin="$1"
            state="$2"
            socket="$3"
            timeout="$4"
            case "$timeout" in
              "" | *[!0-9]*) echo "unlock: timeout must be whole seconds" >&2; exit 1;;
            esac
            tries=$((timeout * 5))
            while [ ! -S "$socket" ]; do
              if [ "$tries" -le 0 ]; then
                echo "unlock: no control socket at $socket after ''${timeout}s; not unlocking" >&2
                exit 1
              fi
              tries=$((tries - 1))
              sleep 0.2
            done
            if ! listing=$("$admin" --state-dir "$state" --control-socket "$socket" vault-recipient list); then
              echo "unlock: listing the recipients failed; not unlocking" >&2
              exit 1
            fi
            if [ -z "$listing" ]; then
              echo "unlock: the vault lists no recipient; not unlocking" >&2
              exit 1
            fi
            software=$'^[0-9a-f]{64}\tsoftware\t/.+$'
            piv=$'^[0-9a-f]{64}\tpiv\tslot [^\t]+$'
            pivs=0
            while IFS= read -r row; do
              if [[ "$row" =~ $software ]]; then
                continue
              elif [[ "$row" =~ $piv ]]; then
                pivs=$((pivs + 1))
              else
                echo "unlock: an unexpected recipient row; not unlocking" >&2
                exit 1
              fi
            done <<< "$listing"
            if [ "$pivs" -gt 0 ]; then
              echo "unlock: a YubiKey recipient is present; unlock by hand"
              exit 0
            fi
            printf 'software-seal\n' \
              | "$admin" --state-dir "$state" --control-socket "$socket" unlock
          '';

          renderUi = renderer "pandeck-gateway-render-ui" "oidc-client-secret" ".oidc.clientSecret";
          renderIntegrations = renderer "pandeck-vault-render-integrations" "google-client-secret" ".google.clientSecret";
        };
    in {
      packages = forAllSystems (pkgs:
        let
          nodejs = pkgs.nodejs_24;
          # pnpm's dependency fetch step is more stable on Darwin with Node 22.
          # The build's other Node steps (the pnpm hooks, the web build) run on
          # Node 24; the packaged server runs on Bun and ships no Node at all.
          pnpm = pkgs.pnpm_11.override { nodejs-slim = pkgs.nodejs-slim_22; };

          # The packaged runtime is Bun 1.4.2, pinned here for this package only
          # and leaving the rest of the locked nixpkgs as it is. Bun 1.3.13, the
          # locked nixpkgs' version, closes file descriptor numbers at GC after a
          # child_process subprocess with managed pipes ended, hitting whatever
          # later reused them (Task-1231). Drop this override once the locked
          # nixpkgs' `bun` is 1.4.2 or later. The x64 asset is the `baseline`
          # build, the one nixpkgs itself packages. The version stays in
          # `bunVersion`: scripts/release-utils.mjs reads any
          # `version = "x.y.z";` line in this file as the app's own version.
          bunVersion = "1.4.2";
          bun =
            if pkgs.stdenv.hostPlatform.isLinux then
              pkgs.bun.overrideAttrs (old: {
                version = bunVersion;
                src =
                  if pkgs.stdenv.hostPlatform.isx86_64 then
                    pkgs.fetchurl {
                      url = "https://github.com/oven-sh/bun/releases/download/bun-v${bunVersion}/bun-linux-x64-baseline.zip";
                      hash = "sha256-xngEDxT+BEDrg503y9DOTAUaMtpygGrJfeamqra/co8=";
                    }
                  else
                    pkgs.fetchurl {
                      url = "https://github.com/oven-sh/bun/releases/download/bun-v${bunVersion}/bun-linux-aarch64.zip";
                      hash = "sha256-VDKLvC2cjgyfiSxUTWbFeoO4QTnjSQnl7oF1jxrI/ac=";
                    };
                __intentionallyOverridingVersion = true;
              })
            else
              pkgs.bun;

          # Which optional platform packages pnpm installs: the Linux systems
          # above, on glibc (nixpkgs' Linux stdenv). Named explicitly, never
          # "current", so the dependency FOD's hash does not depend on the host
          # that fetches it, and the offline install selects from the same set.
          pnpmPlatformFlags = [ "--os=linux" "--cpu=x64" "--cpu=arm64" "--libc=glibc" ];

          cleanSrc = pkgs.nix-gitignore.gitignoreSource [ ] ./.;

          # The production package: the pinned Bun runtime, one esbuild-bundled
          # server module, and explicit runtime assets
          # (docs/deployment.md#bun-package). Linux-only.
          personal-assistant = pkgs.stdenv.mkDerivation (finalAttrs: {
            pname = "personal-assistant";
            version = "0.70.0";

            src = cleanSrc;

            # Which commit this package was built from, for the About surfaces
            # (Settings -> About, and the desktop app's About panel). `cleanSrc`
            # is a gitignore-filtered copy with no `.git`, so neither the web
            # build nor the server can ask git: the flake is the only thing that
            # knows, and it passes the answer in through the environment that
            # `app/server/src/buildInfo.ts` reads — during the build, so the web
            # bundle carries it, and through the wrapper below, so the server
            # process does. Empty for a dirty tree, where there is no committed
            # revision to name; an empty value is read as "unknown", never as a
            # commit.
            ASSISTANT_BUILD_COMMIT = self.rev or "";

            pnpmDeps = pkgs.stdenvNoCC.mkDerivation {
              name = "${finalAttrs.pname}-pnpm-deps";
              inherit (finalAttrs) src;

              nativeBuildInputs = [
                pnpm
                pkgs.cacert
                pkgs.jq
                pkgs.moreutils
                pkgs.pnpm-fixup-state-db
                pkgs.sqlite
                pkgs.writableTmpDirAsHomeHook
                pkgs.zstd
              ];

              impureEnvVars = pkgs.lib.fetchers.proxyImpureEnvVars ++ [ "NIX_NPM_REGISTRY" ];

              installPhase = ''
                runHook preInstall

                mkdir $out
                storePath=$(mktemp -d)

                pnpmVersion=$(pnpm --version)
                echo "Fetching pnpm store with pnpm $pnpmVersion"

                export CI=true
                export pnpm_config_pm_on_fail=ignore
                export pnpm_config_side_effects_cache=false
                export pnpm_config_update_notifier=false
                export pnpm_config_trust_lockfile=true

                pnpm config set store-dir $storePath

                pnpm install \
                  ${pkgs.lib.escapeShellArgs pnpmPlatformFlags} \
                  --ignore-scripts \
                  --frozen-lockfile \
                  --registry="''${NIX_NPM_REGISTRY:-https://registry.npmjs.org/}"

                echo 4 > $out/.fetcher-version

                rm -rf $storePath/{v3,v10,v11}/tmp
                for f in $(find $storePath -name "*.json"); do
                  jq --sort-keys "del(.. | .checkedAt?)" $f | sponge $f
                done

                if [ -f "$storePath/v11/index.db" ]; then
                  pnpm-fixup-state-db "$storePath/v11"
                  sqlite3 "$storePath/v11/index.db" .dump > "$storePath/v11/index.db.sql"
                  rm "$storePath/v11/index.db"
                fi

                rm -rf $storePath/{v3,v10,v11}/projects

                find $storePath -type f -name "*-exec" -exec chmod 555 {} +
                find $storePath -type f -not -name "*-exec" -exec chmod 444 {} +
                find $storePath -type d -exec chmod 555 {} +

                (
                  cd $storePath
                  tar --sort=name \
                    --mtime="@$SOURCE_DATE_EPOCH" \
                    --owner=0 --group=0 --numeric-owner \
                    --pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime \
                    --zstd -cf $out/pnpm-store.tar.zst .
                )

                runHook postInstall
              '';

              dontConfigure = true;
              dontBuild = true;
              dontFixup = true;
              outputHashMode = "recursive";
              outputHashAlgo = "sha256";
              outputHash = "sha256-I5eh9kR1cxVp0yMDtGiNO1DGPBbAnO0r3SAAFFf2F8s=";
            };

            # Appended here, not set as `pnpmInstallFlags`: without structured
            # attrs a list reaches the hook as one space-joined argument.
            # pnpmConfigHook's clone-or-copy copies on filesystems without
            # reflinks; the unpacked store and node_modules share the build
            # directory, so hardlinks always work and are faster.
            prePnpmInstall = ''
              pnpmInstallFlags+=(${pkgs.lib.escapeShellArgs pnpmPlatformFlags})
              pnpm config set package-import-method hardlink
            '';

            # The source itself already entered the store. Refuse to build a
            # package from config that contains secret-shaped fields.
            preBuild = ''
              pnpm run check:package-config-secrets
            '';

            # Root "build" script builds the production web bundle.
            pnpmBuildScript = "build";

            # No default fixup: stripping would cut the appended payload off the
            # Bun executables, and the only ELF edits this package needs are the
            # two explicit patchelf calls below.
            dontFixup = true;

            nativeBuildInputs = [
              bun
              nodejs
              pnpm
              pkgs.pnpmConfigHook
              pkgs.pnpmBuildHook
              pkgs.makeWrapper
              pkgs.patchelf
            ];

            installPhase = ''
              runHook preInstall

              runtime="$out/libexec/personal-assistant"
              bun scripts/build-bun-server-bundle.mjs "$runtime"

              patchelf --set-rpath \
                "${pkgs.lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib ]}" \
                "$runtime/native/watcher.node"
              # The Claude CLI is Bun-compiled and requests the FHS loader
              # (/lib64/ld-linux-*.so.2), which NixOS lacks. Rewrite only its
              # PT_INTERP: --set-rpath corrupts Bun's appended payload
              # (segfault), and the binary needs nothing beyond glibc.
              #
              # Do NOT wrap it in a script that invokes the loader explicitly
              # (`exec ld-linux ... claude.real "$@"`): that makes /proc/self/exe
              # — and so the CLI's process.execPath — the loader. The CLI exports
              # CLAUDE_CODE_EXECPATH=process.execPath to every Bash-tool shell,
              # and its shell snapshot shadows grep/find/rg with functions that
              # re-exec that path as a multi-call binary, so every `grep`/`find`
              # in an agent shell died with exit 127 (Task-315).
              patchelf --set-interpreter \
                "${pkgs.stdenv.cc.bintools.dynamicLinker}" \
                "$runtime/claude/claude"

              makeWrapper "$runtime/personal-assistant-server" \
                "$out/bin/personal-assistant-server" \
                --add-flags "$runtime/server.js" \
                --set NODE_ENV production \
                --set ASSISTANT_RUNTIME_DIR "$runtime" \
                --set ASSISTANT_BUILD_COMMIT "$ASSISTANT_BUILD_COMMIT" \
                --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.git pkgs.openssh ]}
              # The standalone credential gateway: same runtime, its own entry.
              makeWrapper "$runtime/personal-assistant-server" \
                "$out/bin/pandeck-gateway" \
                --add-flags "$runtime/gateway.js" \
                --set NODE_ENV production \
                --set ASSISTANT_RUNTIME_DIR "$runtime" \
                --set ASSISTANT_BUILD_COMMIT "$ASSISTANT_BUILD_COMMIT"
              # The client-mode entries (docs/deployment.md "Bun package"),
              # wrapped the same way: the edge, the vault, the admin CLI and
              # the relay.
              for entry in \
                pandeck-gateway-edge:gateway-edge.js \
                pandeck-vault:vault.js \
                pandeck-gateway-admin:gateway-admin.js \
                pandeck-relay:relay.js; do
                makeWrapper "$runtime/personal-assistant-server" \
                  "$out/bin/''${entry%%:*}" \
                  --add-flags "$runtime/''${entry#*:}" \
                  --set NODE_ENV production \
                  --set ASSISTANT_RUNTIME_DIR "$runtime" \
                  --set ASSISTANT_BUILD_COMMIT "$ASSISTANT_BUILD_COMMIT"
              done

              runHook postInstall
            '';

            passthru = {
              inherit bun;
              pnpmDeps = finalAttrs.pnpmDeps;
            };

            # Development and the test suites run on Node; this check is what
            # proves the packaged server under the packaged Bun.
            doInstallCheck = true;
            # The runtime probe drives git through the server's spawn broker.
            nativeInstallCheckInputs = [ pkgs.git ];
            installCheckPhase = ''
              runHook preInstallCheck
              bun scripts/test-bun-server-bundle.mjs \
                "$out/libexec/personal-assistant" \
                "$out/bin/personal-assistant-server" \
                "$out/bin/pandeck-gateway"
              for forbiddenSource in "$src" "$PWD"; do
                if grep -R -a -F -l -- "$forbiddenSource" \
                  "$out/libexec/personal-assistant"; then
                  echo "Bun runtime output refers to build source: $forbiddenSource" >&2
                  exit 1
                fi
              done
              "$out/libexec/personal-assistant/claude/claude" --version
              # Each client-mode wrapper reaches its own entry: without
              # arguments it prints that entry's usage and exits 2.
              for entry in \
                pandeck-gateway-edge:gateway-edge \
                pandeck-vault:vault \
                pandeck-gateway-admin:gateway-admin \
                pandeck-relay:relay; do
                status=0
                "$out/bin/''${entry%%:*}" > usage.out 2>&1 || status=$?
                if [ "$status" != 2 ] || ! grep -q "^usage: ''${entry#*:} " usage.out; then
                  echo "''${entry%%:*}: want exit 2 and 'usage: ''${entry#*:}', got $status:" >&2
                  cat usage.out >&2
                  exit 1
                fi
              done
              runHook postInstallCheck
            '';

            meta = {
              description = "Pandeck server + web UI, as a Bun executable bundle";
              mainProgram = "personal-assistant-server";
              platforms = pkgs.lib.platforms.linux;
            };
          });
        in
        pkgs.lib.optionalAttrs pkgs.stdenv.isLinux {
          inherit personal-assistant;
          default = personal-assistant;
        }
        # Speech-to-text model weights, one package per catalog entry
        # (`stt-model-<id>`). The catalog is read from the SAME committed JSON the
        # dev `stt:model` script and the server use, so a URL/hash is never
        # written twice: bumping a model is a one-file edit and this build fails
        # loudly on a stale hash.
        #
        # Deliberately NOT part of the `personal-assistant` closure — CI's
        # nix-build must not pull ~500 MB of weights to validate the app — and
        # deliberately in the Nix store rather than DATA_DIR: immutable,
        # content-addressed, shared by every instance, and absent from the
        # DATA_DIR backups it has no business being in.
        //
        (let
          mkModel = entry: pkgs.stdenvNoCC.mkDerivation {
            pname = "stt-model-${entry.id}";
            version = "1";
            src = pkgs.fetchurl { inherit (entry) url; hash = entry.sha256; };
            sourceRoot = entry.stripPrefix;
            dontBuild = true;
            dontFixup = true;
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              install -Dm444 ${entry.encoder} ${entry.decoder} ${entry.joiner} ${entry.tokens} -t "$out"
              runHook postInstall
            '';
            meta.description = "sherpa-onnx speech-to-text model: ${entry.label}";
          };
        in builtins.listToAttrs (map (entry: {
          name = "stt-model-${entry.id}";
          value = mkModel entry;
        }) sttCatalog))
        // (builtins.listToAttrs (map (entry: {
          name = "tts-model-${entry.id}";
          value = pkgs.stdenvNoCC.mkDerivation {
            pname = "tts-model-${entry.id}";
            version = "1";
            src = pkgs.fetchurl { inherit (entry) url; hash = entry.sha256; };
            sourceRoot = entry.stripPrefix;
            dontBuild = true;
            dontFixup = true;
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp -R . "$out/"
              runHook postInstall
            '';
            meta.description = "sherpa-onnx speech synthesis model: ${entry.label}";
          };
        }) ttsCatalog)));

      checks = forAllSystems (pkgs:
        let
          package = self.packages.${pkgs.stdenv.hostPlatform.system}.personal-assistant;
          closure = pkgs.closureInfo { rootPaths = [ package ]; };
          previewSystem = nixpkgs.lib.nixosSystem {
            inherit (pkgs.stdenv.hostPlatform) system;
            modules = [
              self.nixosModules.default
              {
                services.personal-assistant = {
                  enable = true;
                  user = "alice";
                  tokenFile = "/run/secrets/production-app";
                  publicBaseUrl = "https://production.example.invalid";
                  apnsCredentialFile = "/run/secrets/production-apns";
                  settings.jira.host = "example.atlassian.net";
                  extraEnvironment.PRODUCTION_SECRET_SENTINEL = "must-not-reach-preview";
                  memory = {
                    max = "36G";
                    swapMax = "8G";
                  };
                  prDeployments = {
                    enable = true;
                    memory.max = "8G";
                    domain = "preview.example.invalid";
                    repoUrl = "https://example.invalid/personal-assistant.git";
                    stateDir = "/var/lib/personal-assistant-previews";
                    credentialEnvironmentFile = "/run/secrets/personal-assistant-preview-%i";
                  };
                };
              }
            ];
          };
          productionUnit = previewSystem.config.systemd.services.personal-assistant;
          previewUnit = previewSystem.config.systemd.services."pa-pr@";
          previewDeployExec =
            previewSystem.config.systemd.services."pa-pr-deploy@".serviceConfig.ExecStart;
          previewOrchestrator = pkgs.lib.removeSuffix "/bin/pa-pr deploy %i" previewDeployExec;
          previewGuardExec = previewUnit.serviceConfig.ExecStartPre;
          previewGuard = pkgs.lib.removeSuffix
            " /var/lib/personal-assistant-previews %i"
            previewGuardExec;
          # The rendered unit files, without their store-path context: grepping
          # them must not build the app package they name.
          unitTextOf = system: name: pkgs.writeText name (builtins.unsafeDiscardStringContext
            system.config.systemd.units.${name}.text);
          unitText = unitTextOf previewSystem;
          # The same host with one more module, evaluated only.
          variant = module: previewSystem.extendModules { modules = [ module ]; };
          withPa = settings: variant { services.personal-assistant = settings; };
          orchestratorOf = system: pkgs.lib.removeSuffix "/bin/pa-pr deploy %i"
            system.config.systemd.services."pa-pr-deploy@".serviceConfig.ExecStart;
          refusesPorts = system: builtins.any
            (a: !a.assertion && pkgs.lib.hasPrefix "services.personal-assistant ports must be disjoint" a.message)
            system.config.assertions;
          gatewayOff = withPa { gateway.enable = false; };
          gatewayUnit = previewSystem.config.systemd.services.personal-assistant-gateway;
          previewGatewayUnit = previewSystem.config.systemd.services."pa-pr-gateway@";
          # The own gateway: one sample host with every section on, and
          # variants of it.
          ogScripts = ownGatewayScripts pkgs;
          ownSettings = {
            enable = true;
            uid = 990;
            gid = 990;
            ui = {
              enable = true;
              publicOrigin = "https://gateway.example.invalid";
              oidc.clientId = "oidc-id";
              oidc.clientSecretFile = "/run/secrets/oidc";
              allow.emails = [ "user@example.invalid" ];
              githubPersonalTokens = true;
              slackUserTokens = true;
              tempo = true;
              atlassian.site = "example.atlassian.net";
            };
            google = {
              clientId = "google-id";
              clientSecretFile = "/run/secrets/google";
            };
          };
          withOwn = extra: withPa { ownGateway = pkgs.lib.recursiveUpdate ownSettings extra; };
          ownOn = withOwn { };
          refusesOwnGateway = system: builtins.any
            (a: !a.assertion && pkgs.lib.hasPrefix "services.personal-assistant.ownGateway:" a.message)
            system.config.assertions;
        in pkgs.lib.optionalAttrs pkgs.stdenv.isLinux ((import ./nix/gateway-client-checks.nix {
          inherit pkgs ownOn previewSystem withPa unitTextOf;
        }) // {
          # The module's default package is this one, so production runs the
          # closure checked here.
          personal-assistant-closure =
            assert productionUnit.serviceConfig.ExecStart == pkgs.lib.getExe package;
            pkgs.runCommand "personal-assistant-closure" { } ''
              paths=$(cat ${closure}/store-paths)
              if printf '%s\n' "$paths" | grep -E '/[^/]*(nodejs|tsx|node_modules)[^/]*$'; then
                echo "Package closure contains Node, tsx, or node_modules" >&2
                exit 1
              fi
              if printf '%s\n' "$paths" | grep -E '/[^/]*-source$'; then
                echo "Package closure contains a source derivation" >&2
                exit 1
              fi
              printf '%s\n' "$paths" | grep -q '/[^/]*git-'
              printf '%s\n' "$paths" | grep -q '/[^/]*openssh-'
              test -x ${package}/bin/personal-assistant-server
              mkdir "$out"
            '';

          personal-assistant-preview-isolation =
            assert productionUnit.serviceConfig.EnvironmentFile == "/run/secrets/production-app";
            assert previewUnit.serviceConfig.EnvironmentFile == [
              "/var/lib/personal-assistant-previews/%i/env"
              "/run/secrets/personal-assistant-preview-%i"
            ];
            assert !(previewUnit.environment ? PRODUCTION_SECRET_SENTINEL);
            assert !(previewUnit.environment ? ASSISTANT_PUBLIC_BASE_URL);
            assert !(previewUnit.environment ? APNS_CREDENTIAL_FILE);
            assert productionUnit.environment.ASSISTANT_PUBLIC_BASE_URL == "https://production.example.invalid";
            assert productionUnit.environment.APNS_CREDENTIAL_FILE == "/run/secrets/production-apns";
            assert builtins.fromJSON (builtins.readFile productionUnit.environment.ASSISTANT_CONFIG)
              == { jira.host = "example.atlassian.net"; };
            assert previewUnit.environment.ASSISTANT_CONFIG == productionUnit.environment.ASSISTANT_CONFIG;
            assert previewUnit.environment.HOME == "/var/lib/personal-assistant-previews/%i/home";
            assert previewUnit.environment.XDG_CONFIG_HOME == "/var/lib/personal-assistant-previews/%i/home/.config";
            assert previewGuardExec == "${previewGuard} /var/lib/personal-assistant-previews %i";
            # The gateway switch reaches both units (default on).
            assert productionUnit.environment.ASSISTANT_GATEWAY == "1";
            assert productionUnit.environment.ASSISTANT_GATEWAY_PORT == "8788";
            assert productionUnit.environment.ASSISTANT_GATEWAY_SOCKET
              == "/run/personal-assistant-gateway/control.sock";
            assert previewUnit.environment.ASSISTANT_GATEWAY == "1";
            pkgs.runCommand "personal-assistant-preview-isolation" { } ''
              script=${previewOrchestrator}/bin/pa-pr
              guard=${previewGuard}
              # The preview's port and socket reach both preview units through
              # the instance env file.
              grep -Fq "printf 'ASSISTANT_GATEWAY_PORT=%s\\n' \"\$gport\"" "$script"
              grep -Fq "printf 'ASSISTANT_GATEWAY_SOCKET=%s\\n' \"\$gsock\"" "$script"
              grep -Fq 'gsock="$data/gateway/control.sock"' "$script"
              grep -Fq 'PREVIEW_STATE_VERSION=1' "$script"
              grep -Fq 'refusing to use it' "$script"
              grep -Fq 'systemctl stop "pa-pr@$num.service"' "$script"
              grep -Fq 'Provisioning empty preview state' "$script"
              if grep -Fq '.backup' "$script" || grep -Fq 'cp -a' "$script"; then
                echo "Preview orchestration still copies production state" >&2
                exit 1
              fi

              state="$TMPDIR/previews"
              mkdir -p "$state/7/data" "$state/7/home"
              touch "$state/7/data/preserved"
              if "$guard" "$state" 7; then
                echo "Direct preview start accepted unmarked legacy state" >&2
                exit 1
              fi
              test -f "$state/7/data/preserved"
              printf '1\n' > "$state/7/.preview-state-version"
              "$guard" "$state" 7
              rm -rf "$state/7/home"
              if "$guard" "$state" 7; then
                echo "Direct preview start accepted incomplete isolated state" >&2
                exit 1
              fi
              test -f "$state/7/data/preserved"
              mkdir "$out"
            '';

          # AC9's unit fields for the production gateway, its preview template
          # and their ties to the app units.
          personal-assistant-gateway-unit =
            assert gatewayUnit.restartIfChanged == false;
            assert gatewayUnit.wantedBy == [ "multi-user.target" ];
            assert gatewayUnit.serviceConfig.User == "alice";
            assert gatewayUnit.serviceConfig.ExecStart == "${package}/bin/pandeck-gateway";
            assert gatewayUnit.environment.DATA_DIR == productionUnit.environment.DATA_DIR;
            assert gatewayUnit.environment.HOME == productionUnit.environment.HOME;
            assert gatewayUnit.environment.ASSISTANT_GATEWAY_PORT == "8788";
            assert gatewayUnit.environment.ASSISTANT_GATEWAY_SOCKET
              == productionUnit.environment.ASSISTANT_GATEWAY_SOCKET;
            assert gatewayUnit.path == productionUnit.path;
            assert !(gatewayUnit.environment ? PRODUCTION_SECRET_SENTINEL);
            assert !(gatewayUnit.serviceConfig ? EnvironmentFile);
            assert builtins.elem "personal-assistant-gateway.service" productionUnit.wants;
            assert builtins.elem "personal-assistant-gateway.service" productionUnit.after;
            assert previewGatewayUnit.restartIfChanged == false;
            assert previewGatewayUnit.wantedBy == [ ];
            assert previewGatewayUnit.serviceConfig.EnvironmentFile
              == [ "/var/lib/personal-assistant-previews/%i/env" ];
            assert previewGatewayUnit.serviceConfig.ExecStartPre == previewGuardExec;
            assert previewGatewayUnit.environment.HOME == previewUnit.environment.HOME;
            assert !(previewGatewayUnit.environment ? PRODUCTION_SECRET_SENTINEL);
            assert builtins.elem "pa-pr-gateway@%i.service" previewUnit.wants;
            assert builtins.elem "pa-pr-gateway@%i.service" previewUnit.after;
            pkgs.runCommand "personal-assistant-gateway-unit" { } ''
              expect() {
                grep -qx "$2" "$1" || { echo "$1 lacks '$2'" >&2; exit 1; }
              }
              refuse() {
                if grep -q "^$2=" "$1"; then echo "$1 sets $2" >&2; exit 1; fi
              }
              gateway=${unitText "personal-assistant-gateway.service"}
              previewGateway=${unitText "pa-pr-gateway@.service"}
              server=${unitText "personal-assistant.service"}
              preview=${unitText "pa-pr@.service"}
              for unit in "$gateway" "$previewGateway"; do
                expect "$unit" 'X-RestartIfChanged=false'
                expect "$unit" 'Restart=on-failure'
                expect "$unit" 'RestartSec=2'
                expect "$unit" 'StartLimitIntervalSec=300'
                expect "$unit" 'StartLimitBurst=5'
                expect "$unit" 'TimeoutStopSec=3min'
                expect "$unit" 'KillMode=mixed'
                # Login holds need the server's processes in view, and the
                # gateway's lifetime is never tied to the server's.
                for key in PrivatePIDs ProtectProc PrivateTmp PartOf BindsTo; do
                  refuse "$unit" "$key"
                done
              done
              expect "$gateway" 'RuntimeDirectory=personal-assistant-gateway'
              expect "$gateway" 'RuntimeDirectoryMode=0700'
              expect "$gateway" 'RuntimeDirectoryPreserve=yes'
              refuse "$previewGateway" RuntimeDirectory
              # The app units want their gateway but never tie their lifetime
              # to it, nor it to them.
              for unit in "$server" "$preview"; do
                for key in Requires Requisite BindsTo PartOf; do
                  refuse "$unit" "$key"
                done
              done
              script=${previewOrchestrator}/bin/pa-pr
              restartGateway=$(grep -n 'systemctl restart "pa-pr-gateway@$num.service"' "$script" | cut -d: -f1)
              restartApp=$(grep -n 'systemctl restart "pa-pr@$num.service"' "$script" | cut -d: -f1)
              [ -n "$restartGateway" ] && [ -n "$restartApp" ] \
                && [ "$restartGateway" -lt "$restartApp" ] \
                || { echo "pa-pr deploy must restart the gateway, then the app" >&2; exit 1; }
              [ "$(grep -c 'systemctl stop "pa-pr-gateway@$num.service"' "$script")" = 2 ] \
                || { echo "pa-pr must stop the gateway on teardown and on refused state" >&2; exit 1; }
              grep -Fq "printf 'ASSISTANT_GATEWAY_PACKAGE=%s\\n' \"\$pkg/bin/pandeck-gateway\"" "$script"
              grep -Eq '^ *GATEWAY_ENABLED=1$' "$script"
              mkdir "$out"
            '';

          # The rollback: gateway.enable = false leaves no gateway unit and
          # turns the switch off on both app units.
          personal-assistant-gateway-off =
            let
              off = gatewayOff.config.systemd.services;
            in
            assert !(off ? personal-assistant-gateway);
            assert !(off ? "pa-pr-gateway@");
            assert off.personal-assistant.environment.ASSISTANT_GATEWAY == "0";
            assert !(off.personal-assistant.environment ? ASSISTANT_GATEWAY_SOCKET);
            assert off."pa-pr@".environment.ASSISTANT_GATEWAY == "0";
            assert !(builtins.elem "personal-assistant-gateway.service" off.personal-assistant.wants);
            assert !(builtins.elem "pa-pr-gateway@%i.service" off."pa-pr@".wants);
            assert !(refusesPorts gatewayOff);
            pkgs.runCommand "personal-assistant-gateway-off" { } ''
              script=${orchestratorOf gatewayOff}/bin/pa-pr
              grep -Eq '^ *GATEWAY_ENABLED=0$' "$script"
              mkdir "$out"
            '';

          # Preview port arithmetic and the disjoint-range assertion. `pa-pr
          # ports` runs here with an empty environment and no PATH, so it can
          # only succeed without touching HOME, git or the filesystem.
          personal-assistant-preview-ports =
            let
              highGateway = withPa { prDeployments.gatewayPortBase = 60000; };
            in
            assert !(refusesPorts previewSystem);
            assert refusesPorts (withPa { gateway.port = 9200; });
            assert refusesPorts (withPa { prDeployments.portBase = 18800; });
            assert refusesPorts (withPa { port = 8800; });
            pkgs.runCommand "personal-assistant-preview-ports" { } ''
              script=${previewOrchestrator}/bin/pa-pr
              high=${orchestratorOf highGateway}/bin/pa-pr
              run() { env -i PATH=/nonexistent "$@"; }
              expect() {
                got=$(run "$script" ports "$1")
                [ "$got" = "$2" ] || { echo "ports $1: got '$got', want '$2'" >&2; exit 1; }
              }
              refused() {
                if run "$1" ports "$2" >/dev/null 2>&1; then
                  echo "$1 ports $2 was accepted" >&2; exit 1
                fi
              }
              expect 1 '8801 18801'
              expect 400 '9200 19200'
              expect 9999 '18799 28799'
              refused "$script" 10000
              refused "$script" 0
              refused "$script" 012
              refused "$script" x1
              refused "$script" ""
              refused "$script" 99999999999999999999
              refused "$high" 5536
              [ "$(run "$high" ports 5535)" = '14335 65535' ]
              # Answered before the script sets HOME or touches git.
              portsLine=$(grep -n '= ports ]' "$script" | cut -d: -f1)
              homeLine=$(grep -n '^ *export HOME=' "$script" | cut -d: -f1)
              [ -n "$portsLine" ] && [ -n "$homeLine" ] && [ "$portsLine" -lt "$homeLine" ] \
                || { echo "pa-pr ports must run before HOME/git setup" >&2; exit 1; }
              mkdir "$out"
            '';

          personal-assistant-oom-policy = pkgs.runCommand "personal-assistant-oom-policy" { } ''
            expect() {
              grep -qx "$2" "$1" || { echo "$1 lacks '$2'" >&2; exit 1; }
            }
            refuse() {
              if grep -q "^$2=" "$1"; then echo "$1 sets $2" >&2; exit 1; fi
            }
            production=${unitText "personal-assistant.service"}
            preview=${unitText "pa-pr@.service"}
            for unit in "$production" "$preview"; do
              expect "$unit" 'OOMPolicy=continue'
              expect "$unit" 'OOMScoreAdjust=-900'
              expect "$unit" 'ManagedOOMPreference=avoid'
              refuse "$unit" MemoryHigh
            done
            expect "$production" 'MemoryMax=36G'
            expect "$production" 'MemorySwapMax=8G'
            expect "$preview" 'MemoryMax=8G'
            refuse "$preview" MemorySwapMax
            mkdir "$out"
          '';

          # The own gateway's user, state, units and store bases
          # (docs/deployment.md "Own gateway units"), the restart chain above
          # all: a deploy must neither restart nor stop any unit of it.
          personal-assistant-own-gateway-units =
            let
              lib = pkgs.lib;
              c = ownOn.config;
              setup = c.systemd.services.pandeck-gateway-setup;
              vault = c.systemd.services.pandeck-vault;
              edge = c.systemd.services.pandeck-gateway-edge;
              admin = "${package}/bin/pandeck-gateway-admin";
              state = "/var/lib/pandeck-gateway";
              # "<script> <base> <out>": the store base the renderer reads, a
              # builtins.toFile path. Without the line's context, so reading it
              # does not build the renderer during evaluation.
              baseOf = execStartPre: builtins.fromJSON (builtins.readFile
                (builtins.elemAt (lib.splitString " " (builtins.unsafeDiscardStringContext execStartPre)) 1));
              uiBase = baseOf edge.serviceConfig.ExecStartPre;
              vaultBase = baseOf vault.serviceConfig.ExecStartPre;
              noGoogle = withOwn { google = { clientId = null; clientSecretFile = null; }; };
              noGoogleUnits = noGoogle.config.systemd.services;
              forgejoOn = withOwn { ui.forgejo.baseUrl = "https://git.example.invalid"; };
              # The Slack paste switch off (the default): no `slack` key.
              noSlackPaste = withOwn { ui.slackUserTokens = false; };
              # Tempo left unset: the default renders `tempo = false`.
              tempoDefault = withPa {
                ownGateway = ownSettings // { ui = builtins.removeAttrs ownSettings.ui [ "tempo" ]; };
              };
              holdsSecret = value:
                if builtins.isAttrs value then
                  lib.any (name: name == "clientSecret" || holdsSecret value.${name})
                    (builtins.attrNames value)
                else if builtins.isList value then lib.any holdsSecret value
                else false;
              packageNames = map (p: p.pname or p.name or "") c.environment.systemPackages;
            in
            assert !(refusesOwnGateway ownOn);
            assert c.users.users.pandeck-gateway.isSystemUser;
            assert c.users.users.pandeck-gateway.uid == 990;
            assert c.users.users.pandeck-gateway.group == "pandeck-gateway";
            assert c.users.users.pandeck-gateway.home == state;
            assert c.users.groups.pandeck-gateway.gid == 990;
            assert lib.all (rule: builtins.elem rule c.systemd.tmpfiles.rules) [
              "d ${state} 0755 root root - -"
              "d ${state}/edge 0700 pandeck-gateway pandeck-gateway - -"
              "d ${state}/vault 0700 pandeck-gateway pandeck-gateway - -"
              "d ${state}/vault/accounts 0700 pandeck-gateway pandeck-gateway - -"
              "d ${state}/seal 0700 pandeck-gateway pandeck-gateway - -"
              "d ${state}/ui-tls 0755 pandeck-gateway pandeck-gateway - -"
            ];
            assert builtins.elem "pandeck-gateway-admin" packageNames;
            # The whole Requires= chain is operator-restarted only (R5).
            assert setup.restartIfChanged == false;
            assert vault.restartIfChanged == false;
            assert edge.restartIfChanged == false;
            # Setup starts only through its dependants; both start at boot.
            assert setup.wantedBy == [ ];
            assert vault.wantedBy == [ "multi-user.target" ];
            assert edge.wantedBy == [ "multi-user.target" ];
            assert vault.requires == [ "pandeck-gateway-setup.service" ];
            assert builtins.elem "pandeck-gateway-setup.service" vault.after;
            assert edge.requires == [ "pandeck-gateway-setup.service" ];
            assert builtins.elem "pandeck-gateway-setup.service" edge.after;
            assert builtins.elem "pandeck-vault.service" edge.wants;
            assert builtins.elem "pandeck-vault.service" edge.after;
            assert setup.serviceConfig.Type == "oneshot";
            assert setup.serviceConfig.RemainAfterExit;
            assert lib.all (unit: unit.serviceConfig.User == "pandeck-gateway") [ setup vault edge ];
            assert setup.serviceConfig.ExecStart
              == "${ogScripts.setup} ${admin} ${state} ${state}/seal/recipient-key.pem ${state}/ui-tls";
            assert vault.serviceConfig.ExecStart
              == "${package}/bin/pandeck-vault --state-dir ${state}/vault --bind-host 127.0.0.1 --port 8794 --integrations-config /run/pandeck-vault/integrations.json";
            assert vault.serviceConfig.TemporaryFileSystem
              == "${state}/vault/accounts:mode=0700,uid=990,gid=990,nosuid,nodev,noexec,size=64m";
            assert vault.serviceConfig.KillMode == "control-group";
            assert vault.serviceConfig.RuntimeDirectory == "pandeck-vault";
            assert vault.serviceConfig.LoadCredential == "google-client-secret:/run/secrets/google";
            assert lib.hasPrefix "${ogScripts.renderIntegrations} /nix/store/" vault.serviceConfig.ExecStartPre;
            assert lib.hasSuffix " /run/pandeck-vault/integrations.json" vault.serviceConfig.ExecStartPre;
            assert vault.serviceConfig.ExecStartPost
              == "${ogScripts.unlock} ${admin} ${state}/vault /run/pandeck-vault/control.sock 30";
            assert edge.serviceConfig.ExecStart
              == "${package}/bin/pandeck-gateway-edge --state-dir ${state}/edge --port 8789 --model-port 8790 --client-port 8791 --enroll-port 8792 --vault-host 127.0.0.1 --vault-port 8794 --ui-config /run/pandeck-gateway-edge/ui.json";
            assert edge.serviceConfig.KillMode == "mixed";
            assert edge.serviceConfig.RuntimeDirectory == "pandeck-gateway-edge";
            assert edge.serviceConfig.LoadCredential == "oidc-client-secret:/run/secrets/oidc";
            assert lib.hasPrefix "${ogScripts.renderUi} /nix/store/" edge.serviceConfig.ExecStartPre;
            assert lib.hasSuffix " /run/pandeck-gateway-edge/ui.json" edge.serviceConfig.ExecStartPre;
            assert (baseOf forgejoOn.config.systemd.services.pandeck-gateway-edge.serviceConfig.ExecStartPre).forgejo
              == { baseUrl = "https://git.example.invalid"; };
            assert !(refusesOwnGateway forgejoOn);
            assert uiBase == {
              port = 8793;
              publicOrigin = "https://gateway.example.invalid";
              certFile = "${state}/ui-tls/cert.pem";
              keyFile = "${state}/ui-tls/key.pem";
              oidc = { issuer = "https://accounts.google.com"; clientId = "oidc-id"; };
              allow = { emails = [ "user@example.invalid" ]; emailDomains = [ ]; claims = { }; };
              githubPersonalTokens = true;
              context7 = false;
              braveSearch = false;
              tempo = true;
              mcpOAuth = false;
              slack = { userTokens = true; };
              atlassian = { site = "example.atlassian.net"; emailFromSignIn = false; };
              google = { clientId = "google-id"; };
            };
            assert !(holdsSecret uiBase);
            assert !((baseOf noSlackPaste.config.systemd.services.pandeck-gateway-edge.serviceConfig.ExecStartPre) ? slack);
            assert (baseOf tempoDefault.config.systemd.services.pandeck-gateway-edge.serviceConfig.ExecStartPre).tempo == false;
            assert vaultBase == { google = { clientId = "google-id"; }; };
            # Without Google: no vault client file, credential or page section.
            assert !(refusesOwnGateway noGoogle);
            assert noGoogleUnits.pandeck-vault.serviceConfig.ExecStart
              == "${package}/bin/pandeck-vault --state-dir ${state}/vault --bind-host 127.0.0.1 --port 8794";
            assert !(noGoogleUnits.pandeck-vault.serviceConfig ? LoadCredential);
            assert !(noGoogleUnits.pandeck-vault.serviceConfig ? ExecStartPre);
            assert !((baseOf noGoogleUnits.pandeck-gateway-edge.serviceConfig.ExecStartPre) ? google);
            pkgs.runCommand "personal-assistant-own-gateway-units" { } ''
              expect() {
                grep -qx -- "$2" "$1" || { echo "$1 lacks '$2'" >&2; exit 1; }
              }
              setup=${unitTextOf ownOn "pandeck-gateway-setup.service"}
              vault=${unitTextOf ownOn "pandeck-vault.service"}
              edge=${unitTextOf ownOn "pandeck-gateway-edge.service"}
              for unit in "$setup" "$vault" "$edge"; do
                expect "$unit" 'X-RestartIfChanged=false'
                expect "$unit" 'User=pandeck-gateway'
                expect "$unit" 'UMask=0077'
                expect "$unit" 'ProtectHome=true'
                expect "$unit" 'NoNewPrivileges=true'
                # A secret file's path is named only by LoadCredential=.
                if grep '/run/secrets/' "$unit" | grep -qv '^LoadCredential='; then
                  echo "$unit names a secret file outside LoadCredential=" >&2; exit 1
                fi
              done
              expect "$setup" 'Type=oneshot'
              expect "$setup" 'RemainAfterExit=true'
              for unit in "$vault" "$edge"; do
                expect "$unit" 'Requires=pandeck-gateway-setup.service'
                expect "$unit" 'Restart=on-failure'
                expect "$unit" 'RestartSec=2'
                expect "$unit" 'TimeoutStopSec=3min'
                expect "$unit" 'StartLimitIntervalSec=300'
                expect "$unit" 'StartLimitBurst=5'
                expect "$unit" 'RuntimeDirectoryMode=0700'
                expect "$unit" 'PrivateTmp=true'
              done
              expect "$vault" 'KillMode=control-group'
              expect "$vault" 'TemporaryFileSystem=${state}/vault/accounts:mode=0700,uid=990,gid=990,nosuid,nodev,noexec,size=64m'
              expect "$vault" 'LoadCredential=google-client-secret:/run/secrets/google'
              expect "$edge" 'KillMode=mixed'
              expect "$edge" 'Wants=pandeck-vault.service'
              expect "$edge" 'LoadCredential=oidc-client-secret:/run/secrets/oidc'
              mkdir "$out"
            '';

          # Off by default: nothing of the own gateway exists, and turning it
          # on changes none of the existing units (AC10); its guards (AC11).
          personal-assistant-own-gateway-off =
            let
              lib = pkgs.lib;
              c = previewSystem.config;
              packageNames = map (p: p.pname or p.name or "") c.environment.systemPackages;
              sameUnit = name:
                ownOn.config.systemd.units.${name}.text == c.systemd.units.${name}.text;
            in
            assert !(c.systemd.services ? pandeck-gateway-setup);
            assert !(c.systemd.services ? pandeck-vault);
            assert !(c.systemd.services ? pandeck-gateway-edge);
            assert !(c.users.users ? pandeck-gateway);
            assert !(c.users.groups ? pandeck-gateway);
            assert !(lib.any (rule: lib.hasInfix "/var/lib/pandeck-gateway" rule) c.systemd.tmpfiles.rules);
            assert !(builtins.elem "pandeck-gateway-admin" packageNames);
            assert lib.all sameUnit [
              "personal-assistant.service"
              "personal-assistant-gateway.service"
              "pa-pr@.service"
              "pa-pr-gateway@.service"
            ];
            assert !(refusesOwnGateway previewSystem);
            assert !(refusesOwnGateway ownOn);
            assert refusesOwnGateway (withOwn { uid = null; });
            assert refusesOwnGateway (withOwn { gid = null; });
            assert refusesOwnGateway (withOwn { vault.port = 0; });
            assert refusesOwnGateway (withOwn { ui.port = 8794; });
            assert refusesOwnGateway (withOwn { edge.port = 8787; });
            assert refusesOwnGateway (withOwn { edge.modelPort = 8788; });
            assert refusesOwnGateway (withOwn { edge.enrollPort = 8800; });
            assert refusesOwnGateway (withOwn { ui.publicOrigin = "https://gateway.example.invalid/path"; });
            assert refusesOwnGateway (withOwn { ui.publicOrigin = "http://gateway.example.invalid"; });
            assert refusesOwnGateway (withOwn { ui.publicOrigin = null; });
            assert lib.all (origin: refusesOwnGateway (withOwn { ui.publicOrigin = origin; })) [
              "https://gateway.example.invalid:443"
              "https://Gateway.example.invalid"
              "https://gateway.example.invalid?x"
              "https://u@gateway.example.invalid"
              "https://gateway.example.invalid#x"
              "https://gateway.example.invalid:0444"
              "https://gateway.example.invalid:65536"
              "https://127.1"
              "https://gateway.0x"
              "https://0x"
              "https://xn--a.example.invalid"
              "https://gateway.example.xn--p1ai"
            ];
            assert lib.all (origin: !(refusesOwnGateway (withOwn { ui.publicOrigin = origin; }))) [
              "https://gateway.example.invalid:8443"
              "https://localhost"
              "https://127.0.0.1:8443"
              "https://gateway.0xg"
              "https://0x.example.invalid"
            ];
            assert lib.all (origin: refusesOwnGateway (withOwn { ui.forgejo.baseUrl = origin; })) [
              ("https://" + lib.concatStrings (lib.replicate 2041 "a") + ".invalid")
              "http://git.example.invalid"
              "https://u@git.example.invalid"
              "https://git.example.invalid?x"
              "https://git.example.invalid#x"
              ""
              "https://git.example.invalid/"
              "https://git.example.invalid/api/v1"
              "https://Git.example.invalid"
              "https://git.example.invalid:443"
              "https://git.example.invalid/forgejo"
              "https://git.example.xn--p1ai"
              "https://xn--zz.example.invalid"
              "https://git.0x"
              "https://127.1"
            ];
            assert lib.all (origin: !(refusesOwnGateway (withOwn { ui.forgejo.baseUrl = origin; }))) [
              "https://git.example.invalid"
              "https://git.codecluster.net"
              "https://git.example.invalid:3000"
              "https://127.0.0.1:3000"
              ("https://" + lib.concatStrings (lib.replicate 2032 "a") + ".invalid")
              "https://git.example.invalid:0"
            ];
            assert lib.all (path: refusesOwnGateway (withOwn { stateDir = path; })) [
              "relative" "/var/lib/pandeck gateway" "/var/lib/gateway%h"
              "/var/lib/gateway:opts" "/var/lib/gateway\nextra"
              "/var/lib/gateway\\escape" "/var/lib/gateway\"quote"
            ];
            assert refusesOwnGateway (withOwn { user = "gateway user"; });
            assert refusesOwnGateway (withOwn { group = "gateway%h"; });
            assert refusesOwnGateway (withOwn { google.clientSecretFile = "/run/secrets/google%h"; });
            assert refusesOwnGateway (withOwn { ui.certFile = "/run/cert\nextra"; ui.keyFile = "/run/key"; });
            assert refusesOwnGateway (withOwn { ui.oidc.clientSecretFile = null; });
            assert refusesOwnGateway (withOwn { ui.allow.emails = [ ]; });
            assert refusesOwnGateway (withOwn { ui.certFile = "/run/secrets/ui-cert.pem"; });
            assert refusesOwnGateway (withOwn { google.clientSecretFile = null; });
            assert refusesOwnGateway (withOwn { ui.oidc.clientSecretFile = "/nix/store/0000000000000000000000000000000-oidc"; });
            assert refusesOwnGateway (withOwn { google.clientSecretFile = "secrets/google"; });
            assert refusesOwnGateway (withOwn { vault.recipientKeyFile = "seal/recipient-key.pem"; });
            # A previewless host has no preview range to stay below.
            assert !(refusesOwnGateway ((withOwn { edge.enrollPort = 8800; }).extendModules {
              modules = [ { services.personal-assistant.prDeployments.enable = pkgs.lib.mkForce false; } ];
            }));
            pkgs.runCommand "personal-assistant-own-gateway-off" { } ''
              mkdir "$out"
            '';

          # The helper scripts against a stub admin that records argv and
          # stdin (AC4, AC7-AC9): setup is idempotent, unlock is fail-closed,
          # renderers inject without printing, and nothing prints a secret.
          personal-assistant-own-gateway-scripts = pkgs.runCommand "personal-assistant-own-gateway-scripts"
            { nativeBuildInputs = [ pkgs.openssl pkgs.jq pkgs.python3 ]; } ''
            set -euo pipefail
            fail() { echo "$*" >&2; exit 1; }
            stub="$TMPDIR/admin"
            cat > "$stub" <<'EOF'
            #!${pkgs.runtimeShell}
            printf '%s\n' "$*" >> "$STUB_DIR/calls"
            env >> "$STUB_DIR/env"
            case "$*" in
              *" vault-recipient add "*)
                prev=
                for a in "$@"; do
                  [ "$prev" = --pem ] && cp "$a" "$STUB_DIR/pub"
                  prev="$a"
                done ;;
              *" vault-recipient list")
                cat "$STUB_DIR/list"
                exit "$(cat "$STUB_DIR/list-status")" ;;
              *" unlock")
                cat >> "$STUB_DIR/unlock-stdin"
                echo "unlocked: 0 records opened, 0 did not" ;;
              *" vault-init "* | *" vault-pair "*)
                printf -- '-----BEGIN CERTIFICATE-----\nstub\n-----END CERTIFICATE-----\n' ;;
            esac
            EOF
            chmod +x "$stub"
            setup=${ogScripts.setup}
            unlock=${ogScripts.unlock}
            renderUi=${ogScripts.renderUi}
            renderIntegrations=${ogScripts.renderIntegrations}

            # --- setup: twice, the second run reuses every key ---
            state="$TMPDIR/state"
            mkdir -p "$state/vault" "$state/edge" "$state/seal" "$state/ui-tls"
            key="$state/seal/recipient-key.pem"
            export STUB_DIR="$TMPDIR/setup"
            mkdir "$STUB_DIR"
            : > "$STUB_DIR/list"
            echo 0 > "$STUB_DIR/list-status"
            for run in 1 2; do
              "$setup" "$stub" "$state" "$key" "$state/ui-tls" > "$STUB_DIR/out$run" 2>&1
              [ "$(stat -c %a "$key")" = 600 ] || fail "seal key mode"
              [ "$(stat -c %a "$state/ui-tls/key.pem")" = 600 ] || fail "ui key mode"
              [ "$(stat -c %a "$state/ui-tls/cert.pem")" = 644 ] || fail "ui cert mode"
              cp "$key" "$TMPDIR/key$run"
              cp "$state/ui-tls/key.pem" "$TMPDIR/uikey$run"
              cp "$state/ui-tls/cert.pem" "$TMPDIR/uicert$run"
            done
            cmp "$TMPDIR/key1" "$TMPDIR/key2" || fail "setup replaced the seal key"
            cmp "$TMPDIR/uikey1" "$TMPDIR/uikey2" || fail "setup replaced the page key"
            cmp "$TMPDIR/uicert1" "$TMPDIR/uicert2" || fail "setup replaced the page certificate"
            openssl pkey -in "$key" -noout -text | grep -q 'NIST CURVE: P-256' || fail "seal key is not P-256"
            openssl pkey -in "$key" -pubout | cmp - "$STUB_DIR/pub" || fail "recipient is not the seal key"
            openssl x509 -in "$state/ui-tls/cert.pem" -noout -ext subjectAltName \
              | grep -q 'DNS:localhost, IP Address:127.0.0.1' || fail "page certificate SAN"
            count() { grep -cE "$1" "$STUB_DIR/calls" || true; }
            [ "$(count "^--state-dir $state/vault vault-recipient add --pem /.*/recipient\.pub --private-key $key$")" = 2 ] || fail "recipient add"
            [ "$(count "^--state-dir $state/vault vault-init --host 127\.0\.0\.1 --host localhost$")" = 2 ] || fail "vault-init"
            [ "$(count "^--state-dir $state/edge vault-pair --vault-cert /.*/vault-cert\.pem$")" = 2 ] || fail "vault-pair"
            [ "$(count "^--state-dir $state/vault vault-init --edge-cert /.*/edge-cert\.pem$")" = 2 ] || fail "vault-init --edge-cert"
            [ "$(count "^--state-dir $state/vault vault-recipient list$")" = 2 ] || fail "setup did not inspect recipients"
            [ "$(wc -l < "$STUB_DIR/calls")" = 10 ] || fail "setup made other admin calls"
            if cat "$STUB_DIR"/out* | grep -q 'PRIVATE KEY'; then fail "setup printed key material"; fi
            # Without a TLS directory there is no page pair to make.
            state2="$TMPDIR/state2"
            mkdir -p "$state2/seal" "$state2/ui-tls"
            "$setup" "$stub" "$state2" "$state2/seal/recipient-key.pem" - > /dev/null
            [ -z "$(ls -A "$state2/ui-tls")" ] || fail "setup made a page pair without a TLS directory"

            # A bad/failed listing must stop setup before any write command.
            for badList in malformed failed; do
              export STUB_DIR="$TMPDIR/setup-$badList"
              mkdir "$STUB_DIR"
              echo unexpected > "$STUB_DIR/list"
              if [ "$badList" = failed ]; then echo 1; else echo 0; fi > "$STUB_DIR/list-status"
              if "$setup" "$stub" "$state2" "$state2/seal/absent.pem" - > "$STUB_DIR/out" 2>&1; then
                fail "setup accepted $badList listing"
              fi
              [ ! -e "$state2/seal/absent.pem" ] || fail "setup generated a key after $badList listing"
              [ "$(wc -l < "$STUB_DIR/calls")" = 1 ] || fail "setup wrote after $badList listing"
            done

            # Real admin persistence: setup must refuse before generating a
            # new key or changing metadata when an operator changes its path.
            realAdmin=${package}/bin/pandeck-gateway-admin
            realState="$TMPDIR/real-state"
            mkdir -p "$realState"/{vault,edge,seal}
            realKey="$realState/seal/key.pem"
            "$setup" "$realAdmin" "$realState" "$realKey" - > real-setup.log 2>&1
            cp "$realState/vault/vault-recipients.json" recipients.before
            cp "$realKey" key.before
            "$setup" "$realAdmin" "$realState" "$realKey" - >> real-setup.log 2>&1
            cmp recipients.before "$realState/vault/vault-recipients.json"
            cmp key.before "$realKey"
            refuse_setup() {
              if "$setup" "$realAdmin" "$realState" "$1" - >> real-setup.log 2>&1; then
                fail "setup accepted a changed recipient key"
              fi
              cmp recipients.before "$realState/vault/vault-recipients.json"
            }
            moved="$realState/seal/moved.pem"
            mv "$realKey" "$moved"
            refuse_setup "$moved"
            cmp key.before "$moved"
            refuse_setup "$realState/seal/fresh.pem"
            [ ! -e "$realState/seal/fresh.pem" ] || fail "setup generated a replacement key"
            refuse_setup "$realKey"
            [ ! -e "$realKey" ] || fail "setup replaced a missing registered key"
            mv "$moved" "$realKey"
            openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$moved" 2>/dev/null
            cp "$moved" fresh.before
            refuse_setup "$moved"
            cmp fresh.before "$moved"
            # A different key at the SAME registered path also cannot rotate.
            mv "$realKey" "$realState/seal/original.pem"
            cp "$moved" "$realKey"
            refuse_setup "$realKey"
            cmp fresh.before "$realKey"
            mv "$realState/seal/original.pem" "$realKey"
            # Invalid on-disk list: the real reader must fail closed.
            printf 'invalid\n' > "$realState/vault/vault-recipients.json"
            if "$setup" "$realAdmin" "$realState" "$realState/seal/absent.pem" - >> real-setup.log 2>&1; then
              fail "setup accepted an unreadable recipient list"
            fi
            [ ! -e "$realState/seal/absent.pem" ] || fail "setup made a key after list failure"
            grep -qx invalid "$realState/vault/vault-recipients.json"
            if grep -q 'PRIVATE KEY' real-setup.log; then fail "setup printed a private key"; fi

            # --- unlock: only a provably software-only vault ---
            sock="$TMPDIR/control.sock"
            python3 -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$sock"
            kid=$(printf '%064d' 0)
            soft="$kid\tsoftware\t/var/lib/pandeck-gateway/seal/recipient-key.pem\n"
            piv="''${kid%0}1\tpiv\tslot 9d\n"
            case_=0
            # unlock_case <list> <list status> <want exit> <want unlock calls>
            unlock_case() {
              case_=$((case_ + 1))
              export STUB_DIR="$TMPDIR/unlock$case_"
              mkdir "$STUB_DIR"
              printf "$1" > "$STUB_DIR/list"
              echo "$2" > "$STUB_DIR/list-status"
              status=0
              "$unlock" "$stub" "$state/vault" "$sock" 5 > "$STUB_DIR/out" 2>&1 || status=$?
              [ "$status" = "$3" ] || fail "unlock case $case_: exit $status, want $3"
              [ "$(grep -c ' unlock$' "$STUB_DIR/calls" || true)" = "$4" ] \
                || fail "unlock case $case_: want $4 unlock calls"
            }
            unlock_case "$soft" 0 0 1
            [ "$(grep ' unlock$' "$STUB_DIR/calls")" = "--state-dir $state/vault --control-socket $sock unlock" ] \
              || fail "unlock argv"
            [ "$(wc -l < "$STUB_DIR/unlock-stdin")" = 1 ] && grep -q . "$STUB_DIR/unlock-stdin" \
              || fail "unlock stdin is not one non-empty line"
            line=$(cat "$STUB_DIR/unlock-stdin")
            if grep -qF -- "$line" "$STUB_DIR/env"; then fail "the unlock line reached the environment"; fi
            unlock_case "$soft$soft" 0 0 1
            unlock_case "$soft$piv" 0 0 0
            unlock_case "$piv" 0 0 0
            unlock_case "" 0 1 0
            unlock_case "''${kid%0}\tsoftware\t/k\n" 0 1 0
            unlock_case "$kid\ttpm\t/k\n" 0 1 0
            unlock_case "$kid\tsoftware\trelative\n" 0 1 0
            unlock_case "$soft$piv''${kid}x\tsoftware\t/k\n" 0 1 0
            unlock_case "$soft" 1 1 0
            # No socket: bounded, and the admin is never asked.
            export STUB_DIR="$TMPDIR/nosocket"
            mkdir "$STUB_DIR"
            started=$(date +%s)
            status=0
            "$unlock" "$stub" "$state/vault" "$TMPDIR/absent.sock" 1 > /dev/null 2>&1 || status=$?
            [ "$status" = 1 ] || fail "no socket: exit $status"
            [ $(( $(date +%s) - started )) -le 4 ] || fail "no socket: not bounded"
            [ ! -e "$STUB_DIR/calls" ] || fail "no socket: the admin was called"

            # --- renderers: inject, 0600, never print ---
            creds="$TMPDIR/creds"
            mkdir "$creds"
            printf 'fixture-oidc-secret\n' > "$creds/oidc-client-secret"
            printf 'fixture-google-secret\n' > "$creds/google-client-secret"
            echo '{"port":8793,"oidc":{"issuer":"https://accounts.google.com","clientId":"oidc-id"},"google":{"clientId":"google-id"}}' > ui-base.json
            echo '{"port":8793,"oidc":{"issuer":"https://accounts.google.com","clientId":"oidc-id"}}' > ui-base-nogoogle.json
            echo '{"google":{"clientId":"google-id"}}' > vault-base.json
            mkdir out
            render() { CREDENTIALS_DIRECTORY="$creds" "$@" >> render.log 2>&1; }
            render "$renderUi" ui-base.json out/ui.json
            [ "$(jq -S . out/ui.json)" = "$(jq -S '.oidc.clientSecret = "fixture-oidc-secret"' ui-base.json)" ] \
              || fail "page config"
            [ "$(stat -c %a out/ui.json)" = 600 ] || fail "page config mode"
            render "$renderUi" ui-base-nogoogle.json out/ui2.json
            jq -e 'has("google") | not' out/ui2.json > /dev/null || fail "page config grew a google section"
            render "$renderIntegrations" vault-base.json out/integrations.json
            [ "$(jq -S . out/integrations.json)" = "$(jq -S '.google.clientSecret = "fixture-google-secret"' vault-base.json)" ] \
              || fail "vault integrations"
            [ "$(stat -c %a out/integrations.json)" = 600 ] || fail "integrations mode"
            # Missing, empty or unset credentials: exit 1, no file, old one gone.
            refused() {
              status=0
              "$@" >> render.log 2>&1 || status=$?
              [ "$status" = 1 ] || fail "renderer accepted: $*"
            }
            mkdir empty blank
            : > blank/oidc-client-secret
            printf '\n' > blank/google-client-secret
            CREDENTIALS_DIRECTORY="$PWD/empty" refused "$renderUi" ui-base.json out/ui.json
            [ ! -e out/ui.json ] || fail "missing credential left a page config"
            CREDENTIALS_DIRECTORY="$PWD/blank" refused "$renderUi" ui-base.json out/ui.json
            CREDENTIALS_DIRECTORY="$PWD/blank" refused "$renderIntegrations" vault-base.json out/integrations.json
            [ ! -e out/integrations.json ] || fail "empty credential left an integrations file"
            ( unset CREDENTIALS_DIRECTORY; refused "$renderUi" ui-base.json out/ui.json )
            [ -z "$(ls -A out | grep -v '^ui2.json$')" ] || fail "a renderer left a temp file"
            if grep -rq fixture- render.log "$TMPDIR"/setup "$TMPDIR"/unlock*; then
              fail "a script printed a secret"
            fi
            mkdir "$out"
          '';
        }));

      # NixOS module: run the assistant as a user-space systemd service. Consumed
      # by the devbox config in the dotfiles flake. Deploy target is x86_64-linux.
      nixosModules.default = { config, lib, pkgs, ... }:
        let
          cfg = config.services.personal-assistant;
          pr = cfg.prDeployments;
          og = cfg.ownGateway;

          # This module's own nixpkgs, NOT the host's. Used only for helper
          # scripts whose store paths land in the unit: built from the host's
          # `pkgs` they would move on every `nix flake update` in the host
          # config, restarting a service that drains agent turns for up to an
          # hour. Anything the AGENT uses comes from the host instead (see
          # servicePath).
          #
          # PRECONDITION, and the one the whole no-churn property rests on: a
          # consumer must NOT set `inputs.personal-assistant.inputs.nixpkgs.follows`.
          # The reflex is to add it to deduplicate closures; here it makes
          # paPkgs == pkgs, so this script AND cfg.package rebuild from the host's
          # nixpkgs and the churn returns silently — the unit changes on every host
          # input update again, with nothing to notice it by.
          paPkgs = nixpkgs.legacyPackages.${pkgs.stdenv.hostPlatform.system};

          # Shared by the production service and every pa-pr@ preview instance so
          # their host-tool PATH never drifts.
          #
          # Deliberately NO pinned toolchain here. The agent's tools are HOST
          # tools: this service exists to run agents on this machine, so they
          # should see the machine's git/bash/coreutils, and the requirements are
          # declared in `config/host-tools.json` and verified once at startup
          # rather than vendored. Two consequences, both accepted: a tool can
          # change under a running agent, and the operator owns keeping the host
          # above the declared floors.
          #
          # `git`/`openssh` are NOT missing — the package wrapper already prefixes
          # its own pinned pair onto PATH (see makeWrapper in the package above).
          # Note the scope: `--prefix PATH` applies to the whole server process
          # environment, which children inherit, so agent shells resolve the
          # vendored pair too. They are the two exceptions to "agent tools are
          # host tools", not just an internal detail of the server's plumbing.
          #
          # Every entry is a hash-free path, so NOTHING here can churn the unit.
          # That is load-bearing rather than incidental — see the note where
          # extraPackages used to be. Add tools via the host's systemPackages or
          # the service user's profile, both of which arrive through these.
          servicePath = [
            "/etc/profiles/per-user/${cfg.user}"
            "/run/current-system/sw"
          ];

          # Base environment for production. Preview units deliberately define
          # their own smaller environment below. In particular, they never inherit
          # cfg.extraEnvironment or the production HOME.
          baseEnv = {
            NODE_ENV = "production";
            ASSISTANT_HOST = cfg.host;
            ASSISTANT_CWD = cfg.workingDir;
            HOME = "/home/${cfg.user}";
          };

          # The production gateway's control socket, in its unit's
          # RuntimeDirectory (0700, kept across its restarts). The server runs as
          # the same user and dials it.
          gatewaySocket = "/run/personal-assistant-gateway/control.sock";

          # Unit fields both gateway units share (U6). A deploy never restarts a
          # gateway; the operator does. Stop: SIGTERM to the gateway alone
          # (`mixed`), which drains open streams for up to two minutes and reaps
          # its Codex child, then SIGKILL at 3 min. No PrivatePIDs, ProtectProc
          # or PrivateTmp: login holds rely on seeing the server's processes.
          gatewayServiceConfig = {
            User = cfg.user;
            WorkingDirectory = cfg.workingDir;
            Restart = "on-failure";
            RestartSec = 2;
            TimeoutStopSec = "3min";
            KillMode = "mixed";
          };
          # A gateway that cannot start gives up after five tries in five
          # minutes rather than looping; the server keeps redialling.
          gatewayUnitConfig = {
            StartLimitIntervalSec = 300;
            StartLimitBurst = 5;
          };

          # The type only; rendering below does not use the host's pkgs.
          jsonFormat = pkgs.formats.json { };

          # builtins.toFile rather than a writeText derivation: its path is a
          # function of name and content alone, so a host `nix flake update`
          # cannot move it — and with it the unit. Unlike the rest of the
          # production environment this is shared with previews: it holds only
          # the static, nonsecret metadata every build used to carry in its
          # packaged config/app.json.
          settingsEnv = lib.optionalAttrs (cfg.settings != { }) {
            ASSISTANT_CONFIG = builtins.toFile "personal-assistant-config.json"
              (builtins.toJSON cfg.settings);
          };

          # Mirrors scripts/check-package-config-secrets.mjs: a secret-shaped
          # field NAME anywhere in settings would land in the world-readable store.
          secretSettingPaths = path: value:
            let
              normalized = name: lib.toLower (lib.concatStrings
                (builtins.filter (c: builtins.match "[a-zA-Z0-9]" c != null)
                  (lib.stringToCharacters name)));
              secretShaped = name: builtins.match
                ".*(secrets?|tokens?|passwords?|privatekeys?|cookies?|credentials?|apikeys?)"
                (normalized name) != null;
            in
            if builtins.isAttrs value then
              lib.concatLists (lib.mapAttrsToList
                (name: child:
                  if secretShaped name then [ "${path}.${name}" ]
                  else secretSettingPaths "${path}.${name}" child)
                value)
            else if builtins.isList value then
              lib.concatLists (lib.imap0
                (index: child: secretSettingPaths "${path}[${toString index}]" child)
                value)
            else [ ];

          # Stop sequence: drain, then sweep. Signal the server and wait for it
          # to finish draining active turns (bounded by TimeoutStopSec), then
          # SIGKILL whatever is still in the unit's cgroup. Agent sessions can
          # leave background processes behind (e.g. a dev-server tree with a
          # self-restarting supervisor); with plain KillMode=control-group those
          # survive systemd's SIGTERM and hold the stop — and any deploy waiting
          # on the restart — for the full TimeoutStopSec (1h).
          # paPkgs, not pkgs: this script's store path is baked into the prod
          # unit's ExecStop, so building it from the host's nixpkgs would move the
          # unit on every host input update.
          execStopDrain = paPkgs.writeShellScript "personal-assistant-stop" ''
            if [ -n "''${MAINPID:-}" ]; then
              kill -TERM "$MAINPID" 2>/dev/null || true
              while kill -0 "$MAINPID" 2>/dev/null; do sleep 2; done
            fi
            # The server is gone; anything left in the cgroup is a stray.
            cgroup="/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)"
            if [ -r "$cgroup/cgroup.procs" ]; then
              for pid in $(cat "$cgroup/cgroup.procs"); do
                [ "$pid" = "$$" ] || kill -9 "$pid" 2>/dev/null || true
              done
            fi
          '';

          # OOM policy shared by production and every preview. The unit's cgroup
          # also holds every agent process, so a kernel OOM kill of one of them
          # must not stop the unit (`OOMPolicy=continue`), and the server should
          # be the kernel's last choice: OOMScoreAdjust lowers it, and the
          # server hands its children back 0 (app/server/src/childOomScore.ts),
          # since children inherit the value. oomd kills whole cgroups, i.e. the
          # entire service with every session, so `avoid` asks it to pick
          # anything else first; NixOS's defaults have oomd manage no slice at
          # all. The memory limits are host-specific and unset by default:
          # MemoryMax usually turns a runaway into a cgroup-local OOM that kills
          # it, rather than a global one that endangers the machine. All of it
          # is best effort, not a guarantee; see docs/deployment.md "Service
          # lifecycle and environment".
          oomServiceConfig = memory: {
            OOMPolicy = "continue";
            OOMScoreAdjust = cfg.oomScoreAdjust;
            ManagedOOMPreference = "avoid";
          } // lib.filterAttrs (_: value: value != null) {
            MemoryHigh = memory.high;
            MemoryMax = memory.max;
            MemorySwapMax = memory.swapMax;
          };

          memoryOptions = unit: {
            high = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              example = "32G";
              description = ''
                systemd `MemoryHigh=` for ${unit}. Above it the kernel throttles
                and reclaims the WHOLE cgroup, server included, and never kills:
                a runaway then crawls in reclaim instead of dying. Leave null
                unless you want that; `max` is the containment knob.
              '';
            };
            max = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              example = "36G";
              description = ''
                systemd `MemoryMax=` for ${unit}. Reaching it triggers a
                cgroup-local OOM kill, which normally picks the largest agent
                process (the server is protected) while the unit keeps running.
                Budget it with the rest of the host: production plus concurrent
                previews plus host baseline plus build headroom must fit in RAM,
                or a global OOM can still come first. Null leaves the unit
                unlimited.
              '';
            };
            swapMax = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              example = "8G";
              description = ''
                systemd `MemorySwapMax=` for ${unit}. Without it a runaway can
                push tens of gigabytes into swap, thrashing the host for minutes
                before any OOM kill. Null leaves swap unlimited.
              '';
            };
          };

          # The own gateway (docs/deployment.md "Own gateway units").
          ogScripts = ownGatewayScripts paPkgs;
          ogAdmin = "${cfg.package}/bin/pandeck-gateway-admin";
          ogUiTlsDir = "${og.stateDir}/ui-tls";
          ogGeneratedTls = og.ui.certFile == null && og.ui.keyFile == null;
          ogVaultRuntime = "/run/pandeck-vault";
          ogEdgeRuntime = "/run/pandeck-gateway-edge";
          ogGoogle = og.google.clientId != null;
          ogPorts = [
            og.vault.port
            og.edge.port
            og.edge.modelPort
            og.edge.clientPort
            og.edge.enrollPort
            og.ui.port
          ];
          # These paths enter systemd argv, credential and tmpfiles fields.
          # Refuse specifiers, field delimiters and whitespace rather than
          # applying several different escaping grammars.
          ogSafePath = path: builtins.match "/[A-Za-z0-9._/-]+" path != null;
          # A deliberately canonical subset of URL hosts. WHATWG URL
          # normalizes numeric hosts and default/zero-padded ports; reject
          # those spellings here rather than failing at edge startup. A DNS
          # host's last label must not be a WHATWG number: digits, or 0x with
          # optional hex digits (so a bare 0x is refused too). Every xn-- label
          # is refused: packaged Bun refuses invalid A-labels, and Nix cannot
          # validate Punycode.
          ogCanonicalOrigin = origin:
            let
              parts = lib.splitString ":" (lib.removePrefix "https://" origin);
              host = builtins.head parts;
              labels = lib.splitString "." host;
              decimal = value: builtins.match "(0|[1-9][0-9]*)" value != null;
              ipv4 = lib.length labels == 4 && lib.all
                (v: decimal v && builtins.stringLength v <= 3 && builtins.fromJSON v <= 255) labels;
              dns = builtins.match "[a-z0-9]([a-z0-9.-]*[a-z0-9])?" host != null
                && builtins.match "([0-9]+|0x[0-9a-f]*)" (lib.last labels) == null;
              port = builtins.elemAt parts 1;
            in lib.hasPrefix "https://" origin && (ipv4 || dns)
              && lib.all (label: !(lib.hasPrefix "xn--" label)) labels
              && (lib.length parts == 1 || (lib.length parts == 2
                && decimal port && builtins.stringLength port <= 5
                && builtins.fromJSON port <= 65535 && port != "443"));
          # The edge's forgejoInstance.ts caps URL length on top of the
          # canonical origin rule above.
          ogForgejoOrigin = value:
            ogCanonicalOrigin value && builtins.stringLength value <= 2048;
          ogSecretFiles = lib.filter (file: file != null) [
            og.vault.recipientKeyFile
            og.ui.keyFile
            og.ui.oidc.clientSecretFile
            og.google.clientSecretFile
          ];
          # The page's and the vault's configs without their secrets, in the
          # store by builtins.toFile (no host churn). The renderers add the
          # secret at each start.
          ogUiBase = builtins.toFile "pandeck-gateway-ui.json" (builtins.toJSON ({
            port = og.ui.port;
            publicOrigin = og.ui.publicOrigin;
            certFile = if ogGeneratedTls then "${ogUiTlsDir}/cert.pem" else og.ui.certFile;
            keyFile = if ogGeneratedTls then "${ogUiTlsDir}/key.pem" else og.ui.keyFile;
            oidc = { inherit (og.ui.oidc) issuer clientId; };
            allow = { inherit (og.ui.allow) emails emailDomains claims; };
            inherit (og.ui) githubPersonalTokens context7 braveSearch tempo mcpOAuth;
          } // lib.optionalAttrs (og.ui.forgejo.baseUrl != null) {
            forgejo = { inherit (og.ui.forgejo) baseUrl; };
          } // lib.optionalAttrs og.ui.slackUserTokens {
            slack = { userTokens = true; };
          } // lib.optionalAttrs (og.ui.atlassian != null) {
            atlassian = { inherit (og.ui.atlassian) emailFromSignIn; }
              // lib.optionalAttrs (og.ui.atlassian.site != null) { inherit (og.ui.atlassian) site; };
          } // lib.optionalAttrs ogGoogle {
            google = { inherit (og.google) clientId; };
          }));
          ogIntegrationsBase = builtins.toFile "pandeck-vault-integrations.json"
            (builtins.toJSON { google = { inherit (og.google) clientId; }; });
          # Shared by the vault and the edge: operator-only restarts (D5),
          # stop and hardening. ProtectHome keeps both out of /home.
          ogServiceConfig = {
            User = og.user;
            Group = og.group;
            WorkingDirectory = og.stateDir;
            UMask = "0077";
            Restart = "on-failure";
            RestartSec = 2;
            TimeoutStopSec = "3min";
            ProtectHome = true;
            NoNewPrivileges = true;
            PrivateTmp = true;
            RuntimeDirectoryMode = "0700";
          };

          previewStateVersion = "1";

          # Every start, including a direct `systemctl start pa-pr@<n>`, must
          # prove the state was created by the isolated preview provisioner. This
          # guard never changes or removes state.
          previewStateGuard = pkgs.writeShellScript "personal-assistant-preview-state-guard" ''
            set -euo pipefail
            state_dir="''${1:-}"
            num="''${2:-}"
            case "$num" in
              "" | *[!0-9]*) echo "preview-state-guard: instance must be numeric" >&2; exit 1;;
            esac

            inst="$state_dir/$num"
            marker="$inst/.preview-state-version"
            version=""
            if [ -f "$marker" ]; then
              IFS= read -r version < "$marker" || true
            fi
            if [ "$version" != ${lib.escapeShellArg previewStateVersion} ]; then
              echo "preview-state-guard: refusing direct start of unmarked or obsolete preview state at $inst" >&2
              echo "Use 'sudo pa-pr deploy $num' for preserve/teardown/reprovision instructions." >&2
              exit 1
            fi
            if [ ! -d "$inst/data" ] || [ ! -d "$inst/home" ]; then
              echo "preview-state-guard: refusing incomplete preview state at $inst" >&2
              exit 1
            fi
          '';

          # Root orchestration script for PR previews. Started as fixed systemd
          # oneshots (pa-pr-deploy@/pa-pr-teardown@) by the CI runner via polkit,
          # and available for manual `sudo pa-pr {deploy,teardown} <n>`.
          paPr = pkgs.writeShellScriptBin "pa-pr" ''
            set -euo pipefail

            # `pa-pr ports <n>` is pure arithmetic over build-time constants,
            # answered before any HOME, git, filesystem, systemd or Caddy action.
            PORT_BASE=${toString pr.portBase}
            GATEWAY_PORT_BASE=${toString pr.gatewayPortBase}
            PROD_PORT=${toString cfg.port}
            PROD_GATEWAY_PORT=${toString cfg.gateway.port}
            GATEWAY_ENABLED=${if cfg.gateway.enable then "1" else "0"}

            # Prints "<app port> <gateway port>" for PR <n>, or refuses.
            ports() {
              case "$1" in
                "" | *[!0-9]* | 0*) echo "pa-pr: PR number must be a positive number, got '$1'" >&2; return 1;;
              esac
              if [ "''${#1}" -gt 5 ]; then
                echo "pa-pr: PR number $1 is out of range" >&2; return 1
              fi
              p_app=$((PORT_BASE + $1))
              p_gw=$((GATEWAY_PORT_BASE + $1))
              if [ "$p_app" -ge "$GATEWAY_PORT_BASE" ] || [ "$p_gw" -gt 65535 ] \
                || [ "$p_app" -eq "$PROD_PORT" ] || [ "$p_app" -eq "$PROD_GATEWAY_PORT" ] \
                || [ "$p_gw" -eq "$PROD_PORT" ] || [ "$p_gw" -eq "$PROD_GATEWAY_PORT" ]; then
                echo "pa-pr: PR $1 has no preview ports: app $p_app must be in [$PORT_BASE, $GATEWAY_PORT_BASE) and gateway $p_gw in [$GATEWAY_PORT_BASE, 65535], neither $PROD_PORT nor $PROD_GATEWAY_PORT" >&2
                return 1
              fi
              printf '%s %s\n' "$p_app" "$p_gw"
            }

            if [ "''${1:-}" = ports ]; then
              ports "''${2:-}"
              exit
            fi

            # git/gawk/coreutils plus the Caddy coordination tools are
            # pinned; nix, systemctl and caddy reload come from the running system.
            export PATH=${lib.makeBinPath [ pkgs.git pkgs.gawk pkgs.coreutils pkgs.util-linux pkgs.openssl ]}:/run/current-system/sw/bin
            # Deterministic writable HOME for git's safe.directory + nix eval cache.
            export HOME=/root
            git config --global --add safe.directory '*' || true

            STATE_DIR=${lib.escapeShellArg pr.stateDir}
            CADDY_DIR=${lib.escapeShellArg pr.caddyImportDir}
            REPO_URL=${lib.escapeShellArg pr.repoUrl}
            DOMAIN=${lib.escapeShellArg pr.domain}
            APP_USER=${lib.escapeShellArg cfg.user}
            APP_CWD=${lib.escapeShellArg cfg.workingDir}

            cmd="''${1:-}"
            num="''${2:-}"

            case "$num" in
              "" | *[!0-9]*) echo "pa-pr: PR number must be numeric, got '$num'" >&2; exit 1;;
            esac

            inst="$STATE_DIR/$num"
            data="$inst/data"
            home="$inst/home"
            state_version="$inst/.preview-state-version"
            PREVIEW_STATE_VERSION=${lib.escapeShellArg previewStateVersion}
            host="pr-$num.$DOMAIN"
            routes="$CADDY_DIR/routes"
            route="$routes/pr-$num.caddy"
            wildcard_site="$CADDY_DIR/00-pr-wildcard.caddy"
            caddy_lock="$CADDY_DIR/.pa-pr.lock"

            write_route() {
              route_num="$1"
              route_host="pr-$route_num.$DOMAIN"
              route_file="$routes/pr-$route_num.caddy"
              route_tmp="$route_file.tmp.$$"
              route_ports=$(ports "$route_num")
              printf '@pr%s host %s\nhandle @pr%s {\n\treverse_proxy localhost:%s\n}\n' \
                "$route_num" "$route_host" "$route_num" "''${route_ports% *}" > "$route_tmp"
              chmod 0644 "$route_tmp"
              mv -f "$route_tmp" "$route_file"
            }

            ensure_caddy_layout() {
              mkdir -p "$CADDY_DIR" "$routes"
              chmod 0755 "$CADDY_DIR" "$routes"

              # Migrate site blocks written by versions that obtained one
              # certificate per PR. Keeping all discovered routes avoids dropping
              # another running preview when the first new script is deployed.
              for legacy in "$CADDY_DIR"/pr-*.caddy; do
                [ -e "$legacy" ] || continue
                legacy_num="$(basename "$legacy")"
                legacy_num="''${legacy_num#pr-}"
                legacy_num="''${legacy_num%.caddy}"
                case "$legacy_num" in
                  "" | *[!0-9]*) echo "pa-pr: refusing unexpected legacy route '$legacy'" >&2; exit 1;;
                esac
                write_route "$legacy_num"
                rm -f "$legacy"
              done

              wildcard_tmp="$wildcard_site.tmp.$$"
              printf '*.%s {\n\timport %s/*.caddy\n}\n' "$DOMAIN" "$routes" > "$wildcard_tmp"
              chmod 0644 "$wildcard_tmp"
              mv -f "$wildcard_tmp" "$wildcard_site"
            }

            wait_for_wildcard_certificate() {
              echo "Waiting for Caddy wildcard certificate *.$DOMAIN"
              attempts=0
              while [ "$attempts" -lt 144 ]; do
                # Probe a name that never has its own site/certificate; an existing
                # per-PR certificate must not make the wildcard readiness check pass.
                sans=$(printf '\n' | timeout 10 openssl s_client \
                  -connect 127.0.0.1:443 -servername "wildcard-certificate-probe.$DOMAIN" 2>/dev/null \
                  | openssl x509 -noout -ext subjectAltName 2>/dev/null || true)
                if printf '%s\n' "$sans" | grep -Fq "DNS:*.$DOMAIN"; then
                  echo "Caddy wildcard certificate is ready"
                  return 0
                fi
                attempts=$((attempts + 1))
                sleep 5
              done
              echo "pa-pr: timed out waiting for Caddy wildcard certificate *.$DOMAIN" >&2
              return 1
            }

            reload_caddy() {
              # Caddy reloads cancel in-flight ACME jobs. Serialize every preview
              # config mutation and keep the lock until the one-time wildcard
              # certificate bootstrap has completed.
              mkdir -p "$CADDY_DIR"
              (
                flock -x 9
                ensure_caddy_layout
                "$@"
                systemctl reload caddy.service
                wait_for_wildcard_certificate
              ) 9> "$caddy_lock"
            }

            deploy() {
              all_ports=$(ports "$num")
              port="''${all_ports% *}"
              gport="''${all_ports#* }"
              gsock="$data/gateway/control.sock"
              if [ "''${#gsock}" -gt 107 ]; then
                echo "pa-pr: gateway socket path '$gsock' exceeds the 107-byte Unix socket limit; shorten stateDir" >&2
                exit 1
              fi

              if [ -e "$inst" ] && ! ${previewStateGuard} "$STATE_DIR" "$num"; then
                systemctl stop "pa-pr@$num.service" 2>/dev/null || true
                systemctl stop "pa-pr-gateway@$num.service" 2>/dev/null || true
                cat >&2 <<EOF
pa-pr: preview state already exists at $inst but predates isolated preview credentials; refusing to use it.
The preview services were stopped. Its state was left untouched.
Copy out anything you need, then run 'sudo pa-pr teardown $num' followed by 'sudo pa-pr deploy $num'.
Teardown deletes that preview directory.
EOF
                exit 1
              fi

              echo "Resolving refs/pull/$num/head on $REPO_URL"
              rev=$(git ls-remote "$REPO_URL" "refs/pull/$num/head" | awk '{print $1}')
              [ -n "$rev" ] || { echo "pa-pr: cannot resolve PR $num head" >&2; exit 1; }
              echo "PR $num head = $rev"

              echo "Building personal-assistant at $rev (store cache hit expected)"
              pkg=$(nix build --no-link --print-out-paths \
                "git+$REPO_URL?ref=refs/pull/$num/head&rev=$rev#personal-assistant")

              if [ -e "$inst" ]; then
                echo "Preview state identity is current; preserving it and updating the build only"
              else
                echo "Provisioning empty preview state (no production data or credentials are copied)"
                umask 077
                mkdir -p "$data" "$home/.config" "$home/.local/share" \
                  "$home/.local/state" "$home/.cache"
                printf '%s\n' "$PREVIEW_STATE_VERSION" > "$state_version.tmp.$$"
                mv "$state_version.tmp.$$" "$state_version"
              fi

              umask 077
              {
                printf 'ASSISTANT_PACKAGE=%s\n' "$pkg/bin/personal-assistant-server"
                printf 'ASSISTANT_PORT=%s\n' "$port"
                printf 'DATA_DIR=%s\n' "$data"
                printf 'ASSISTANT_CWD=%s\n' "$APP_CWD"
                printf 'ASSISTANT_ALLOWED_ORIGINS=%s\n' "https://$host"
                printf 'ASSISTANT_GATEWAY_PORT=%s\n' "$gport"
                if [ "$GATEWAY_ENABLED" = 1 ]; then
                  printf 'ASSISTANT_GATEWAY_PACKAGE=%s\n' "$pkg/bin/pandeck-gateway"
                  printf 'ASSISTANT_GATEWAY_SOCKET=%s\n' "$gsock"
                fi
              } > "$inst/env"
              chown -R "$APP_USER":users "$inst"

              # Gateway first, so the app's first dial finds the new gateway.
              if [ "$GATEWAY_ENABLED" = 1 ]; then
                echo "Starting pa-pr-gateway@$num on 127.0.0.1:$gport"
                systemctl restart "pa-pr-gateway@$num.service"
              fi
              echo "Starting pa-pr@$num on 127.0.0.1:$port"
              systemctl restart "pa-pr@$num.service"

              reload_caddy write_route "$num"
              echo "PR $num live at https://$host"
            }

            teardown() {
              echo "Tearing down PR $num"
              systemctl stop "pa-pr@$num.service" 2>/dev/null || true
              systemctl stop "pa-pr-gateway@$num.service" 2>/dev/null || true
              reload_caddy rm -f "$route"
              # Path-guarded delete: never outside stateDir/<n>.
              case "$inst" in
                "$STATE_DIR"/*) rm -rf "$inst";;
                *) echo "pa-pr: refusing to delete '$inst'" >&2; exit 1;;
              esac
              echo "PR $num torn down"
            }

            case "$cmd" in
              deploy) deploy;;
              teardown) teardown;;
              *) echo "usage: pa-pr {deploy|teardown|ports} <pr-number>" >&2; exit 1;;
            esac
          '';
        in {
          imports = [ (import ./nix/gateway-client-module.nix {
            inherit config lib pkgs paPkgs gatewayUnitConfig ogSafePath ogPorts ogAdmin;
          }) ];
          options.services.personal-assistant = {
            enable = lib.mkEnableOption "Pandeck server (user-space)";

            package = lib.mkOption {
              type = lib.types.package;
              default = self.packages.${pkgs.stdenv.hostPlatform.system}.personal-assistant;
              defaultText = lib.literalExpression "personal-assistant.packages.\${system}.personal-assistant";
              description = "The assistant package to run.";
            };

            user = lib.mkOption {
              type = lib.types.str;
              example = "alice";
              description = ''
                System user to run as. The service runs in this user's space with
                its real $HOME for local repositories and user-level tooling.
                Agent credentials remain isolated in PA-managed credential profiles
                and are never inherited from ~/.claude or ~/.pi.
              '';
            };

            host = lib.mkOption {
              type = lib.types.str;
              default = "127.0.0.1";
              description = "Bind address. Keep on loopback; Caddy fronts it.";
            };

            port = lib.mkOption {
              type = lib.types.port;
              default = 8787;
              description = "TCP port the server listens on.";
            };

            dataDir = lib.mkOption {
              type = lib.types.str;
              default = "/home/${cfg.user}/.local/share/personal-assistant";
              defaultText = lib.literalExpression ''"/home/''${cfg.user}/.local/share/personal-assistant"'';
              description = "DATA_DIR: all runtime state (SQLite, sessions, KB git, settings, secrets).";
            };

            workingDir = lib.mkOption {
              type = lib.types.str;
              default = "/home/${cfg.user}";
              defaultText = lib.literalExpression ''"/home/''${cfg.user}"'';
              description = "ASSISTANT_CWD: the directory the agent is rooted at.";
            };

            tokenFile = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = ''
                Production-only systemd EnvironmentFile path. The file may
                provide ASSISTANT_TOKEN, ASSISTANT_SLACK_CLIENT_SECRET,
                ASSISTANT_SLACK_APP_TOKEN, ASSISTANT_GOOGLE_OAUTH_CLIENT_SECRET,
                and ASSISTANT_TEMPO_OAUTH_CLIENT_SECRET. Use a runtime path
                written by the host secret manager. Nix puts only the path in the
                unit, never the file contents. When null, the server generates and
                persists a random browser token under dataDir. Preview instances do
                not inherit this file.
              '';
            };

            publicBaseUrl = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              example = "https://assistant.example.net";
              description = "ASSISTANT_PUBLIC_BASE_URL fallback used for generated external callback URLs when forwarded request headers are unavailable.";
            };

            settings = lib.mkOption {
              type = jsonFormat.type;
              default = { };
              example = lib.literalExpression ''
                {
                  jira.host = "example.atlassian.net";
                  google.oauthClientId = "1234-abc.apps.googleusercontent.com";
                  slack = {
                    workspaceHost = "example.slack.com";
                    teamId = "T0123456789";
                    clientId = "1234.5678";
                  };
                }
              '';
              description = ''
                This deployment's static config (the `config/app.json` shape:
                integration hosts, OAuth client ids, Slack workspace), rendered
                to a JSON file in the Nix store and handed to production and PR
                previews as ASSISTANT_CONFIG. It replaces the neutral
                `config/app.json` packaged with the app. The store is
                world-readable, so secret-shaped field names are refused; supply
                secrets through tokenFile. `dataDir` and `publicBaseUrl` have
                their own options and are refused here too.
              '';
            };

            apnsCredentialFile = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              example = "/run/secrets/pa-apns-credential.json";
              description = ''
                APNS_CREDENTIAL_FILE: runtime path to the Apple Push auth key that
                lets the server notify the iOS app while it is closed (e.g. a
                sops-nix secret). This is a string rather than a Nix path so the
                credential cannot be copied into the store by option coercion.
                Shape and setup are in docs/notifications.md. When null the server
                looks under dataDir instead, and simply never pushes if it is
                absent — the app then falls back to raising alerts over its own
                connection while it runs.
              '';
            };

            allowedOrigins = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              default = [ ];
              example = [ "https://assistant.example.net" ];
              description = "ASSISTANT_ALLOWED_ORIGINS: extra browser origins allowed to call the API.";
            };

            # There is deliberately NO extraPackages option. Putting a host
            # `pkgs` derivation on this service's PATH was the last remaining way
            # to move the unit on an unrelated host update, and every legitimate
            # use is better served by the host's own `environment.systemPackages`
            # or the service user's profile: both reach the service through the
            # hash-free `/run/current-system/sw` and `/etc/profiles/per-user/<user>`
            # entries already on PATH, so they add a tool WITHOUT touching the
            # unit or restarting a service that drains agent turns for an hour.
            # The one case that genuinely needs precedence over the host — the
            # server's own git/openssh — is handled by the package wrapper.

            extraEnvironment = lib.mkOption {
              type = lib.types.attrsOf lib.types.str;
              default = { };
              description = ''
                Extra nonsecret production environment variables. Values are
                rendered into the systemd unit and the Nix store. Put credentials
                and tokens in tokenFile instead.
              '';
            };

            oomScoreAdjust = lib.mkOption {
              type = lib.types.ints.between (-999) 1000;
              default = -900;
              description = ''
                systemd `OOMScoreAdjust=` for the production and preview servers.
                The kernel adds this many thousandths of the memory it is
                choosing within to a process's badness, so -900 makes the server
                its last choice in both a global and a cgroup-local OOM. The
                server hands every other process in its unit back 0. -1000
                is excluded: an unkillable server that leaks would stall the unit
                instead of restarting.
              '';
            };

            memory = memoryOptions "the production unit";

            gateway = {
              enable = lib.mkOption {
                type = lib.types.bool;
                default = true;
                description = ''
                  Run the credential gateway (sets ASSISTANT_GATEWAY=1). Disable
                  to roll back to the engines' own refreshers; this is the only
                  supported rollback, never ASSISTANT_GATEWAY=0 in tokenFile or
                  extraEnvironment. When on, the gateway runs as its own unit,
                  `personal-assistant-gateway` (each preview as
                  `pa-pr-gateway@<n>`), and the server dials its control socket.
                  A deploy never restarts that unit; the operator does. Running
                  previews keep their mode after a change: switching on needs
                  `pa-pr deploy <n>`, rollback a restart of `pa-pr@<n>`
                  (docs/deployment.md "Credential gateway unit").
                '';
              };
              port = lib.mkOption {
                type = lib.types.port;
                default = 8788;
                description = "The production gateway's loopback model port, passed to both the server and the gateway unit. Set it here, not in tokenFile or extraEnvironment, which reach only the server.";
              };
            };

            # Dictation is an OPTIONAL HOST CAPABILITY, not a dependency of this
            # module. The operator installs the recognizer
            # (`sherpa-onnx-offline-websocket-server` on the service PATH) and puts
            # model weights somewhere readable; the server discovers both at
            # startup and reports `configured: false` with a specific reason when
            # either is absent, which is what disables the composer's mic button.
            #
            # Consequently this module holds NO recognizer package and NO model
            # package: nothing here can put a ~311 MB binary closure or ~631 MB of
            # weights into the unit, and a host toolchain update cannot move the
            # unit and force a restart. The app still SHIPS the recipe — the
            # `stt-model-<id>` flake packages and `config/stt-models.json` — so
            # `nix build .#stt-model-<id>` remains a hash-verified way to obtain
            # weights; using it is the operator's choice, not this module's.
            speech = {
              streamingModelDir = lib.mkOption {
                type = lib.types.str;
                default = "";
                description = "Optional host-owned Nemotron streaming model directory, exported as ASSISTANT_STT_STREAMING_MODEL_DIR. No weights are installed by this module.";
              };
              ttsPython = lib.mkOption {
                type = lib.types.str;
                default = "";
                example = "/run/current-system/sw/bin/python3";
                description = "Optional host Python with python3Packages.sherpa-onnx, exported as ASSISTANT_TTS_PYTHON. The app closure contains neither Python nor sherpa-onnx.";
              };
              ttsModelDir = lib.mkOption {
                type = lib.types.str;
                default = "";
                description = "Optional host-owned complete Kokoro fp32 directory, exported as ASSISTANT_TTS_MODEL_DIR. Use a stable host path or fixed-output derivation to avoid host-update restarts.";
              };
              modelDir = lib.mkOption {
                type = lib.types.str;
                default = "";
                example = "/mnt/bulk/stt-models/parakeet-tdt-600m-v2-int8";
                description = ''
                  Directory holding the weights of ONE catalogued model, exported as
                  `ASSISTANT_STT_MODEL_DIR`. Empty (the default) leaves dictation to
                  whatever the server can discover on its own, which in production
                  means "disabled".

                  A path rather than a package, so this module never owns weights:
                  where they come from is entirely the host's business.

                  A store path is a fine value, but mind WHICH kind. A
                  fixed-output derivation (a host `fetchzip` of the weights) has a
                  path determined by its name and output hash alone, so it never
                  moves when the host's nixpkgs does. An INPUT-addressed
                  derivation built from the host's `pkgs` moves on every host input
                  update and takes this unit — and a service that drains agent
                  turns for up to an hour — with it. That is the churn this option
                  exists to avoid.

                  The directory must contain the four files the matching
                  `config/stt-models.json` entry names — a partial directory counts
                  as absent rather than being handed to the recognizer, which would
                  fail much later with an opaque error.
                '';
              };

              logFile = lib.mkOption {
                type = lib.types.str;
                default = "/tmp/personal-assistant-stt.log";
                description = ''
                  Recognizer log path. It records connect/disconnect lines only (no
                  transcripts) but appends forever, so it deliberately defaults
                  OUTSIDE dataDir, which is backed up.
                '';
              };
            };

            prDeployments = {
              enable = lib.mkEnableOption ''
                per-PR preview deployments. When on, this module installs a
                `pa-pr@<n>` template service, `pa-pr-deploy@<n>`/`pa-pr-teardown@<n>`
                root oneshots, the `pa-pr` orchestration script, and a polkit rule
                letting `deployUser` start those oneshots. PR instances share the
                production host-tool PATH and Unix user, but start with an empty
                data directory, isolated HOME, and no production environment files.
                The module writes one wildcard Caddy site plus
                per-PR host routes; wildcard DNS and Caddy's DNS-01 issuer remain
                host configuration
              '';

              repoUrl = lib.mkOption {
                type = lib.types.str;
                example = "https://git.example.net/alice/personal-assistant.git";
                description = ''
                  Git URL used to resolve `refs/pull/<n>/head` and build the app at
                  a PR revision. Building at the PR rev is normally a store cache
                  hit from the CI nix-build job on the same host.
                '';
              };

              portBase = lib.mkOption {
                type = lib.types.port;
                default = 8800;
                description = "PR instance <n> listens on portBase + n (loopback; Caddy fronts it). Preview app ports stay in [portBase, gatewayPortBase).";
              };

              gatewayPortBase = lib.mkOption {
                type = lib.types.port;
                default = 18800;
                description = "PR instance <n>'s gateway model port is gatewayPortBase + n, in [gatewayPortBase, 65535]; above every preview app port.";
              };

              credentialEnvironmentFile = lib.mkOption {
                type = lib.types.nullOr lib.types.str;
                default = null;
                example = "/run/secrets/personal-assistant-preview-%i";
                description = ''
                  Optional preview-only systemd EnvironmentFile path for an
                  explicitly provisioned credential identity. It must contain `%i`,
                  which systemd expands to the PR number, so each instance has a
                  distinct file. Null means no external preview credentials. Nix
                  puts only the path in the unit, never its contents.
                '';
              };

              domain = lib.mkOption {
                type = lib.types.str;
                example = "assistant.example.net";
                description = "PR instance <n> is served at pr-<n>.<domain>.";
              };

              stateDir = lib.mkOption {
                type = lib.types.str;
                defaultText = lib.literalExpression ''"/home/''${cfg.user}/pa-pr"'';
                default = "/home/${cfg.user}/pa-pr";
                description = "Root for per-PR state: stateDir/<n>/{data,env}. Deleted on teardown.";
              };

              caddyImportDir = lib.mkOption {
                type = lib.types.str;
                default = "/var/lib/caddy/pr.d";
                description = ''
                  Directory where the deploy script writes one wildcard Caddy site
                  and a `routes/` child containing per-PR host matchers. The host
                  Caddy config must `import` the top-level `*.caddy` glob. Under
                  Caddy's StateDirectory by default so the caddy user can read it.
                '';
              };

              deployUser = lib.mkOption {
                type = lib.types.str;
                default = "gitea-runner";
                description = "User authorized (via polkit) to start the pa-pr-deploy@/pa-pr-teardown@ oneshots.";
              };

              memory = memoryOptions "EACH `pa-pr@<n>` preview instance";
            };

            # docs/deployment.md "Own gateway units". Secret files are path
            # STRINGS (never types.path, which copies into the store) and reach
            # the units only through LoadCredential=.
            ownGateway = {
              enable = lib.mkEnableOption ''
                this host's own credential gateway: the packaged edge and vault
                as `pandeck-gateway-edge` and `pandeck-vault`, with the oneshot
                `pandeck-gateway-setup`, under a dedicated system user, the
                vault sealed to a software key file and unlocked automatically.
                A deploy never restarts or stops them; the operator does
              '';
              user = lib.mkOption {
                type = lib.types.str;
                default = "pandeck-gateway";
                description = "System user the edge, the vault and setup run as.";
              };
              group = lib.mkOption {
                type = lib.types.str;
                default = "pandeck-gateway";
                description = "That user's group.";
              };
              uid = lib.mkOption {
                type = lib.types.nullOr lib.types.int;
                default = null;
                example = 990;
                description = "The user's fixed uid, required: the vault's `accounts/` tmpfs is owned by it numerically.";
              };
              gid = lib.mkOption {
                type = lib.types.nullOr lib.types.int;
                default = null;
                example = 990;
                description = "The group's fixed gid, required for the same reason.";
              };
              stateDir = lib.mkOption {
                type = lib.types.str;
                default = "/var/lib/pandeck-gateway";
                description = "Root of the gateway's state: `edge/`, `vault/`, `seal/` (0700) and `ui-tls/`.";
              };
              vault = {
                port = lib.mkOption {
                  type = lib.types.port;
                  default = 8794;
                  description = "The vault's loopback port for the edge's pinned link.";
                };
                recipientKeyFile = lib.mkOption {
                  type = lib.types.str;
                  default = "${og.stateDir}/seal/recipient-key.pem";
                  defaultText = lib.literalExpression ''"''${stateDir}/seal/recipient-key.pem"'';
                  description = ''
                    The software seal key (a P-256 private key PEM). Setup makes
                    it on first setup and never replaces it. The path is immutable
                    afterward: setup refuses conflicting persisted software key
                    paths or a missing/changed registered key. Relocation/rotation
                    needs a separately reviewed manual reseal procedure, not a
                    setup restart. Losing the key loses every sealed credential;
                    back it up as root.
                  '';
                };
              };
              edge = {
                port = lib.mkOption {
                  type = lib.types.port;
                  default = 8789;
                  description = "The edge's `--port` on loopback.";
                };
                modelPort = lib.mkOption {
                  type = lib.types.port;
                  default = 8790;
                  description = "The edge's `--model-port`; enrolled clients are told it, so it is fixed.";
                };
                clientPort = lib.mkOption {
                  type = lib.types.port;
                  default = 8791;
                  description = "The edge's `--client-port`; fixed for the same reason.";
                };
                enrollPort = lib.mkOption {
                  type = lib.types.port;
                  default = 8792;
                  description = "The edge's `--enroll-port`.";
                };
              };
              ui = {
                enable = lib.mkEnableOption "the gateway's sign-in and page (`--ui-config`)";
                port = lib.mkOption {
                  type = lib.types.port;
                  default = 8793;
                  description = "The page's HTTPS port on loopback, behind a reverse proxy.";
                };
                publicOrigin = lib.mkOption {
                  type = lib.types.nullOr lib.types.str;
                  default = null;
                  example = "https://gateway.example.net";
                  description = "Canonical `https://lowercase-host[:port]` the browser uses; omit :443, zero-padded ports, userinfo, path, query and fragment, and use no `xn--` labels. The OIDC redirect URIs' base.";
                };
                certFile = lib.mkOption {
                  type = lib.types.nullOr lib.types.str;
                  default = null;
                  description = "The page's certificate. Null with `keyFile` null: setup makes a self-signed loopback pair in `<stateDir>/ui-tls/`.";
                };
                keyFile = lib.mkOption {
                  type = lib.types.nullOr lib.types.str;
                  default = null;
                  description = "The page's private key, readable by the gateway user; set with `certFile` or neither.";
                };
                oidc = {
                  issuer = lib.mkOption {
                    type = lib.types.str;
                    default = "https://accounts.google.com";
                    description = "The OIDC issuer the page signs people in with.";
                  };
                  clientId = lib.mkOption {
                    type = lib.types.nullOr lib.types.str;
                    default = null;
                    description = "The OIDC client id.";
                  };
                  clientSecretFile = lib.mkOption {
                    type = lib.types.nullOr lib.types.str;
                    default = null;
                    example = "/run/secrets/pandeck-gateway-oidc";
                    description = "Absolute runtime path, outside the store, of a file holding the OIDC client secret.";
                  };
                };
                allow = {
                  emails = lib.mkOption {
                    type = lib.types.listOf lib.types.str;
                    default = [ ];
                    description = "Exact verified emails the page admits; the first admitted sign-in creates its user.";
                  };
                  emailDomains = lib.mkOption {
                    type = lib.types.listOf lib.types.str;
                    default = [ ];
                    description = "Email domains (without `@`) the page admits.";
                  };
                  claims = lib.mkOption {
                    type = lib.types.attrsOf lib.types.str;
                    default = { };
                    description = "Top-level ID token claims that must match exactly.";
                  };
                };
                githubPersonalTokens = lib.mkOption {
                  type = lib.types.bool;
                  default = false;
                  description = "Offer the page's GitHub personal access token section and use stored tokens for the git route on the own gateway (no GitHub App). Changes require an edge restart.";
                };
                context7 = lib.mkOption {
                  type = lib.types.bool;
                  default = false;
                  description = "Offer the page's Context7 API key card and forward clients' Context7 requests with the stored key.";
                };
                braveSearch = lib.mkOption {
                  type = lib.types.bool;
                  default = false;
                  description = "Offer the page's Brave Search API key card and forward clients' web searches with the stored key.";
                };
                tempo = lib.mkOption {
                  type = lib.types.bool;
                  default = false;
                  description = "Offer the page's Tempo API token card and forward clients' Tempo requests with the stored token.";
                };
                mcpOAuth = lib.mkOption {
                  type = lib.types.bool;
                  default = false;
                  description = "Serve the gateway's tools at <publicOrigin>/mcp to harnesses that sign in with OAuth on the page (docs/gateway-mcp.md), with the page's Connected apps card. Changes require an edge restart.";
                };
                forgejo.baseUrl = lib.mkOption {
                  type = lib.types.nullOr lib.types.str;
                  default = null;
                  example = "https://git.example.com";
                  description = "Canonical Forgejo https origin for the page's token card and client requests; no path or xn-- labels, at most 2048 characters. Null offers no Forgejo. Changes require an edge restart.";
                };
                slackUserTokens = lib.mkOption {
                  type = lib.types.bool;
                  default = false;
                  description = "Offer the page's Slack user token form (no Slack OAuth client; the pasted token is not rotated).";
                };
                atlassian = lib.mkOption {
                  type = lib.types.nullOr (lib.types.submodule {
                    options = {
                      site = lib.mkOption {
                        type = lib.types.nullOr lib.types.str;
                        default = null;
                        example = "example.atlassian.net";
                        description = "The Atlassian site every user's credential is for.";
                      };
                      emailFromSignIn = lib.mkOption {
                        type = lib.types.bool;
                        default = false;
                        description = "Use the sign-in email as the Atlassian account email.";
                      };
                    };
                  });
                  default = null;
                  description = "The page's Atlassian section (API tokens). Null leaves the user to enter site and email.";
                };
              };
              google = {
                clientId = lib.mkOption {
                  type = lib.types.nullOr lib.types.str;
                  default = null;
                  description = "The Google OAuth client for the page's \"Connect Google\" and the vault's code exchange and refresh.";
                };
                clientSecretFile = lib.mkOption {
                  type = lib.types.nullOr lib.types.str;
                  default = null;
                  example = "/run/secrets/pandeck-gateway-google";
                  description = "Absolute runtime path, outside the store, of a file holding that client's secret; only the vault reads it.";
                };
              };
            };
          };

          config = lib.mkIf cfg.enable (lib.mkMerge [
            {
              assertions = [
                {
                  assertion = secretSettingPaths "settings" cfg.settings == [ ];
                  message = "services.personal-assistant.settings must not contain secret-shaped fields (${lib.concatStringsSep ", " (secretSettingPaths "settings" cfg.settings)}); supply secrets through tokenFile";
                }
                {
                  assertion = !(cfg.settings ? dataDir) && !(cfg.settings ? publicBaseUrl);
                  message = "Set services.personal-assistant.dataDir and publicBaseUrl through their own options, not settings";
                }
              ];

              systemd.services.personal-assistant = {
                description = "Pandeck server";
                # Start at boot.
                wantedBy = [ "multi-user.target" ];
                # The gateway is wanted, never required or bound: the server
                # boots without it (the app status shows it) and restarting
                # either never restarts the other.
                after = [ "network-online.target" ]
                  ++ lib.optional cfg.gateway.enable "personal-assistant-gateway.service"
                  ++ lib.optional (cfg.gatewayClient.enable && cfg.gatewayClient.applyToServer) "pandeck-relay.service";
                wants = [ "network-online.target" ]
                  ++ lib.optional cfg.gateway.enable "personal-assistant-gateway.service"
                  ++ lib.optional (cfg.gatewayClient.enable && cfg.gatewayClient.applyToServer) "pandeck-relay.service";

                # HOST PATH ONLY: the user's Nix profile then the system profile,
                # so spawned coding agents see the machine's toolbox without
                # hand-listing it. Entries given as strings get "/bin" (and
                # "/sbin") appended by the option; nonexistent dirs are harmlessly
                # ignored. Requirements are declared in `config/host-tools.json`
                # and checked once at startup.
                #
                # NOTE: a systemd service is NOT a login shell — shell aliases and
                # functions are never inherited, and rc-file-exported env vars are
                # absent. Put nonsecret env in `extraEnvironment` and secrets in
                # the host-managed `tokenFile`. /run/wrappers is intentionally
                # omitted (no setuid
                # sudo for agents); add it here if you want that parity.
                path = servicePath;

                # Drop the coreutils/findutils/gnugrep/gnused/systemd that NixOS
                # appends to every unit (nixos/lib/systemd-lib.nix). They are
                # host-nixpkgs store paths, so they alone would move this unit on
                # any host input update — and the host profiles on `path` already
                # provide all five.
                enableDefaultPath = false;

                environment = baseEnv // {
                  ASSISTANT_PORT = toString cfg.port;
                  DATA_DIR = cfg.dataDir;
                  ASSISTANT_ALLOWED_ORIGINS = lib.concatStringsSep "," cfg.allowedOrigins;
                  # Background `git fetch` for watched repos, so the worktree
                  # surfaces' "behind" counts are current. HERE and not in
                  # baseEnv for the same reason as the dictation vars below:
                  # previews inherit baseEnv AND share this instance's
                  # projectsRoot, so every live preview would be fetching the
                  # very same repositories on its own timer.
                  ASSISTANT_BACKGROUND_FETCH = "1";
                  # Provider-backed PR inventory has the same single-owner
                  # requirement: previews must read their own cold cache rather
                  # than multiply production's Forgejo/GitHub polling.
                  ASSISTANT_BACKGROUND_PR_SYNC = "1";
                  ASSISTANT_STT_LOG = cfg.speech.logFile;
                  # Pin the host-tool contract to the DEPLOYED table. hostTools.ts
                  # otherwise prefers `$CWD/config/host-tools.json`, matching the
                  # stt catalog's lookup — but the two fail in opposite
                  # directions. A shadowing stt catalog can only DISABLE dictation:
                  # loud and self-explaining. A shadowing host-tools.json with a
                  # short or empty `required` list passes VACUOUSLY, quietly
                  # weakening the contract instead of failing it. Costs nothing:
                  # cfg.package is already this unit's ExecStart, so this adds no
                  # store path and no churn, and dev (which sets nothing) keeps the
                  # workspace-first lookup.
                  ASSISTANT_HOST_TOOLS =
                    "${cfg.package}/libexec/personal-assistant/config/host-tools.json";
                  # The credential gateway switch. Off restores the engines' own
                  # refreshers (the rollback). Set these through the gateway
                  # options only: the gateway unit reads neither tokenFile nor
                  # extraEnvironment, so an override there splits server and
                  # gateway, and a server-only "0" leaves the gateway renewing.
                  ASSISTANT_GATEWAY = if cfg.gateway.enable then "1" else "0";
                  ASSISTANT_GATEWAY_PORT = toString cfg.gateway.port;
                }
                // lib.optionalAttrs cfg.gateway.enable {
                  ASSISTANT_GATEWAY_SOCKET = gatewaySocket;
                }
                // settingsEnv
                # Production-only, like the dictation env below: a preview must
                # neither generate callback URLs on production's origin nor push
                # as production.
                // lib.optionalAttrs (cfg.publicBaseUrl != null) {
                  ASSISTANT_PUBLIC_BASE_URL = cfg.publicBaseUrl;
                }
                // lib.optionalAttrs (cfg.apnsCredentialFile != null) {
                  APNS_CREDENTIAL_FILE = cfg.apnsCredentialFile;
                }
                # Dictation env lives HERE and not in baseEnv on purpose: previews
                # share baseEnv, and each would otherwise be able to warm its own
                # ~2 GB recognizer off the host PATH. See
                # services.personal-assistant.speech.
                // lib.optionalAttrs (cfg.speech.modelDir != "") {
                  ASSISTANT_STT_MODEL_DIR = cfg.speech.modelDir;
                }
                // lib.optionalAttrs (cfg.speech.streamingModelDir != "") {
                  ASSISTANT_STT_STREAMING_MODEL_DIR = cfg.speech.streamingModelDir;
                }
                // lib.optionalAttrs (cfg.speech.ttsPython != "") {
                  ASSISTANT_TTS_PYTHON = cfg.speech.ttsPython;
                }
                // lib.optionalAttrs (cfg.speech.ttsModelDir != "") {
                  ASSISTANT_TTS_MODEL_DIR = cfg.speech.ttsModelDir;
                }
                # Hash-free forms of the two variables NixOS injects into EVERY
                # unit via `systemd.globalEnvironment`: LOCALE_ARCHIVE from
                # nixos/modules/config/i18n.nix and TZDIR from
                # nixos/modules/config/locale.nix. Left alone they embed the host's
                # glibc-locales and tzdata store paths, so any host `nix flake update`
                # would move this unit and restart a service that drains agent
                # turns for up to an hour. `systemd.globalEnvironment //
                # def.environment` (nixos/lib/systemd-lib.nix) means a per-service
                # entry wins; these are the same indirections NixOS itself uses for
                # the session environment.
                // {
                  LOCALE_ARCHIVE = "/run/current-system/sw/lib/locale/locale-archive";
                  TZDIR = "/etc/zoneinfo";
                } // lib.optionalAttrs (cfg.gatewayClient.enable && cfg.gatewayClient.applyToServer) cfg.gatewayClient.environment
                // cfg.extraEnvironment;

                # Give up instead of looping forever on a failure that restarting
                # cannot fix — a host below the declared `config/host-tools.json`
                # floors, or unusable packaged prompt assets, both of which refuse
                # to serve BEFORE binding. systemd's own default burst of 5 in 10s
                # never trips here, because RestartSec=5 spaces five starts over
                # ~25s and the window keeps resetting. A window comfortably longer
                # than 5*RestartSec turns that into a terminal `failed`, which is
                # visible in `systemctl status` and to the deploy's health check
                # rather than a silent 5-second retry loop in the journal.
                unitConfig = {
                  StartLimitIntervalSec = 300;
                  StartLimitBurst = 5;
                };

                serviceConfig = {
                  User = cfg.user;
                  ExecStart = lib.getExe cfg.package;
                  # Drain-then-sweep; see execStopDrain above. Runs as cfg.user,
                  # which owns every process in the cgroup.
                  ExecStop = execStopDrain;
                  WorkingDirectory = cfg.workingDir;
                  EnvironmentFile = cfg.tokenFile;
                  Restart = "on-failure";
                  RestartSec = 5;
                  TimeoutStopSec = "1h";
                } // oomServiceConfig cfg.memory;
              };

              # Let the CI runner start only the release and force-restart
              # oneshots. `personal-assistant-release@<tag>` is templated, so the
              # boundary is a PATTERN rather than a name: only a
              # vMAJOR.MINOR.PATCH instance is reachable, and the host's
              # pa-release re-validates the tag rather than trusting this regex.
              # `personal-assistant-deploy` — which ships unreleased main — is
              # deliberately absent: that is a manual decision, not one a
              # workflow may take. PR preview permissions are added below when
              # previews are enabled.
              security.polkit.extraConfig = ''
                polkit.addRule(function(action, subject) {
                  if (action.id == "org.freedesktop.systemd1.manage-units" &&
                      subject.user == "${pr.deployUser}") {
                    var unit = action.lookup("unit");
                    if (unit == "personal-assistant-force-restart.service" ||
                        /^personal-assistant-release@v[0-9]+\.[0-9]+\.[0-9]+\.service$/.test(unit)) {
                      return polkit.Result.YES;
                    }
                  }
                });
              '';
            }

            # The standalone credential gateway (docs/deployment.md "Credential
            # gateway unit"). Its own unit and cgroup, so a server restart or its
            # drain-then-sweep stop never reaches it.
            (lib.mkIf cfg.gateway.enable {
              systemd.services.personal-assistant-gateway = {
                description = "Pandeck credential gateway";
                wantedBy = [ "multi-user.target" ];
                # Operator-only restart: new gateway code takes effect on
                # `systemctl restart personal-assistant-gateway`, not on deploy.
                restartIfChanged = false;
                path = servicePath;
                enableDefaultPath = false;
                environment = baseEnv // {
                  DATA_DIR = cfg.dataDir;
                  ASSISTANT_GATEWAY_PORT = toString cfg.gateway.port;
                  ASSISTANT_GATEWAY_SOCKET = gatewaySocket;
                  LOCALE_ARCHIVE = "/run/current-system/sw/lib/locale/locale-archive";
                  TZDIR = "/etc/zoneinfo";
                };
                unitConfig = gatewayUnitConfig;
                serviceConfig = gatewayServiceConfig // {
                  ExecStart = "${cfg.package}/bin/pandeck-gateway";
                  RuntimeDirectory = "personal-assistant-gateway";
                  RuntimeDirectoryMode = "0700";
                  # The socket path survives a gateway restart; the gateway
                  # removes a stale socket itself.
                  RuntimeDirectoryPreserve = "yes";
                };
              };
            })

            (lib.mkIf pr.enable {
              assertions = [
                {
                  assertion = pr.credentialEnvironmentFile == null
                    || lib.hasInfix "%i" pr.credentialEnvironmentFile;
                  message = "services.personal-assistant.prDeployments.credentialEnvironmentFile must contain %i so preview credentials are per instance";
                }
                {
                  assertion = pr.credentialEnvironmentFile == null
                    || cfg.tokenFile == null
                    || pr.credentialEnvironmentFile != cfg.tokenFile;
                  message = "Preview credentialEnvironmentFile must not reuse the production tokenFile";
                }
                {
                  # Disjoint ranges: production below portBase, preview apps in
                  # [portBase, gatewayPortBase), preview gateways from
                  # gatewayPortBase. `pa-pr ports` refuses a number outside them.
                  assertion = cfg.port < pr.portBase
                    && cfg.gateway.port < pr.portBase
                    && pr.portBase < pr.gatewayPortBase
                    && pr.gatewayPortBase <= 65535;
                  message = "services.personal-assistant ports must be disjoint: port (${toString cfg.port}) and gateway.port (${toString cfg.gateway.port}) below prDeployments.portBase (${toString pr.portBase}), which must be below prDeployments.gatewayPortBase (${toString pr.gatewayPortBase}) <= 65535";
                }
              ];

              # Manual escape hatch: `sudo pa-pr {deploy,teardown} <n>`.
              environment.systemPackages = [ paPr ];

              # PR preview instance (one per PR number via the @<n> instance).
              # It shares the host tool PATH and Unix uid with production, but not
              # production's HOME, tokenFile, extraEnvironment, or data.
              # Started/stopped imperatively by pa-pr, never wanted-by a target.
              systemd.services."pa-pr@" = {
                description = "Pandeck PR %i preview";
                # Preview package selection comes from each instance's env file and
                # is changed only by `pa-pr deploy`. Do not restart previews during
                # an unrelated main activation: a broken/stale preview must not
                # block production deployment.
                restartIfChanged = false;
                after = [ "network-online.target" ];
                wants = [ "network-online.target" ];
                path = servicePath;
                environment = {
                  NODE_ENV = "production";
                  ASSISTANT_HOST = cfg.host;
                  # A preview-local home: the one-time Default Claude transcript
                  # import never sees the service user's production ~/.claude.
                  HOME = "${pr.stateDir}/%i/home";
                  XDG_CONFIG_HOME = "${pr.stateDir}/%i/home/.config";
                  XDG_DATA_HOME = "${pr.stateDir}/%i/home/.local/share";
                  XDG_STATE_HOME = "${pr.stateDir}/%i/home/.local/state";
                  XDG_CACHE_HOME = "${pr.stateDir}/%i/home/.cache";
                  LOCALE_ARCHIVE = "/run/current-system/sw/lib/locale/locale-archive";
                  TZDIR = "/etc/zoneinfo";
                  # Dictation off, explicitly. Previews used to avoid the ~2 GB
                  # recognizer only because the module handed the recognizer path
                  # to prod alone — but the server also falls back to a PATH lookup
                  # for it, so now that the recognizer is a host tool every preview
                  # would otherwise find it and be able to warm its own copy.
                  ASSISTANT_STT_DISABLED = "1";
                  # A preview must not act as production on Slack. This remains a
                  # second guard after removing production env files and settings:
                  # Socket Mode load-balances real events across open connections.
                  ASSISTANT_SLACK_APP_DISABLED = "1";
                  # The preview's own gateway (`pa-pr-gateway@<n>`); its port
                  # and socket come from the instance env file.
                  ASSISTANT_GATEWAY = if cfg.gateway.enable then "1" else "0";
                } // settingsEnv;
                serviceConfig = {
                  User = cfg.user;
                  WorkingDirectory = cfg.workingDir;
                  EnvironmentFile = [ "${pr.stateDir}/%i/env" ]
                    ++ lib.optional (pr.credentialEnvironmentFile != null)
                      pr.credentialEnvironmentFile;
                  ExecStartPre = "${previewStateGuard} ${lib.escapeShellArg pr.stateDir} %i";
                  # The binary must be a literal path, so exec the per-instance
                  # ASSISTANT_PACKAGE (from the env file) through bash.
                  ExecStart = "${pkgs.bashInteractive}/bin/bash -c 'exec \"$ASSISTANT_PACKAGE\"'";
                  Restart = "on-failure";
                  RestartSec = 5;
                } // oomServiceConfig pr.memory;
              };

              # Fixed root oneshots the CI runner starts over D-Bus (authorized by
              # the polkit rule below). The command is fixed in the unit, so the
              # runner gets no other root. `%i` is the PR number.
              # An activation must never stop a RUNNING instance of these: they
              # drive the switch/preview themselves, so a changed unit file would
              # otherwise make an in-flight run SIGTERM itself mid-deploy. A
              # oneshot picks up its new definition on the next start anyway.
              systemd.services."pa-pr-deploy@" = {
                description = "Deploy personal-assistant PR %i preview";
                restartIfChanged = false;
                serviceConfig = {
                  Type = "oneshot";
                  ExecStart = "${paPr}/bin/pa-pr deploy %i";
                };
              };
              systemd.services."pa-pr-teardown@" = {
                description = "Tear down personal-assistant PR %i preview";
                restartIfChanged = false;
                serviceConfig = {
                  Type = "oneshot";
                  ExecStart = "${paPr}/bin/pa-pr teardown %i";
                };
              };

              # Let the CI runner start the PR deploy/teardown instances (any
              # PR number), in addition to the production oneshots above.
              security.polkit.extraConfig = ''
                polkit.addRule(function(action, subject) {
                  if (action.id == "org.freedesktop.systemd1.manage-units" &&
                      subject.user == "${pr.deployUser}") {
                    var unit = action.lookup("unit");
                    if (unit && (unit.indexOf("pa-pr-deploy@") == 0 ||
                                 unit.indexOf("pa-pr-teardown@") == 0)) {
                      return polkit.Result.YES;
                    }
                  }
                });
              '';
            })

            # Each preview's own gateway. Like `pa-pr@`, started, restarted and
            # stopped only by `pa-pr`: deploy restarts it before the app, and
            # teardown stops both. Its package, DATA_DIR, port and control socket
            # (under the preview DATA_DIR) come from the instance env file.
            (lib.mkIf (pr.enable && cfg.gateway.enable) {
              systemd.services."pa-pr-gateway@" = {
                description = "Pandeck PR %i preview credential gateway";
                restartIfChanged = false;
                path = servicePath;
                environment = {
                  NODE_ENV = "production";
                  ASSISTANT_HOST = cfg.host;
                  HOME = "${pr.stateDir}/%i/home";
                  XDG_CONFIG_HOME = "${pr.stateDir}/%i/home/.config";
                  XDG_DATA_HOME = "${pr.stateDir}/%i/home/.local/share";
                  XDG_STATE_HOME = "${pr.stateDir}/%i/home/.local/state";
                  XDG_CACHE_HOME = "${pr.stateDir}/%i/home/.cache";
                  LOCALE_ARCHIVE = "/run/current-system/sw/lib/locale/locale-archive";
                  TZDIR = "/etc/zoneinfo";
                };
                unitConfig = gatewayUnitConfig;
                serviceConfig = gatewayServiceConfig // {
                  EnvironmentFile = [ "${pr.stateDir}/%i/env" ];
                  ExecStartPre = "${previewStateGuard} ${lib.escapeShellArg pr.stateDir} %i";
                  ExecStart = "${pkgs.bashInteractive}/bin/bash -c 'exec \"$ASSISTANT_GATEWAY_PACKAGE\"'";
                };
              };
              systemd.services."pa-pr@" = {
                wants = [ "pa-pr-gateway@%i.service" ];
                after = [ "pa-pr-gateway@%i.service" ];
              };
            })

            # This host's own gateway (docs/deployment.md "Own gateway units"):
            # the packaged edge and vault under their own system user. It
            # touches none of the units above.
            (lib.mkIf og.enable {
              assertions = map (a: a // { message = "services.personal-assistant.ownGateway: ${a.message}"; }) ([
                {
                  assertion = lib.all (name: builtins.match "[A-Za-z_][A-Za-z0-9_-]*" name != null) [ og.user og.group ];
                  message = "user and group must be plain account names using letters, digits, underscore or hyphen, starting with a letter or underscore";
                }
                {
                  assertion = og.uid != null && og.gid != null;
                  message = "set uid and gid; the vault's accounts/ tmpfs is owned by them numerically";
                }
                {
                  assertion = lib.all (p: p >= 1) ogPorts
                    && lib.length (lib.unique ogPorts) == lib.length ogPorts
                    && !(lib.elem cfg.port ogPorts)
                    && !(lib.elem cfg.gateway.port ogPorts)
                    && (!pr.enable || lib.all (p: p < pr.portBase) ogPorts);
                  message = "ports (${lib.concatMapStringsSep ", " toString ogPorts}) must be 1-65535, distinct from each other, from port (${toString cfg.port}) and gateway.port (${toString cfg.gateway.port}), and below prDeployments.portBase (${toString pr.portBase}) when previews are on";
                }
                {
                  assertion = (og.ui.certFile == null) == (og.ui.keyFile == null);
                  message = "set ui.certFile and ui.keyFile together, or neither";
                }
                {
                  assertion = lib.all ogSafePath ([ og.stateDir ] ++ ogSecretFiles
                    ++ lib.optional (og.ui.certFile != null) og.ui.certFile);
                  message = "stateDir and file paths must be absolute and contain only letters, digits, dot, underscore, slash or hyphen (no whitespace or systemd specifiers)";
                }
                {
                  assertion = (og.google.clientId == null) == (og.google.clientSecretFile == null);
                  message = "set google.clientId and google.clientSecretFile together, or neither";
                }
                {
                  assertion = lib.all
                    (file: lib.hasPrefix "/" file && !(lib.hasPrefix builtins.storeDir file))
                    ogSecretFiles;
                  message = "secret files (vault.recipientKeyFile, ui.keyFile, ui.oidc.clientSecretFile, google.clientSecretFile) must be absolute runtime paths outside ${builtins.storeDir}";
                }
              ] ++ lib.optionals og.ui.enable [
                {
                  assertion = og.ui.publicOrigin != null
                    && ogCanonicalOrigin og.ui.publicOrigin;
                  message = "ui.publicOrigin must be canonical https://lowercase-host[:port], with no userinfo, path, query or fragment and no xn-- labels; omit :443 and leading zeros in ports and IPv4 addresses";
                }
                {
                  assertion = og.ui.forgejo.baseUrl == null || ogForgejoOrigin og.ui.forgejo.baseUrl;
                  message = "ui.forgejo.baseUrl must be canonical https://lowercase-host[:port] of at most 2048 characters, with no userinfo, path, query or fragment and no xn-- labels; omit :443 and leading zeros in ports and IPv4 addresses";
                }
                {
                  assertion = og.ui.oidc.clientId != null && og.ui.oidc.clientSecretFile != null;
                  message = "ui.enable needs ui.oidc.clientId and ui.oidc.clientSecretFile";
                }
                {
                  assertion = og.ui.allow.emails != [ ] || og.ui.allow.emailDomains != [ ];
                  message = "ui.enable needs at least one of ui.allow.emails and ui.allow.emailDomains";
                }
              ]);

              users.users.${og.user} = {
                isSystemUser = true;
                inherit (og) uid group;
                home = og.stateDir;
                description = "Pandeck credential gateway (edge and vault)";
              };
              users.groups.${og.group}.gid = og.gid;

              # The root stays root's; each part is the gateway user's alone,
              # except ui-tls, whose certificate a reverse proxy reads.
              systemd.tmpfiles.rules = [
                "d ${og.stateDir} 0755 root root - -"
                "d ${og.stateDir}/edge 0700 ${og.user} ${og.group} - -"
                "d ${og.stateDir}/vault 0700 ${og.user} ${og.group} - -"
                "d ${og.stateDir}/vault/accounts 0700 ${og.user} ${og.group} - -"
                "d ${og.stateDir}/seal 0700 ${og.user} ${og.group} - -"
                "d ${ogUiTlsDir} 0755 ${og.user} ${og.group} - -"
              ];

              # Run it as the gateway user: `sudo -u ${og.user} pandeck-gateway-admin …`.
              environment.systemPackages = [
                (paPkgs.writeShellScriptBin "pandeck-gateway-admin" ''
                  exec ${ogAdmin} "$@"
                '')
              ];

              # D5: none of the three restarts or stops on a deploy
              # (restartIfChanged = false on EVERY unit of the Requires chain:
              # NixOS stops a unit that requires a stopped one). Boot and the
              # enabling activation start all three. Apply changes with
              # `systemctl restart pandeck-vault` / `pandeck-gateway-edge`, or
              # `pandeck-gateway-setup` when its inputs changed, which by
              # Requires= restarts both.
              systemd.services.pandeck-gateway-setup = {
                description = "Pandeck own gateway setup (seal key, vault pairing)";
                restartIfChanged = false;
                environment.HOME = og.stateDir;
                serviceConfig = {
                  Type = "oneshot";
                  RemainAfterExit = true;
                  User = og.user;
                  Group = og.group;
                  UMask = "0077";
                  ProtectHome = true;
                  NoNewPrivileges = true;
                  PrivateTmp = true;
                  ExecStart = lib.concatStringsSep " " [
                    "${ogScripts.setup}"
                    ogAdmin
                    (lib.escapeShellArg og.stateDir)
                    (lib.escapeShellArg og.vault.recipientKeyFile)
                    (if og.ui.enable && ogGeneratedTls then lib.escapeShellArg ogUiTlsDir else "-")
                  ];
                };
              };

              systemd.services.pandeck-vault = {
                description = "Pandeck own gateway vault";
                wantedBy = [ "multi-user.target" ];
                requires = [ "pandeck-gateway-setup.service" ];
                after = [ "pandeck-gateway-setup.service" ];
                restartIfChanged = false;
                environment.HOME = og.stateDir;
                unitConfig = gatewayUnitConfig;
                serviceConfig = ogServiceConfig // {
                  ExecStart = "${cfg.package}/bin/pandeck-vault --state-dir ${og.stateDir}/vault --bind-host 127.0.0.1 --port ${toString og.vault.port}"
                    + lib.optionalString ogGoogle " --integrations-config ${ogVaultRuntime}/integrations.json";
                  # The sealed store's plaintext lives only in this tmpfs.
                  TemporaryFileSystem = "${og.stateDir}/vault/accounts:mode=0700,uid=${toString og.uid},gid=${toString og.gid},nosuid,nodev,noexec,size=64m";
                  RuntimeDirectory = "pandeck-vault";
                  # Logins' detached descendants end with the unit.
                  KillMode = "control-group";
                  ExecStartPost = "${ogScripts.unlock} ${ogAdmin} ${og.stateDir}/vault ${ogVaultRuntime}/control.sock 30";
                } // lib.optionalAttrs ogGoogle {
                  ExecStartPre = "${ogScripts.renderIntegrations} ${ogIntegrationsBase} ${ogVaultRuntime}/integrations.json";
                  LoadCredential = "google-client-secret:${og.google.clientSecretFile}";
                };
              };

              systemd.services.pandeck-gateway-edge = {
                description = "Pandeck own gateway edge";
                wantedBy = [ "multi-user.target" ];
                requires = [ "pandeck-gateway-setup.service" ];
                wants = [ "pandeck-vault.service" ];
                after = [ "pandeck-gateway-setup.service" "pandeck-vault.service" ];
                restartIfChanged = false;
                environment.HOME = og.stateDir;
                unitConfig = gatewayUnitConfig;
                serviceConfig = ogServiceConfig // {
                  ExecStart = lib.concatStringsSep " " [
                    "${cfg.package}/bin/pandeck-gateway-edge"
                    "--state-dir ${og.stateDir}/edge"
                    "--port ${toString og.edge.port}"
                    "--model-port ${toString og.edge.modelPort}"
                    "--client-port ${toString og.edge.clientPort}"
                    "--enroll-port ${toString og.edge.enrollPort}"
                    "--vault-host 127.0.0.1"
                    "--vault-port ${toString og.vault.port}"
                  ] + lib.optionalString og.ui.enable " --ui-config ${ogEdgeRuntime}/ui.json";
                  RuntimeDirectory = "pandeck-gateway-edge";
                  KillMode = "mixed";
                } // lib.optionalAttrs og.ui.enable {
                  ExecStartPre = "${ogScripts.renderUi} ${ogUiBase} ${ogEdgeRuntime}/ui.json";
                  LoadCredential = "oidc-client-secret:${og.ui.oidc.clientSecretFile}";
                };
              };
            })
          ]);
        };
      nixosModules.personal-assistant = self.nixosModules.default;
    };
}
