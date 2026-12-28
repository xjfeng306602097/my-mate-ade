# Headless ADE on Linux

Build the host from a clean source checkout. The image runs the ADE CLI under the unprivileged `node` user with Git, Node 24, the native PTY module and offline client assets. It does not include desktop Electron, a signed-in agent, personal relay settings or your project.

## Start a local viewer

Use a separate project directory you are happy to share with a paired client. Replace the example path with its absolute path. These shell commands use a new data volume and bind the HTTP port to loopback.

```sh
docker build -t my-mate-ade:local .
docker volume create ade-demo-data
docker run --rm -it --name ade-demo \
  --publish 127.0.0.1:6385:6385 \
  --mount type=volume,src=ade-demo-data,dst=/data \
  --mount type=bind,src=/absolute/path/to/demo,dst=/workspace,readonly \
  --cap-drop ALL --security-opt no-new-privileges --log-driver none \
  my-mate-ade:local
```

Open `http://127.0.0.1:6385/` on this computer. The terminal prints a short-lived, single-use pairing code. With an interactive terminal, press Enter for another code. Keep this terminal private. Check readiness with `curl --fail http://127.0.0.1:6385/healthz`. Stop this demo with Ctrl+C. The named volume retains ADE state.

Use a free port. If 6385 is occupied, set the same alternative port on both sides of the mapping and pass `--port <number> --access read --workspace /workspace` after the image name. Override the image health check to use the new internal port as well.

## Deployment boundaries

- The default command grants read access to one workspace. Filesystem permissions still apply to UID 1000. Give this user access only to the intended mounts. Never mount the Docker socket, your entire home, a running desktop store or a shared credential directory.
- Each instance needs a dedicated writable `/data`. Back up the volume before upgrading. A read-only project mount protects the repository even if an external CLI behaves unexpectedly. An agent can still read files accessible to its own OS user.
- To execute tasks, use a trusted derivative image with compatible CLI tools or configure a supported adapter on the host. Keep credentials outside build layers. For edit access, provide an appropriate writable mount and supply all command arguments, for example `--access edit --workspace /workspace`. Shell access allows process execution. A linked Git worktree also needs a writable parent directory with the correct repository ownership.
- HTTPS and authenticated network access are required for remote use. The host listens on all interfaces **inside the container**. The example publishes only to loopback. For a reverse proxy, set the exact public `--origin`, preserve the Host header, and adjust the health check. Keep the browser pairing code and any mobile invitation out of proxy logs.
- Encrypted mobile pairing and browser push are opt-in. For a separate host, configure a dedicated vault passphrase, the desired mobile endpoint, and a valid `MY_MATE_WEB_PUSH_CONTACT` at runtime. Follow [the account and device guide](operations.zh-CN.md) for prerequisites. This image never needs a developer's personal relay file.

## Test the image

Run this check from the source directory with Node available on the host. It uses an isolated network, a read-only root and temporary storage, and compares the source and runtime fingerprints with the image. The check also reads each public client asset over loopback, verifies the default access level and checks that an unauthenticated client cannot read a session.

```sh
set -eu
expected=$(node -p "require('./src/build-files.cjs').sourceDigest(process.cwd()).sha256")
id=$(docker run --rm -d --network none --cap-drop ALL --security-opt no-new-privileges \
  --log-driver none --read-only --tmpfs /tmp:mode=1777 --tmpfs /data:uid=1000,gid=1000,mode=700 my-mate-ade:local)
trap 'docker stop "$id" >/dev/null' EXIT
docker exec -e EXPECTED_SOURCE="$expected" -i "$id" node --input-type=module < scripts/smoke-container.mjs
```
